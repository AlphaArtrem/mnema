// Retention: keeps the store from growing without bound. Three jobs, each
// safe to run at any time and run together by upkeep at most once a day
// (upkeep.mjs `retention` step):
//
//   archiveInactive   moves rejected and superseded records that have been
//                     inactive for a while out of events.jsonl into the cold
//                     archive `events.archive.jsonl` (append), with their
//                     freshness rows dropped
//   compactFreshness  rewrites freshness.jsonl to the rows that decide each
//                     record's folded state (freshness-state.mjs)
//   pruneCaches       removes old backup directories and embedding caches of
//                     providers no longer in use
//
// Data rewrites hold memory.lock and go through the journal (journal.mjs), so
// a crash at any point either rolls forward or back on the next lock; lines
// that stay are kept byte-for-byte. Hot loads never read the archive; archived
// ids still count as known (store.mjs readArchivedIds) and `findArchived`
// returns an archived record by id.
import { lstat, open, readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWriteFile } from './atomic-file.mjs';
import { readColdArchiveIndex, rebuildColdArchiveIndex } from './archive-index.mjs';
import {
  COMPACTION_FILENAMES,
  inactiveSince,
  planCompaction,
  renderCompactionJsonl,
  renderCompactionMarkdown,
} from './compaction.mjs';
import { compactFreshnessEvents } from './freshness-state.mjs';
import { rebuildMemoryIndex } from './indexer.mjs';
import { commitJournaled } from './journal.mjs';
import { parseJsonl } from './jsonl.mjs';
import { withStoreEnv } from './layout.mjs';
import { loadPolicy } from './policy.mjs';
import {
  PROJECTION_FILENAMES,
  PROJECTION_MAX_BYTES,
  writeMemoryProjections,
} from './projections.mjs';
import { normalizeRetrievalConfig } from './retrieval-adapters/config.mjs';
import { readAutoResolution } from './retrieval-adapters/embeddings.mjs';
import { hasNoSupersession } from './search.mjs';
import {
  ARCHIVE_FILENAME,
  archiveLineId,
  foldSupersession,
  memoryPaths,
  readArchivedIds,
  readColdArchiveRecords,
} from './store.mjs';
import { validateMemoryRecords } from './validate.mjs';
import { withCacheLock, withMemoryLock } from './write-layer.mjs';

export { ARCHIVE_FILENAME, readArchivedIds, readColdArchiveRecords };

const DAY_MS = 86_400_000;
export const RETENTION_DEFAULTS = Object.freeze({ archiveAfterDays: 30, cacheKeepDays: 14, intervalHours: 24 });
export const RETENTION_RECORD_FILENAME = 'retention-last.json';
const RETENTION_RECORD_SCHEMA = 'mnema.retention-run.v1';

// Backup directory prefixes under cache/. Only migrate-backup- is written by
// this code (migrate.mjs), so only it is pruned automatically; the others are
// hand- or session-made copies nobody agreed to delete, reported as
// `manual_candidates` instead.
export const AUTO_PRUNE_PREFIXES = Object.freeze(['migrate-backup-']);
export const BACKUP_PREFIXES = Object.freeze(['migrate-backup-', 'pre-switch-', 'pre-upgrade-', 'fastpath-sim-']);
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;
const EMBEDDING_FILE = /^([a-z0-9_-]+)\.(vec|idx\.json)$/;

