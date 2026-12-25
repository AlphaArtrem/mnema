import { createHash } from 'node:crypto';
import { mkdir, open, readFile, stat, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { MEMORY_LAYOUT, MEMORY_SCHEMA_VERSION } from './schema.mjs';
import { cliName, resolveStoreLayout } from './layout.mjs';
import { validateAppendRecords, validateMemoryRecords } from './validate.mjs';
import { heuristicRedactionNote, scrubHeuristicSecrets } from './redaction.mjs';
import { renderDefaultPolicyFile } from './policy.mjs';
import { discoveryEnabled, machineContext } from './ai-config.mjs';
import { registerProject } from './projects.mjs';
import { ensureShim } from './hook-install.mjs';
import { appendDurably, atomicWriteFile } from './atomic-file.mjs';
import { commitJournaled, JOURNAL_FILENAME } from './journal.mjs';
import { appendText, parseJsonl, parseMemoryInput, pathExists, readJsonlFile, renderJsonl } from './jsonl.mjs';
import { readColdArchiveIndex } from './archive-index.mjs';
import { projectWriteTarget, spoolInboxRecords, withMemoryLock, WRITE_LIMITS } from './write-layer.mjs';

export { parseJsonl, parseMemoryInput, readJsonlFile } from './jsonl.mjs';

// The cold archive (retention.mjs archiveInactive): inactive records moved out
// of events.jsonl, one JSONL line each, byte-for-byte as they were. Hot loads
// never read it; id checks and `findArchived` do.
export const ARCHIVE_FILENAME = 'events.archive.jsonl';

function layoutPath(layout, projectRoot, key) {
  return join(projectRoot, ...(layout[key] ?? MEMORY_LAYOUT[key]));
}

export function memoryPaths(root = process.cwd(), env = process.env) {
  const projectRoot = resolve(root);
  const layout = resolveStoreLayout(projectRoot, env);
  return {
    root: projectRoot,
    dir: layoutPath(layout, projectRoot, 'dir'),
    events: layoutPath(layout, projectRoot, 'events'),
    inbox: layoutPath(layout, projectRoot, 'inbox'),
    freshness: layoutPath(layout, projectRoot, 'freshness'),
    schemasLock: layoutPath(layout, projectRoot, 'schemasLock'),
    policy: layoutPath(layout, projectRoot, 'policy'),
    projections: layoutPath(layout, projectRoot, 'projections'),
    cache: layoutPath(layout, projectRoot, 'cache'),
    index: layoutPath(layout, projectRoot, 'index'),
    archive: join(layoutPath(layout, projectRoot, 'dir'), ARCHIVE_FILENAME),
  };
}

// Cache files only upkeep of an earlier ledger writes. The cache is ignored by
// git, so they survive a `git clean -fd` that deletes an uncommitted store.
const EARLIER_STORE_FILES = Object.freeze(['upkeep-last.json', 'retention-last.json']);

// True when there is no ledger, but something shows that there was one.
async function ledgerWasLost(paths) {
  if (await pathExists(paths.events)) return false;
  for (const name of EARLIER_STORE_FILES) if (await pathExists(join(paths.cache, name))) return true;
  return false;
}

export function lostLedgerNotice(paths, cli = cliName()) {
  return `${cli}: warning: the memory ledger was missing although this project had one, so a new empty one was started at ${relative(paths.root, paths.events)}. If you did not reset it on purpose, restore that file from git or a backup.`;
}

// Returns the store's paths, with `lostLedger` when an earlier ledger is gone.
// `setup: false` (store writes from Codex user hooks, which pass recover:
// false and may run in an untrusted project) creates only the store files
// safeCodexMemoryLayout checked, and skips the shim, the pin, the committed
// team files and the merge driver config (ensureShim).
export async function initMemoryProject(root = process.cwd(), { now = new Date(), setup = true, env = process.env } = {}) {
  const paths = memoryPaths(root, env);
  paths.lostLedger = await ledgerWasLost(paths);
  if (paths.lostLedger) process.stderr.write(`${lostLedgerNotice(paths, cliName(env))}\n`);

  await mkdir(paths.dir, { recursive: true });
  await mkdir(paths.projections, { recursive: true });
  await mkdir(paths.cache, { recursive: true });

  for (const file of [paths.events, paths.inbox]) {
    const handle = await open(file, 'a');
    await handle.close();
  }

  if (!await pathExists(paths.schemasLock)) {
    try {
      await writeFile(
        paths.schemasLock,
        `${JSON.stringify({
          schemas: [{ name: 'event', version: MEMORY_SCHEMA_VERSION }],
          created_at: now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
        }, null, 2)}\n`,
        { encoding: 'utf8', flag: 'wx' },
      );
    } catch (error) {
      // Another process created it between the check and the write; keep theirs.
      if (error.code !== 'EEXIST') throw error;
    }
  }

  // Never overwrite a project's policy, including an older comment-only file
  // (which the policy loader reads as the default policy).
  if (!await pathExists(paths.policy)) {
    try {
      await writeFile(paths.policy, renderDefaultPolicyFile(), { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
      // Another process created it between the check and the write; keep theirs.
      if (error.code !== 'EEXIST') throw error;
    }
  }

  // Generated files are ignored in every clone by their own `.gitignore`, so
  // the project's .gitignore never needs editing. The shim lets agents run
  // mnema here without a PATH entry.
  const layout = resolveStoreLayout(paths.root, env);
  for (const dir of [paths.cache, join(paths.root, ...layout.binDirSegments)]) {
    await mkdir(dir, { recursive: true });
    const ignore = join(dir, '.gitignore');
    if (!await pathExists(ignore)) await writeFile(ignore, '*\n', 'utf8');
  }
  if (setup) await ensureShim(paths.root, { env });
  if (setup && discoveryEnabled(env)) {
    await registerProject(paths.root, machineContext({ env }), { now }).catch(() => {});
  }

  return paths;
}

// ---------------------------------------------------------------------------
// Supersession fold

// The time a superseded record stops being valid: the replacement's start, or
// its own start when the replacement is dated before it (clock skew).
function closingTime(target, replacement) {
  return Date.parse(replacement.valid_from) < Date.parse(target.valid_from ?? '') ? target.valid_from : replacement.valid_from;
}

// The tag each latest-wins writer puts on its records (stage-handoff.mjs
// buildRecord, attempts.mjs): only these are written append-only.
const LATEST_WINS_TAGS = Object.freeze({ state: 'stage', handoff: 'handoff', experiment: 'attempt' });
// The subjects those writers use. Tags are free text, so the tag alone does not make a slot.
const LATEST_WINS_SUBJECTS = Object.freeze({ state: /^project stage$/i, handoff: /^session handoff$/i, experiment: /^attempt [a-z0-9][a-z0-9-]{0,39}: / });

// True for a record written by writeLatestWins (latest-wins.mjs): a stage,
// handoff or attempt the CLI accepted itself (agent-created, auto-reviewed,
// carrying its writer's tag).
export function isLatestWinsRecord(record) {
  const tag = LATEST_WINS_TAGS[record?.type];
  return tag !== undefined && record.created_by === 'agent' && record.review?.reviewed_by === 'auto' && Array.isArray(record.tags) && record.tags.includes(tag);
}

// True for a record that fills a latest-wins slot, whoever wrote it: one of the
// writer's own, or its correction by an agent or a person (`amend`), which has
// another reviewer. A fact about one module that happens to be tagged `stage`
// is not one: a slot has the writer's subject and is about the project. A slot can be closed by the next write; only a writer's own
// record closes others (canSupersede). Importers never fill one.
export function isLatestWinsSlot(record) {
  const tag = LATEST_WINS_TAGS[record?.type];
  return tag !== undefined && (record.created_by === 'agent' || record.created_by === 'human')
    && record.scope === 'project' && LATEST_WINS_SUBJECTS[record.type].test(String(record.subject ?? '').trim())
    && Array.isArray(record.tags) && record.tags.includes(tag);
}

// Records whose `supersedes` the fold completes: decided latest-wins records
// only. Any other one-sided link (a hand edit, a broken import) stays as it
// is on disk, so validate keeps reporting it. A candidate's `supersedes` is
// only a proposal until review accepts it.
function canSupersede(record) {
  return record?.status !== 'candidate' && record?.status !== 'rejected' && isLatestWinsRecord(record)
    && Array.isArray(record.supersedes) && record.supersedes.length > 0;
}

// The thread of an attempt record (`attempt <thread>: <idea>`), or null.
const ATTEMPT_SUBJECT = /^attempt ([a-z0-9][a-z0-9-]{0,39}): /;
function attemptThread(record) {
  return ATTEMPT_SUBJECT.exec(String(record?.subject ?? ''))?.[1] ?? null;
}

// A latest-wins record may only close one of its own kind: a stage closes
// stages, a handoff handoffs, an attempt attempts of the same thread. Any
// other target (a trap, an invariant, a hand-made record) keeps its one-sided
// link on disk, so validate reports it and the guard keeps the rule.
function closesTarget(replacement, target) {
  if (!isLatestWinsSlot(target) || target.type !== replacement.type) return false;
  if (target.status !== 'accepted' && target.status !== 'superseded') return false;
  if (replacement.type !== 'experiment') return true;
  const thread = attemptThread(replacement);
  return thread !== null && thread === attemptThread(target);
}

// Derives at read time what an in-place supersession used to store in the old
// line: for every decided latest-wins record R and every id T in R.supersedes
// that is in `records`, is the same kind (closesTarget) and does not link back
// yet, T gets R.id in superseded_by, status superseded and valid_until. Re-records (stage, handoff, attempt) are written
// append-only (latest-wins.mjs), so the old line stays untouched on disk.
//
// Invariant: a ledger that validated before this change already carries every
// backlink (validate.mjs requires them), so the fold returns it unchanged.
// Pure: changed records are shallow copies; the input array is not mutated.
export function foldSupersession(records) {
  if (!Array.isArray(records)) return records;
  const indexById = new Map();
  records.forEach((record, index) => {
    if (typeof record?.id === 'string' && !indexById.has(record.id)) indexById.set(record.id, index);
  });
  let folded = null;
  for (const replacement of records) {
    if (!canSupersede(replacement)) continue;
    for (const targetId of replacement.supersedes) {
      const index = indexById.get(targetId);
      if (index === undefined || targetId === replacement.id) continue;
      const target = (folded ?? records)[index];
      if (!closesTarget(replacement, target) || (target.superseded_by ?? []).includes(replacement.id)) continue;
      folded ??= [...records];
      folded[index] = {
        ...target,
        status: 'superseded',
        valid_until: target.valid_until ?? closingTime(target, replacement),
        superseded_by: [...(target.superseded_by ?? []), replacement.id],
      };
    }
  }
  return folded ?? records;
}

// The ledger as readers see it: parsed, with supersession folded.
export async function readMemoryLedger(root = process.cwd(), { env = process.env } = {}) {
  const ledger = await readJsonlFile(memoryPaths(root, env).events, { required: true });
  return { ...ledger, records: foldSupersession(ledger.records) };
}

// ---------------------------------------------------------------------------
// Cold archive ids

// The id of one archive line. The archive writer copies ledger lines, whose
// top-level `id` comes before any nested object, so a match with no `{` or
// `[` before it is the top-level id; anything else is parsed in full.
const LEADING_ID = /"id":"(mem_[a-z0-9_]+)"/;
export function archiveLineId(line) {
  const match = LEADING_ID.exec(line);
  if (match && !/[{[]/.test(line.slice(1, match.index))) return match[1];
  try {
    const id = JSON.parse(line)?.id;
    return typeof id === 'string' ? id : null;
  } catch (error) {
    // A torn last line (a crash mid-append) carries no usable id; the journal
    // recovery truncates it. Anything else is reported by the caller's read.
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

// Ids of every archived record (an empty set without an archive).
// `write: false` leaves a missing or old index as it is on disk.
export async function readArchivedIds(root = process.cwd(), { env = process.env, write = true } = {}) {
  const index = await readColdArchiveIndex(root, { env, write });
  return new Set(Object.keys(index.entries ?? {}));
}

// Reads parsed records from the cold archive (skipping torn/malformed lines).
export async function readColdArchiveRecords(root = process.cwd(), { env = process.env } = {}) {
  const text = await readTextOrEmpty(memoryPaths(root, env).archive);
  if (text === '') return [];
  const records = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') records.push(parsed);
    } catch {
      // Skip torn last line from an interrupted append.
    }
  }
  return records;
}

export function normalizeStatement(text) {
  return String(text ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function statementSignature(record) {
  return createHash('sha256')
    .update([
      record?.type ?? '',
      record?.scope ?? '',
      normalizeStatement(record?.statement),
      record?.trusted?.stamp ?? '',
      record?.as_of ?? '',
    ].join('\u0000'))
    .digest('hex');
}

export function isActiveStatementRecord(record) {
  if (!record) return false;
  if (record.status === 'candidate') return true;
  if (record.status === 'accepted') {
    const superseded = Array.isArray(record.superseded_by) && record.superseded_by.length > 0;
    const expired = record.valid_until !== null && record.valid_until !== undefined;
    return !superseded && !expired;
  }
  return false;
}

function archivedDuplicates(records, archivedIds) {
  const diagnostics = [];
  records.forEach((record, index) => {
    if (archivedIds.has(record?.id)) {
      diagnostics.push({ code: 'ledger.duplicate_id', path: `$[${index}].id`, message: `${record.id} already exists in the cold archive (${ARCHIVE_FILENAME})` });
    }
  });
  return diagnostics;
}

export async function readMemoryInbox(root = process.cwd(), { env = process.env } = {}) {
  return readJsonlFile(memoryPaths(root, env).inbox);
}

async function fileSignature(path) {
  try {
    const info = await stat(path);
    return `${info.ino}:${info.size}:${info.mtimeMs}`;
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing';
    throw error;
  }
}

const SNAPSHOT_ATTEMPTS = 40;
const SNAPSHOT_RETRY_MS = 5;
const SNAPSHOT_READS = 3;

async function corpusSignature(paths) {
  return [
    await fileSignature(paths.events),
    await fileSignature(paths.inbox),
    await fileSignature(join(paths.cache, JOURNAL_FILENAME)),
  ];
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Polls only stat(journal.json) until it is gone, at most `polls` times.
// Returns true when no journal remains.
async function journalCleared(journal, polls) {
  for (let poll = 0; poll < polls; poll += 1) {
    if (await fileSignature(journal) === 'missing') return true;
    await sleep(SNAPSHOT_RETRY_MS);
  }
  return await fileSignature(journal) === 'missing';
}

async function readBoth(root, env = process.env) {
  return { ledger: await readMemoryLedger(root, { env }), inbox: await readMemoryInbox(root, { env }) };
}

// One read inside the memory lock: no writer is mid-operation there, and
// taking the lock recovers a journal a crashed writer left. A lock that stays
// busy falls back to a plain read (the lock holder is a live writer).
function readUnderLock(root, env = process.env) {
  return withMemoryLock(root, () => readBoth(root, env), {
    purpose: 'consistent read',
    waitMs: WRITE_LIMITS.hookLockWaitMs,
    onBusy: () => readBoth(root, env),
  });
}

// Reads the ledger and the inbox as one consistent snapshot, normally without
// the memory lock. A review appends to the ledger and then rewrites the inbox
// under a journal (journal.mjs), so a reader in between would see the
// candidate in both files. While a journal exists only its stat is polled
// (re-reading a 20 MB ledger on every poll cost seconds); once it is gone the
// files are read once, and again only when they changed during the read. A
// journal that stays (a writer crashed), or a store still changing after
// SNAPSHOT_READS reads, is read once under the lock instead of using a torn
// read.
//
// recover: false (Codex user-scope hooks) never waits on, recovers, or locks
// past a journal: any journal seen is an error, and a store still changing
// after SNAPSHOT_READS reads returns the last read rather than taking the lock.
export async function readMemoryCorpus(root = process.cwd(), { recover = true, env = process.env } = {}) {
  const paths = memoryPaths(root, env);
  const journal = join(paths.cache, JOURNAL_FILENAME);
  let read = null;
  let last = null;
  for (let attempt = 0; attempt <= SNAPSHOT_READS; attempt += 1) {
    if (!await journalCleared(journal, recover ? SNAPSHOT_ATTEMPTS : 0)) {
      if (!recover) throw new Error('project memory has a pending journal');
      break;
    }
    const before = await corpusSignature(paths);
    const candidate = await readBoth(root, env);
    const after = await corpusSignature(paths);
    if (!recover && (before[2] !== 'missing' || after[2] !== 'missing')) {
      throw new Error('project memory has a pending journal');
    }
    last = candidate;
    if (before.join('|') === after.join('|') && after[2] === 'missing') {
      read = candidate;
      break;
    }
    await sleep(SNAPSHOT_RETRY_MS);
  }
  const { ledger, inbox } = read ?? (recover ? await readUnderLock(root, env) : last);
  // A git merge can bring back the inbox line of a candidate that the other side
  // accepted. The ledger is the later state; upkeep removes the line.
  const inLedger = new Set(ledger.records.map((record) => record.id));
  return {
    records: [...ledger.records, ...inbox.records.filter((record) => !inLedger.has(record.id))],
    diagnostics: [...ledger.diagnostics, ...inbox.diagnostics],
  };
}

export async function readMemoryInput(filePath) {
  return parseMemoryInput(await readFile(filePath, 'utf8'), { source: filePath });
}

// Replaces a JSONL file atomically. The caller holds the memory lock.
export async function writeJsonlRecords(filePath, records) {
  await atomicWriteFile(filePath, renderJsonl(records));
}

async function readTextOrEmpty(filePath) {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

// Appends records to a JSONL file without touching existing lines, in one
// write call. The caller holds the lock of the store the file belongs to.
export async function appendJsonlRecords(filePath, records) {
  if (records.length === 0) return;
  await appendDurably(filePath, appendText(await readTextOrEmpty(filePath), records));
}

// Appends accepted records to events.jsonl after validating the whole ledger,
// all inside the memory lock, through the journal (a crash never leaves half
// a line behind).
export async function appendMemoryRecords(root, input, { dedupStatement = false } = {}) {
  const { records, notes } = Array.isArray(input) ? scrubNewRecords(input) : { records: input, notes: [] };
  const paths = await initMemoryProject(root);
  return withMemoryLock(root, async () => {
    const text = await readTextOrEmpty(paths.events);
    const parsed = parseJsonl(text, { source: relative(process.cwd(), paths.events) || paths.events });

    if (parsed.diagnostics.length > 0) {
      return { appended: 0, diagnostics: parsed.diagnostics };
    }

    const archivedIds = await readArchivedIds(root);
    const ledger = foldSupersession(parsed.records);
    const existingDiagnostics = validateMemoryRecords(ledger, { archivedIds });
    if (existingDiagnostics.length > 0) {
      return { appended: 0, diagnostics: existingDiagnostics };
    }

    let wanted = records;
    let skipped = 0;
    if (dedupStatement && Array.isArray(records)) {
      const activeSignatures = new Set(ledger.filter(isActiveStatementRecord).map(statementSignature));
      wanted = [];
      for (const record of records) {
        const sig = statementSignature(record);
        if (activeSignatures.has(sig)) {
          skipped += 1;
          continue;
        }
        if (isActiveStatementRecord(record)) activeSignatures.add(sig);
        wanted.push(record);
      }
      if (wanted.length === 0) {
        return { appended: 0, skipped, diagnostics: [], warnings: notes };
      }
    }

    const diagnostics = [
      ...validateAppendRecords(ledger, wanted, { archivedIds }),
      ...archivedDuplicates(wanted, archivedIds),
    ];
    if (diagnostics.length > 0) {
      return { appended: 0, ...(dedupStatement ? { skipped } : {}), diagnostics };
    }

    await commitJournaled(paths.cache, 'append', [{ path: paths.events, append: appendText(text, wanted) }]);
    return { appended: wanted.length, ...(dedupStatement ? { skipped } : {}), diagnostics: [], warnings: notes };
  }, { purpose: 'append' });
}

// Appends candidates to inbox.jsonl, validated with the ledger and inbox read
// inside the memory lock. Options:
// - skipExisting: drop records whose id is already in the ledger or inbox
//   (importers and hook captures, which may race with another capture of the
//   same item); `skipped` counts them.
// - onBusy: 'wait' (default) waits up to waitMs and then throws; 'spool'
//   (hooks) waits up to waitMs (default WRITE_LIMITS.hookLockWaitMs) and then
//   writes the records to the spool, which the next lock holder drains.
export async function appendInboxRecords(root, input, { skipExisting = false, dedupStatement = false, onBusy = 'wait', waitMs, recover = true } = {}) {
  const { records, notes } = scrubNewRecords(input);
  const paths = await initMemoryProject(root, { setup: recover });
  if (records.length === 0) return { appended: 0, skipped: 0, spooled: 0, diagnostics: [] };

  const spool = onBusy === 'spool';
  return withMemoryLock(root, async () => {
    const corpus = await readMemoryCorpus(root, { recover });

    if (corpus.diagnostics.length > 0) {
      return { appended: 0, skipped: 0, spooled: 0, diagnostics: corpus.diagnostics };
    }

    // Archived ids still count as known, so a nightly re-import does not
    // propose an archived rejection again.
    const archivedIds = await readArchivedIds(root);
    const existingIds = new Set([...corpus.records.map((record) => record.id), ...archivedIds]);
    const activeBySig = dedupStatement ? new Map() : null;
    if (activeBySig) {
      for (const existing of corpus.records) {
        if (!isActiveStatementRecord(existing)) continue;
        const sig = statementSignature(existing);
        if (!activeBySig.has(sig)) activeBySig.set(sig, new Set());
        activeBySig.get(sig).add(existing.id);
      }
    }
    const wanted = [];
    for (const record of records) {
      if (skipExisting && existingIds.has(record.id)) continue;
      if (activeBySig) {
        const sig = statementSignature(record);
        const matchingIds = activeBySig.get(sig);
        if (matchingIds && matchingIds.size > 0) {
          const explicitTargets = new Set(record.supersedes ?? []);
          if (![...matchingIds].some((id) => explicitTargets.has(id))) continue;
        }
        if (isActiveStatementRecord(record)) {
          if (!activeBySig.has(sig)) activeBySig.set(sig, new Set());
          activeBySig.get(sig).add(record.id);
        }
      }
      if (skipExisting) existingIds.add(record.id);
      wanted.push(record);
    }
    const skipped = records.length - wanted.length;
    const diagnostics = [
      ...validateMemoryRecords([...corpus.records, ...wanted], {
        requireSupersessionBacklinks: false,
        requireSupersededStatus: false,
        archivedIds,
      }),
      ...archivedDuplicates(wanted, archivedIds),
    ];
    if (diagnostics.length > 0) {
      return { appended: 0, skipped, spooled: 0, diagnostics };
    }

    await appendJsonlRecords(paths.inbox, wanted);
    return { appended: wanted.length, skipped, spooled: 0, diagnostics: [], warnings: notes };
  }, {
    purpose: 'inbox append',
    recover,
    waitMs: waitMs ?? (spool ? WRITE_LIMITS.hookLockWaitMs : WRITE_LIMITS.lockWaitMs),
    onBusy: spool
      ? async () => {
        await spoolInboxRecords(projectWriteTarget(root), records);
        return { appended: 0, skipped: 0, spooled: records.length, diagnostics: [] };
      }
      : 'throw',
  });
}

// New text entering the ledger or inbox: guessed secrets (seed phrases, key
// bytes) are redacted, never rejected, and the caller gets a note per record.
// Records already stored are never passed through this.
export function scrubNewRecords(records) {
  const notes = [];
  const scrubbed = records.map((record, index) => {
    const { value, paths } = scrubHeuristicSecrets(record, `$[${index}]`);
    if (paths.length > 0) notes.push(heuristicRedactionNote(paths));
    return value;
  });
  return { records: scrubbed, notes };
}
