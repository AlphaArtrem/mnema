// Latest-wins writes for records the CLI accepts at once (stage, handoff,
// attempt). Under the memory lock: find the current record the new one
// replaces, append the new one (its `supersedes` names the old one), validate
// the whole ledger as readers see it, and commit through the journal. Nothing
// here enters the review queue; callers build fully reviewed, accepted records.
//
// Append-only: the old line is never rewritten. Readers derive its
// `superseded_by`, status and valid_until with foldSupersession (store.mjs,
// re-exported here), so a re-record costs one appended line instead of a
// rewrite of the whole ledger, and two branches that each record a stage merge
// without a conflict on the old stage's line.
import { execFile as execFileCallback } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { validateMemoryRecords } from './validate.mjs';
import { appendText, parseJsonl } from './jsonl.mjs';
import { commitJournaled } from './journal.mjs';
import { foldSupersession, initMemoryProject, isLatestWinsRecord, isLatestWinsSlot, memoryPaths, readArchivedIds } from './store.mjs';

export { foldSupersession, isLatestWinsRecord, isLatestWinsSlot };
import { withMemoryLock } from './write-layer.mjs';
import { SAFE_GIT_FLAGS } from './git-provenance.mjs';

const execFile = promisify(execFileCallback);

// ISO time without milliseconds, the ledger's timestamp form.
export function isoSecond(now) {
  return now.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export async function gitShortSha(root) {
  try {
    const { stdout } = await execFile('git', [...SAFE_GIT_FLAGS, 'rev-parse', '--short', 'HEAD'], { cwd: root, timeout: 5000 });
    return stdout.trim() || null;
  } catch {
    // Not a git repository (or no commits yet): provenance simply has no sha.
    return null;
  }
}

// The ledger text and its parsed records, supersession folded ('' and [] when
// there is no ledger yet).
export async function readLedger(eventsPath) {
  let text = '';
  try {
    text = await readFile(eventsPath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const parsed = parseJsonl(text);
  return { text, records: foldSupersession(parsed.records), diagnostics: parsed.diagnostics };
}

// True for an accepted record nothing has superseded yet.
export function isCurrent(record) {
  return record.status === 'accepted' && (record.superseded_by ?? []).length === 0;
}

// The idea identity of an attempt (`idea-<hex>` tag), or null.
const IDEA_TAG = /^idea-[0-9a-f]{12}$/;
function ideaTag(record) {
  return (record.tags ?? []).find((tag) => IDEA_TAG.test(tag)) ?? null;
}

// Other current records in the same slot as `current`: same type and
// subject, or for attempts the same thread and idea tag. Two exist after a merge of two
// branches that each recorded the slot.
function sameSlot(record, current) {
  if (record.id === current.id || record.type !== current.type || !isLatestWinsSlot(record)) return false;
  const tag = current.type === 'experiment' ? ideaTag(current) : null;
  if (tag === null) return record.subject === current.subject;
  const thread = /^attempt ([a-z0-9][a-z0-9-]{0,39}): /.exec(current.subject)?.[1];
  return thread !== undefined && record.subject?.startsWith(`attempt ${thread}: `) && ideaTag(record) === tag;
}

// Adds every other current record of the slot to the new record's
// `supersedes`, so the next write closes them all, not only the one
// findCurrent picked. A caller with findAllCurrent has already done this.
function withOtherCurrent(record, records, current) {
  if (!current) return record;
  const replaced = new Set(records.flatMap((item) => item.supersedes ?? []));
  const extra = records.filter((item) => isCurrent(item) && !replaced.has(item.id) && sameSlot(item, current)).map((item) => item.id);
  const supersedes = [...new Set([...(record.supersedes ?? []), ...extra])];
  return supersedes.length === (record.supersedes ?? []).length ? record : { ...record, supersedes };
}

// findCurrent(records) -> the record the new one replaces, or null.
// findAllCurrent(records) -> optional: every current record the new one closes
//   (two after a merge of two branches); defaults to [findCurrent's result].
// isUnchanged(current) -> true when writing would repeat it (a no-op); only
//   asked when there is a single current record.
// build(current, all) -> the new accepted record (with supersedes set by the
//   caller to the ids of `all`).
// Returns { ok, changed: false, current } | { ok, changed: true, record, superseded }
// | { ok: false, diagnostics }.
export async function writeLatestWins(root, { purpose, journal, findCurrent, findAllCurrent = null, isUnchanged, build, initialize = true }) {
  // An explicit closure requires an existing ledger and must not set up a project on rejection.
  const paths = initialize ? await initMemoryProject(root) : memoryPaths(root);
  return withMemoryLock(root, async () => {
    const { text, records, diagnostics } = await readLedger(paths.events);
    if (diagnostics.length > 0) return { ok: false, diagnostics };
    const current = findCurrent(records);
    const all = findAllCurrent ? findAllCurrent(records) : (current ? [current] : []);
    if (current && all.length <= 1 && isUnchanged(current)) return { ok: true, changed: false, current };

    const record = withOtherCurrent(build(current, all), records, current);
    const archivedIds = await readArchivedIds(root);
    // Validated as readers will see it: the new line folded onto the ledger.
    const errors = validateMemoryRecords(foldSupersession([...records, record]), { archivedIds });
    if (errors.length > 0) return { ok: false, diagnostics: errors };

    await commitJournaled(paths.cache, journal, [{ path: paths.events, append: appendText(text, [record]) }]);
    return { ok: true, changed: true, record, superseded: current?.id ?? null };
  }, { purpose });
}