async function readTextOrEmpty(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

// Non-empty lines; parseJsonl skips the same blank lines, so index i of this
// array is the line record i was parsed from.
function nonEmptyLines(text) {
  return text.split(/\r?\n/).filter((line) => line.trim() !== '');
}

function joinLines(lines) {
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

function failure(diagnostics) {
  return { ok: false, diagnostics };
}

async function checkSafeArchiveTarget(archivePath) {
  try {
    const info = await lstat(archivePath);
    if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) {
      return failure([{ code: 'store.unsafe_archive', path: ARCHIVE_FILENAME, message: 'refusing symlinked or hardlinked archive file' }]);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Cold archive

function links(record) {
  return [...(record?.supersedes ?? []), ...(record?.superseded_by ?? [])];
}

// Ids to archive: rejected and superseded ledger records inactive since before
// `cutoff` (epoch ms). Retired records stay: they drive retired-script
// warnings. A record that any record staying hot (ledger or inbox) links to
// stays too, repeated until nothing changes, so the hot ledger never holds a
// link to an archived id and every existing validator passes unchanged.
// `ledger` must be folded (foldSupersession).
export function planArchive(ledger, inbox, { cutoff }) {
  const archive = new Set();
  for (const record of ledger) {
    if (record.status !== 'rejected' && record.status !== 'superseded') continue;
    const since = Date.parse(inactiveSince(record) ?? '');
    if (Number.isFinite(since) && since <= cutoff) archive.add(record.id);
  }
  const all = [...ledger, ...inbox];
  let changed = archive.size > 0;
  while (changed) {
    changed = false;
    for (const record of all) {
      if (archive.has(record.id) && record.status !== 'candidate') continue;
      for (const id of links(record)) {
        if (archive.delete(id)) changed = true;
      }
    }
  }
  return archive;
}

// Moves inactive records to the cold archive. Options: olderThanDays (30),
// now, dryRun (plan only). Returns { ok, archived: [ids], freshness_dropped,
// bytes_before, bytes_after } or { ok: false, diagnostics } (nothing written).
export async function archiveInactive(root, { olderThanDays = RETENTION_DEFAULTS.archiveAfterDays, now = new Date(), dryRun = false } = {}) {
  const paths = memoryPaths(root);
  return withMemoryLock(root, async () => {
    const [ledgerText, inboxText, logText] = await Promise.all([paths.events, paths.inbox, paths.freshness].map(readTextOrEmpty));
    const parsedLedger = parseJsonl(ledgerText, { source: 'events.jsonl' });
    const inbox = parseJsonl(inboxText, { source: 'inbox.jsonl' });
    const log = parseJsonl(logText, { source: 'freshness.jsonl' });
    const readIssues = [...parsedLedger.diagnostics, ...inbox.diagnostics, ...log.diagnostics];
    if (readIssues.length > 0) return failure(readIssues);

    const ledger = foldSupersession(parsedLedger.records);
    const archive = planArchive(ledger, inbox.records, { cutoff: now.getTime() - olderThanDays * DAY_MS });
    const base = { ok: true, archived: [...archive], freshness_dropped: 0, bytes_before: Buffer.byteLength(ledgerText), bytes_after: Buffer.byteLength(ledgerText) };
    if (archive.size === 0) return base;

    const lines = nonEmptyLines(ledgerText);
    const hotLines = lines.filter((_line, index) => !archive.has(ledger[index].id));
    const coldLines = lines.filter((_line, index) => archive.has(ledger[index].id));
    const hotRecords = ledger.filter((record) => !archive.has(record.id));
    const nextArchivedIds = new Set([...await readArchivedIds(root), ...archive]);
    // Safety net: the hot ledger must validate on its own before anything moves.
    const issues = validateMemoryRecords(hotRecords, { archivedIds: nextArchivedIds });
    if (issues.length > 0) return failure(issues);

    const logLines = nonEmptyLines(logText);
    const keptLog = logLines.filter((_line, index) => !archive.has(log.records[index]?.record_id));
    const result = { ...base, freshness_dropped: logLines.length - keptLog.length, bytes_after: Buffer.byteLength(joinLines(hotLines)) };
    if (dryRun) return result;

    const unsafeArchive = await checkSafeArchiveTarget(paths.archive);
    if (unsafeArchive) return unsafeArchive;

    const archiveText = await readTextOrEmpty(paths.archive);
    const separator = archiveText === '' || archiveText.endsWith('\n') ? '' : '\n';
    // Archive first: a crash after it rolls forward (journal.mjs), so a record
    // is never only in the journal.
    const steps = [
      { path: paths.archive, append: `${separator}${joinLines(coldLines)}` },
      { path: paths.events, contents: joinLines(hotLines) },
    ];
    if (keptLog.length !== logLines.length) steps.push({ path: paths.freshness, contents: joinLines(keptLog) });
    await commitJournaled(paths.cache, 'retention-archive', steps);
    await rebuildColdArchiveIndex(root);
    return result;
  }, { purpose: 'retention archive' });
}

// The archived record with `id`, or null. Uses the byte-offset archive index
// when available and falls back to scanning the archive file.
export async function findArchived(root, id) {
  const paths = memoryPaths(root);
  const index = await readColdArchiveIndex(root);
  if (index.archive_size === 0) return null;
  const entry = index.entries?.[id];
  if (!entry) return null;

  if (Number.isInteger(entry.offset) && Number.isInteger(entry.length) && entry.length > 0) {
    try {
      const handle = await open(paths.archive, 'r');
      try {
        const buf = Buffer.allocUnsafe(entry.length);
        const { bytesRead } = await handle.read(buf, 0, entry.length, entry.offset);
        if (bytesRead === entry.length) {
          const parsed = JSON.parse(buf.toString('utf8'));
          if (parsed?.id === id) return parsed;
        }
      } finally {
        await handle.close();
      }
    } catch {
      // Fall back to line-by-line scan below.
    }
  }

  const text = await readTextOrEmpty(paths.archive);
  for (const line of text.split('\n')) {
    if (line.trim() === '' || archiveLineId(line) !== id) continue;
    return JSON.parse(line);
  }
  return null;
}

// ---------------------------------------------------------------------------
// SSOT hot-ledger compaction (`compact --apply`)

const ISO_SECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

export function isPureImporterDocFact(record) {
  if (!record || record.created_by !== 'importer') return false;
  return (typeof record.id === 'string' && record.id.startsWith('mem_import_doc_'))
    || (Array.isArray(record.tags) && record.tags.includes('doc-fact'));
}

function isArchivableInactive(record, cutoff) {
  if (record.status === 'rejected') return true;
  if (
    record.status === 'superseded'
    || record.status === 'retired'
    || (record.status === 'accepted' && hasNoSupersession(record) && record.valid_until)
  ) {
    const since = Date.parse(inactiveSince(record) ?? '');
    return Number.isFinite(since) && since <= cutoff;
  }
  return false;
}

function recordReferences(record) {
  return [
    ...links(record),
    ...(record?.archived_supersedes ?? []),
    record?.review?.auto_review?.merged_into,
  ].filter(Boolean);
}

function selectCompactionArchive(ledger, inboxRecords, { purgeDocFacts, cutoff }) {
  const archive = new Set();
  const docFactOnly = new Set();
  for (const record of ledger) {
    const inactive = isArchivableInactive(record, cutoff);
    const docFact = purgeDocFacts && isPureImporterDocFact(record);
    if (inactive || docFact) archive.add(record.id);
    if (docFact && !inactive) docFactOnly.add(record.id);
  }

  let changed = archive.size > 0;
  while (changed) {
    changed = false;
    for (const record of ledger) {
      if (archive.has(record.id)) continue;
      // If a surviving hot superseded record has superseded_by pointing to an
      // archivable replacement, keep that replacement hot.
      for (const id of record.superseded_by ?? []) {
        if (archive.delete(id)) changed = true;
      }
      // Keep pure importer doc_facts hot when referenced by surviving agent/human records.
      if (record.created_by !== 'importer') {
        for (const id of recordReferences(record)) {
          if (docFactOnly.has(id) && archive.delete(id)) changed = true;
        }
      }
    }
    for (const candidate of inboxRecords) {
      for (const id of links(candidate)) {
        if (archive.delete(id)) changed = true;
      }
      for (const id of recordReferences(candidate)) {
        if (docFactOnly.has(id) && archive.delete(id)) changed = true;
      }
    }
  }
  return archive;
}

const CAPPED_PROJECTION_FILES = Object.freeze([
  PROJECTION_FILENAMES.currentState,
  PROJECTION_FILENAMES.retiredSuperseded,
  PROJECTION_FILENAMES.traps,
  PROJECTION_FILENAMES.sessionChecklist,
  COMPACTION_FILENAMES.markdown,
]);

// Fast check for whether the hot ledger or capped projections need SSOT compaction.
// Returns { needed: boolean, unreadable?: boolean }.
export async function needsSsotCompaction(root, { env = process.env, now = new Date() } = {}) {
  const paths = memoryPaths(root, env);
  for (const name of CAPPED_PROJECTION_FILES) {
    try {
      const info = await stat(join(paths.projections, name));
      if (info.size > PROJECTION_MAX_BYTES) return { needed: true };
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    }
  }

  const text = await readTextOrEmpty(paths.events);
  if (text.trim() === '') return { needed: false };
  const parsed = parseJsonl(text, { source: 'events.jsonl' });
  if (parsed.diagnostics.length > 0) return { needed: false, unreadable: true };
  const ledger = foldSupersession(parsed.records);
  const cutoff = now.getTime() - RETENTION_DEFAULTS.archiveAfterDays * DAY_MS;

  const inboxText = await readTextOrEmpty(paths.inbox);
  const inbox = parseJsonl(inboxText, { source: 'inbox.jsonl' });
  if (inbox.diagnostics.length > 0) return { needed: false, unreadable: true };

  const archive = selectCompactionArchive(ledger, inbox.records, { purgeDocFacts: true, cutoff });
  if (archive.size === 0) return { needed: false };
  if (archive.size >= 10) return { needed: true };

  for (const record of ledger) {
    if (!archive.has(record.id)) continue;
    if (isPureImporterDocFact(record)) return { needed: true };
    if (record.created_by === 'importer' && record.status === 'rejected') return { needed: true };
  }
  return { needed: false };
}

export async function compactApply(root, {
  purgeDocFacts = false,
  supersededAfterDays = RETENTION_DEFAULTS.archiveAfterDays,
  dryRun = false,
  asOf,
  now = new Date(),
  env = process.env,
} = {}) {
  return withStoreEnv(env, async () => {
    let effectiveNow = now;
    if (asOf !== undefined && asOf !== null) {
      if (typeof asOf !== 'string' || !ISO_SECONDS.test(asOf) || Number.isNaN(Date.parse(asOf))) {
        return failure([{ code: 'input.invalid', path: 'as_of', message: 'must be a UTC timestamp like 2026-09-18T00:00:00Z' }]);
      }
      effectiveNow = new Date(asOf);
    }

    const paths = memoryPaths(root, env);
    const locked = await withMemoryLock(root, async () => {
      const [ledgerText, inboxText, logText, existingArchivedIds] = await Promise.all([
        readTextOrEmpty(paths.events),
        readTextOrEmpty(paths.inbox),
        readTextOrEmpty(paths.freshness),
        readArchivedIds(root, { env }),
      ]);
      const parsedLedger = parseJsonl(ledgerText, { source: 'events.jsonl' });
      const inbox = parseJsonl(inboxText, { source: 'inbox.jsonl' });
      const log = parseJsonl(logText, { source: 'freshness.jsonl' });
      const readIssues = [...parsedLedger.diagnostics, ...inbox.diagnostics, ...log.diagnostics];
      if (readIssues.length > 0) return failure(readIssues);

      const rawLedger = parsedLedger.records;
      const ledger = foldSupersession(rawLedger);
      const cutoff = effectiveNow.getTime() - supersededAfterDays * DAY_MS;
      const archive = selectCompactionArchive(ledger, inbox.records, { purgeDocFacts, cutoff });

      const plan = planCompaction(ledger, { now: effectiveNow, afterDays: supersededAfterDays });
      const nextArchivedIds = new Set([...existingArchivedIds, ...archive]);
      const lines = nonEmptyLines(ledgerText);
      const hotRecords = [];
      const hotLines = [];
      const coldLines = [];
      let migratedCount = 0;

      for (let index = 0; index < ledger.length; index += 1) {
        const folded = ledger[index];
        const raw = rawLedger[index];
        if (archive.has(folded.id)) {
          coldLines.push(folded === raw ? lines[index] : JSON.stringify(folded));
          continue;
        }
        const toMigrate = (raw.supersedes ?? []).filter((id) => archive.has(id) || existingArchivedIds.has(id));
        if (toMigrate.length > 0) {
          migratedCount += 1;
          const keep = (list) => (list ?? []).filter((id) => !archive.has(id) && !existingArchivedIds.has(id));
          const mergedArchived = [...new Set([...(raw.archived_supersedes ?? []), ...toMigrate])];
          const updatedRaw = { ...raw, supersedes: keep(raw.supersedes), archived_supersedes: mergedArchived };
          const updatedFolded = {
            ...folded,
            supersedes: keep(folded.supersedes),
            archived_supersedes: [...new Set([...(folded.archived_supersedes ?? []), ...toMigrate])],
          };
          hotRecords.push(updatedFolded);
          hotLines.push(JSON.stringify(updatedRaw));
        } else {
          hotRecords.push(folded);
          hotLines.push(lines[index]);
        }
      }

      const issues = validateMemoryRecords(hotRecords, { archivedIds: nextArchivedIds });
      if (issues.length > 0) return failure(issues);

      const bytesBefore = Buffer.byteLength(ledgerText);
      const hotContents = joinLines(hotLines);
      const bytesAfter = Buffer.byteLength(hotContents);

      const keptFreshness = new Set(compactFreshnessEvents(log.records, new Set(hotRecords.map((record) => record.id))));
      const logLines = nonEmptyLines(logText);
      const keptLogLines = logLines.filter((_line, index) => keptFreshness.has(log.records[index]));
      const freshnessContents = joinLines(keptLogLines);
      const freshness = {
        ok: true,
        before: logLines.length,
        after: keptLogLines.length,
        bytes_before: Buffer.byteLength(logText),
        bytes_after: Buffer.byteLength(freshnessContents),
      };

      if (!dryRun) {
        if (coldLines.length > 0) {
          const unsafeArchive = await checkSafeArchiveTarget(paths.archive);
          if (unsafeArchive) return unsafeArchive;
        }

        const steps = [];
        if (coldLines.length > 0) {
          const archiveText = await readTextOrEmpty(paths.archive);
          const separator = archiveText === '' || archiveText.endsWith('\n') ? '' : '\n';
          steps.push({ path: paths.archive, append: `${separator}${joinLines(coldLines)}` });
        }
        if (archive.size > 0 || migratedCount > 0) {
          steps.push({ path: paths.events, contents: hotContents });
        }
        if (keptLogLines.length !== logLines.length) {
          steps.push({ path: paths.freshness, contents: freshnessContents });
        }
        if (steps.length > 0) {
          await commitJournaled(paths.cache, 'compact-apply', steps);
        }
        if (coldLines.length > 0) await rebuildColdArchiveIndex(root, { env });

        const indexResult = await rebuildMemoryIndex(root, [...hotRecords, ...inbox.records]);
        const projectionPaths = await writeMemoryProjections(root, hotRecords);
        await atomicWriteFile(join(paths.projections, COMPACTION_FILENAMES.jsonl), renderCompactionJsonl(plan), { fsync: false });
        await atomicWriteFile(join(paths.projections, COMPACTION_FILENAMES.markdown), renderCompactionMarkdown(plan, { applied: true }), { fsync: false });
        const written = [
          ...projectionPaths,
          join(paths.projections, COMPACTION_FILENAMES.jsonl),
          join(paths.projections, COMPACTION_FILENAMES.markdown),
        ];

        return {
          ok: true,
          ledgerBefore: ledger.length,
          hotRecords,
          archive: [...archive],
          migratedCount,
          bytesBefore,
          bytesAfter,
          freshness,
          indexResult,
          plan,
          written,
        };
      }

      return {
        ok: true,
        ledgerBefore: ledger.length,
        hotRecords,
        archive: [...archive],
        migratedCount,
        bytesBefore,
        bytesAfter,
        freshness,
        indexResult: null,
        plan,
        written: [],
      };
    }, { purpose: 'compact apply' });

    if (!locked.ok) return locked;

    const verb = dryRun ? 'Would archive' : 'Archived';
    const text = [
      `${verb} ${locked.archive.length} of ${locked.ledgerBefore} ledger record(s); ${locked.hotRecords.length} hot record(s) remain (${locked.bytesBefore} -> ${locked.bytesAfter} bytes).`,
      `Freshness: ${locked.freshness.before} -> ${locked.freshness.after} row(s).`,
      dryRun ? 'Dry run: nothing written.' : `Rebuilt projections and index (${locked.indexResult?.ok ? `${locked.indexResult.records} record(s)` : locked.indexResult?.reason ?? 'skipped'}).`,
      '',
    ].join('\n');

    return {
      ok: true,
      applied: !dryRun,
      dry_run: dryRun,
      purge_doc_facts: purgeDocFacts,
      archived: locked.archive,
      archived_count: locked.archive.length,
      migrated_count: locked.migratedCount,
      hot_count: locked.hotRecords.length,
      ledger_before: locked.ledgerBefore,
      bytes_before: locked.bytesBefore,
      bytes_after: locked.bytesAfter,
      freshness: locked.freshness,
      index: locked.indexResult,
      eligible_records: locked.plan.eligible_records,
      summary_groups: locked.plan.summaries.length,
      written: locked.written,
      text,
    };
  });
}

// ---------------------------------------------------------------------------
// Freshness compaction

// Rewrites freshness.jsonl to the rows that decide the folded state (see
// compactFreshnessEvents) and drops rows for records not in the ledger. The
// folded state of every record is the same before and after. Options: dryRun.
// Returns { ok, before, after, bytes_before, bytes_after }.
export async function compactFreshness(root, { dryRun = false } = {}) {
  const paths = memoryPaths(root);
  return withMemoryLock(root, async () => {
    const [ledgerText, logText] = await Promise.all([readTextOrEmpty(paths.events), readTextOrEmpty(paths.freshness)]);
    const ledger = parseJsonl(ledgerText, { source: 'events.jsonl' });
    const log = parseJsonl(logText, { source: 'freshness.jsonl' });
    const readIssues = [...ledger.diagnostics, ...log.diagnostics];
    if (readIssues.length > 0) return failure(readIssues);

    const kept = new Set(compactFreshnessEvents(log.records, new Set(ledger.records.map((record) => record.id))));
    const lines = nonEmptyLines(logText);
    const keptLines = lines.filter((_line, index) => kept.has(log.records[index]));
    const contents = joinLines(keptLines);
    const result = { ok: true, before: lines.length, after: keptLines.length, bytes_before: Buffer.byteLength(logText), bytes_after: Buffer.byteLength(contents) };
    if (dryRun || keptLines.length === lines.length) return result;
    await commitJournaled(paths.cache, 'retention-freshness', [{ path: paths.freshness, contents }]);
    return result;
  }, { purpose: 'freshness compaction' });
}

// ---------------------------------------------------------------------------
// Cache pruning

// When a backup was taken, from its name (copies do not keep mtimes), or null.
export function backupStamp(name, prefix) {
  const rest = name.slice(prefix.length);
  let match = /^(\d{4})-(\d\d)-(\d\d)T(\d\d)-(\d\d)-(\d\d)(?:-(\d{3}))?Z$/.exec(rest);
  if (!match) match = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(rest);
  if (!match) match = /^(\d{4})-(\d\d)-(\d\d)$/.exec(rest);
  if (!match) return null;
  const [year, month, day, hour = 0, minute = 0, second = 0] = match.slice(1, 7).map((value) => Number(value ?? 0));
  const time = Date.UTC(year, month - 1, day, hour, minute, second);
  return Number.isFinite(time) ? time : null;
}

// Bytes under `path`, without following symlinks.
async function treeBytes(path) {
  const info = await lstat(path);
  if (!info.isDirectory()) return info.size;
  let total = 0;
  for (const name of await readdir(path)) total += await treeBytes(join(path, name));
  return total;
}

// Real directories (not symlinks) directly under cache/ whose name starts
// with a known backup prefix, with their time and prefix.
async function listBackups(cache) {
  const found = [];
  for (const name of await readdir(cache)) {
    const prefix = BACKUP_PREFIXES.find((item) => name.startsWith(item));
    if (!prefix || !SAFE_NAME.test(name) || name.includes('..')) continue;
    const path = join(cache, name);
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isDirectory()) continue;
    found.push({ name, path, prefix, at: backupStamp(name, prefix) ?? info.mtimeMs });
  }
  return found;
}

// Providers whose embedding caches are in use. `local` always is: `auto`
// falls back to it whenever its chosen provider is unreachable. Null when the
// policy cannot be read (then nothing is pruned).
async function providersInUse(root) {
  const policy = await loadPolicy(root);
  if (!policy.ok) return null;
  const settings = normalizeRetrievalConfig(policy.policy.retrieval).adapters.embeddings;
  const inUse = new Set(['local']);
  if (!settings.enabled) return inUse;
  if (settings.provider !== 'auto') inUse.add(settings.provider);
  else {
    const recorded = await readAutoResolution(root);
    if (recorded?.provider) inUse.add(recorded.provider);
  }
  return inUse;
}

async function removePath(path, { dryRun }) {
  const bytes = await treeBytes(path);
  // rm removes symlinks inside the tree, never their targets.
  if (!dryRun) await rm(path, { recursive: true, force: true });
  return bytes;
}

async function pruneEmbeddings(root, cache, { cutoff, dryRun }) {
  const dir = join(cache, 'embeddings');
  let names;
  try {
    names = await readdir(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const inUse = await providersInUse(root);
  if (inUse === null) return [];
  const removed = [];
  for (const name of names) {
    const match = EMBEDDING_FILE.exec(name);
    if (!match || inUse.has(match[1])) continue;
    const path = join(dir, name);
    const info = await lstat(path);
    if (!info.isFile() || info.mtimeMs > cutoff) continue;
    removed.push({ name: `embeddings/${name}`, bytes: await removePath(path, { dryRun }) });
  }
  return removed;
}

// Removes migrate-backup directories older than keepDays (the newest stays
// when keepNewest) and embedding files of providers not in use that were not
// written for keepDays. Other known backup prefixes older than keepDays are
// only reported. Options: keepDays (14), keepNewest (true), now, dryRun.
// Returns { ok, removed: [{ name, bytes }], removed_bytes,
// manual_candidates: [{ name, bytes }] }.
export async function pruneCaches(root, { keepDays = RETENTION_DEFAULTS.cacheKeepDays, keepNewest = true, now = new Date(), dryRun = false } = {}) {
  const { cache } = memoryPaths(root);
  const cutoff = now.getTime() - keepDays * DAY_MS;
  const removed = [];
  const manual = [];
  let backups;
  try {
    backups = await listBackups(cache);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    backups = [];
  }
  for (const prefix of BACKUP_PREFIXES) {
    const group = backups.filter((item) => item.prefix === prefix).sort((left, right) => right.at - left.at);
    const automatic = AUTO_PRUNE_PREFIXES.includes(prefix);
    for (const [index, item] of group.entries()) {
      if (item.at > cutoff) continue;
      if (!automatic) {
        manual.push({ name: item.name, bytes: await treeBytes(item.path) });
        continue;
      }
      if (keepNewest && index === 0) continue;
      removed.push({ name: item.name, bytes: await removePath(item.path, { dryRun }) });
    }
  }
  // Under the embeddings cache lock, so a writer is never cut off; a busy
  // lock skips embeddings this time.
  const embeddings = await withCacheLock(root, 'embeddings', () => pruneEmbeddings(root, cache, { cutoff, dryRun }), { onBusy: () => [] });
  removed.push(...embeddings);
  return { ok: true, removed, removed_bytes: removed.reduce((sum, item) => sum + item.bytes, 0), manual_candidates: manual };
}

// ---------------------------------------------------------------------------
// Upkeep entry point

function recordPath(root) {
  return join(memoryPaths(root).cache, RETENTION_RECORD_FILENAME);
}

// True when retention has not run in the last 24 hours (or never ran).
export async function retentionIsDue(root, now = new Date()) {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(recordPath(root), 'utf8'));
  } catch (error) {
    // Missing or unreadable: run (a corrupt stamp only means one extra run).
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return true;
    throw error;
  }
  const ranAt = Date.parse(parsed?.ran_at ?? '');
  return !Number.isFinite(ranAt) || now.getTime() - ranAt >= RETENTION_DEFAULTS.intervalHours * 3_600_000;
}

// Runs archive, freshness compaction and cache pruning, then stamps the run.
// Returns { ok, archived, freshness, caches } or the first failure.
export async function runRetention(root, { now = new Date(), dryRun = false } = {}) {
  const archive = await archiveInactive(root, { now, dryRun });
  if (!archive.ok) return archive;
  const freshness = await compactFreshness(root, { dryRun });
  if (!freshness.ok) return freshness;
  const caches = await pruneCaches(root, { now, dryRun });
  const result = { ok: true, archived: archive.archived.length, freshness_dropped: archive.freshness_dropped + freshness.before - freshness.after, ledger_bytes_saved: archive.bytes_before - archive.bytes_after, freshness_bytes_saved: freshness.bytes_before - freshness.bytes_after, removed_bytes: caches.removed_bytes, removed: caches.removed.map((item) => item.name), manual_candidates: caches.manual_candidates };
  if (!dryRun) {
    await atomicWriteFile(recordPath(root), `${JSON.stringify({ schema: RETENTION_RECORD_SCHEMA, ran_at: now.toISOString(), ...result, ok: undefined }, null, 2)}\n`);
  }
  return result;
}
