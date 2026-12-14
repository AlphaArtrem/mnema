// The single write layer for canonical memory files.
//
// Every mutation of events.jsonl, inbox.jsonl, and freshness.jsonl runs inside
// withWriteLock (withMemoryLock for a project, withQueueLock for any review
// queue, including the shared store): one advisory lock per store
// (`<stateDir>/memory.lock`, lock.mjs). Callers read, validate, and write
// inside the lock, so a decision is never made on a stale read.
//
// memory.lock is the single lock for every ledger and inbox write. The run
// locks (`auto-review.lock`, `upkeep.lock`, see lock.mjs `acquireRunLock`) only
// serialise whole background runs and never protect data: a run that holds one
// still writes through this lock, re-reading state inside it, so a human's
// `review accept` can interleave with a run at any point.
//
// Taking the lock (not re-entering it) first recovers what an earlier writer
// left behind, in this order:
//   1. an interrupted journaled operation (journal.mjs): rolled forward or back
//   2. a truncated last line in any canonical JSONL file: the partial bytes are
//      copied to `<stateDir>/quarantine/` with a report, then cut off; a
//      complete last line that only lacks its newline gets one
//   3. spooled inbox candidates (`<stateDir>/spool/*.jsonl`): appended to the
//      inbox after validation; ids already present are skipped (a drain that
//      crashed before removing its file is replayed safely), and invalid
//      records are quarantined, never dropped
// Each recovery is appended to `<stateDir>/recovery.jsonl`.
//
// Hooks must never block the harness: with `onBusy: 'spool'` a capture that
// cannot take the lock within a short budget writes its candidates to a new
// spool file (one file per writer, created by rename) and returns.
//
// Caches (hook state, embeddings, the `auto` provider record) use separate
// lightweight locks (withCacheLock) and are never needed for correctness.
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, rename, rm, stat, truncate } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { resolveStoreLayout } from './layout.mjs';
import { withFileLock } from './lock.mjs';
import { appendDurably, writeFileDurably } from './atomic-file.mjs';
import { journalPath, recoverJournal } from './journal.mjs';
import { appendText, parseJsonl } from './jsonl.mjs';
import { scrubHeuristicSecrets } from './redaction.mjs';
import { validateMemoryRecord, validateMemoryRecords } from './validate.mjs';

export const MEMORY_LOCK_FILENAME = 'memory.lock';
export const SPOOL_DIRNAME = 'spool';
export const QUARANTINE_DIRNAME = 'quarantine';
export const RECOVERY_LOG_FILENAME = 'recovery.jsonl';
export const SHARED_STATE_DIRNAME = '.mnema-state';

export const WRITE_LIMITS = Object.freeze({
  // CLI, MCP, and background runs wait this long for the memory lock.
  lockWaitMs: 30_000,
  // A hook waits at most this long before spooling.
  hookLockWaitMs: 250,
  // Cache locks: a busy cache is skipped, never waited on for long.
  cacheLockWaitMs: 2_000,
  tailScanBytes: 64 * 1024,
});

// ---------------------------------------------------------------------------
// Targets

// The write target of a project: its canonical files and its state directory
// (lock, journal, spool, quarantine, recovery log) under `.mnema/cache`.
export function projectWriteTarget(root) {
  const layout = resolveStoreLayout(root);
  const at = (key) => join(root, ...layout[key]);
  return {
    kind: 'project',
    root,
    events: at('events'),
    inbox: at('inbox'),
    freshness: at('freshness'),
    stateDir: at('cache'),
    ledgerRequired: true,
  };
}

// The write target of a review queue ({ events, inbox, stateDir? }). A queue
// without a state directory (the shared store) keeps it next to its files.
export function writeTargetFor(queue) {
  if (queue.stateDir) return queue;
  return { ...queue, kind: queue.kind ?? 'store', stateDir: join(dirname(queue.events), SHARED_STATE_DIRNAME) };
}

function canonicalFiles(target) {
  return [target.events, target.inbox, target.freshness].filter(Boolean);
}

// ---------------------------------------------------------------------------
// Recovery log and quarantine

export async function logRecovery(stateDir, entry) {
  await mkdir(stateDir, { recursive: true });
  await appendDurably(join(stateDir, RECOVERY_LOG_FILENAME), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { fsync: false });
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

// Copies `data` to `<stateDir>/quarantine/<stamp>-<source>-<rand>.data` with a
// JSON report beside it. Returns the report path. Quarantined data is never
// deleted by mnema; a human inspects and removes it.
export async function quarantineData(stateDir, source, data, report) {
  const dir = join(stateDir, QUARANTINE_DIRNAME);
  await mkdir(dir, { recursive: true });
  const base = `${stamp()}-${basename(source)}-${randomBytes(3).toString('hex')}`;
  await writeFileDurably(join(dir, `${base}.data`), data);
  const reportPath = join(dir, `${base}.json`);
  await writeFileDurably(reportPath, `${JSON.stringify({
    schema: 'mnema.quarantine.v1',
    source,
    detected_at: new Date().toISOString(),
    bytes: Buffer.byteLength(data),
    data_file: `${base}.data`,
    ...report,
  }, null, 2)}\n`);
  return reportPath;
}

// Quarantine contents: report files, newest first.
export async function listQuarantine(stateDir) {
  let names;
  try {
    names = await readdir(join(stateDir, QUARANTINE_DIRNAME));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const reports = [];
  for (const name of names.filter((item) => item.endsWith('.json')).sort().reverse()) {
    try {
      const report = JSON.parse(await readFile(join(stateDir, QUARANTINE_DIRNAME, name), 'utf8'));
      reports.push({ file: name, source: report.source ?? null, reason: report.reason ?? null, detected_at: report.detected_at ?? null });
    } catch (error) {
      reports.push({ file: name, source: null, reason: `unreadable report (${error.message})`, detected_at: null });
    }
  }
  return reports;
}

// ---------------------------------------------------------------------------
// Truncated last line

async function readTail(handle, size, limit) {
  const start = Math.max(0, size - limit);
  const buffer = Buffer.alloc(size - start);
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, start + offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return { start, buffer: buffer.subarray(0, offset) };
}

// Repairs a JSONL file whose last line has no newline. A complete JSON line
// gets its newline; a partial one (a crashed append) is quarantined and cut
// off. Returns what was done, or null when the file was fine.
export async function repairTruncatedTail(path, stateDir) {
  let handle;
  try {
    handle = await open(path, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  let tail;
  let size;
  try {
    size = (await handle.stat()).size;
    if (size === 0) return null;
    // The common case costs one byte: the file ends with a newline.
    const last = await readTail(handle, size, 1);
    if (last.buffer[0] === 0x0a) return null;
    // Scan back until a newline is found (a very long last line needs more
    // than one window).
    let limit = WRITE_LIMITS.tailScanBytes;
    for (;;) {
      tail = await readTail(handle, size, limit);
      if (tail.buffer[tail.buffer.length - 1] === 0x0a) return null;
      if (tail.buffer.lastIndexOf(0x0a) >= 0 || tail.start === 0) break;
      limit *= 4;
    }
  } finally {
    await handle.close();
  }
  const newline = tail.buffer.lastIndexOf(0x0a);
  const cut = newline >= 0 ? tail.start + newline + 1 : 0;
  const partial = tail.buffer.subarray(newline + 1);
  const text = partial.toString('utf8');
  let complete = text.trim() === '';
  if (!complete) {
    try {
      const value = JSON.parse(text);
      complete = value !== null && typeof value === 'object' && !Array.isArray(value);
    } catch {
      // Not JSON: a partial append, quarantined below.
      complete = false;
    }
  }
  if (complete) {
    await appendDurably(path, '\n');
    return { kind: 'tail', file: path, action: 'newline-added' };
  }
  const report = await quarantineData(stateDir, path, partial, {
    reason: 'truncated last line (an interrupted append)',
    offset: cut,
    file_size: size,
  });
  await truncate(path, cut);
  return { kind: 'tail', file: path, action: 'quarantined', bytes: partial.length, quarantine: report };
}

// ---------------------------------------------------------------------------
// Spool

function spoolDir(target) {
  return join(target.stateDir, SPOOL_DIRNAME);
}

// Writes `records` to a new spool file, created by rename so a drain never
// reads a partial file. Returns the file path.
export async function spoolInboxRecords(target, records) {
  const dir = spoolDir(target);
  await mkdir(dir, { recursive: true });
  const name = `${Date.now()}-${process.pid}-${randomBytes(4).toString('hex')}.jsonl`;
  const temp = join(dir, `.tmp-${name}`);
  try {
    await writeFileDurably(temp, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
    await rename(temp, join(dir, name));
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
  return join(dir, name);
}

export async function listSpoolFiles(target) {
  try {
    return (await readdir(spoolDir(target))).filter((name) => name.endsWith('.jsonl') && !name.startsWith('.')).sort();
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function readTextOrEmpty(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

const RELAXED = Object.freeze({ requireSupersessionBacklinks: false, requireSupersededStatus: false });

// Splits spooled records into those that can join the corpus and those that
// cannot (with their diagnostics).
function admitSpooled(corpus, records, archivedIds = null) {
  const opts = archivedIds ? { ...RELAXED, archivedIds } : RELAXED;
  if (validateMemoryRecords([...corpus, ...records], opts).length === 0) return { admitted: records, refused: [] };
  const admitted = [];
  const refused = [];
  for (const record of records) {
    const issues = validateMemoryRecord(record, { path: String(record?.id) });
    const merged = issues.length > 0 ? issues : validateMemoryRecords([...corpus, ...admitted, record], opts);
    if (merged.length === 0) admitted.push(record);
    else refused.push({ record, codes: [...new Set(merged.map((item) => item.code))] });
  }
  return { admitted, refused };
}

// Ids in the cold archive beside the ledger (store.mjs ARCHIVE_FILENAME;
// named here to avoid an import cycle). A torn line carries no usable id and
// is skipped; the archive's own readers report it.
async function archivedIdsNextTo(eventsPath) {
  const ids = new Set();
  const text = await readTextOrEmpty(join(dirname(eventsPath), 'events.archive.jsonl'));
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const id = JSON.parse(line)?.id;
      if (typeof id === 'string') ids.add(id);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return ids;
}

// Appends spooled candidates to the inbox. The caller holds the lock.
export async function drainSpool(target) {
  const files = await listSpoolFiles(target);
  if (files.length === 0) return [];
  const ledgerText = await readTextOrEmpty(target.events);
  let inboxText = await readTextOrEmpty(target.inbox);
  const ledger = parseJsonl(ledgerText);
  const inbox = parseJsonl(inboxText);
  if (ledger.diagnostics.length > 0 || inbox.diagnostics.length > 0) {
    return [{ kind: 'spool', action: 'deferred', files: files.length, reason: 'the ledger or inbox does not parse; spooled candidates wait' }];
  }
  const corpus = [...ledger.records, ...inbox.records];
  const known = new Set(corpus.map((record) => record?.id));
  // Archived ids count as known so a spooled duplicate cannot bring an
  // archived record back into the inbox (retention.mjs moves them there).
  const archivedIds = await archivedIdsNextTo(target.events);
  for (const id of archivedIds) known.add(id);
  const results = [];
  for (const name of files) {
    const path = join(spoolDir(target), name);
    const text = await readTextOrEmpty(path);
    const parsed = parseJsonl(text, { source: name });
    const fresh = [];
    let skipped = 0;
    for (const record of parsed.records) {
      if (known.has(record?.id)) skipped += 1;
      else fresh.push(scrubHeuristicSecrets(record).value);
    }
    const { admitted, refused } = admitSpooled(corpus, fresh, archivedIds);
    if (admitted.length > 0) {
      const addition = appendText(inboxText, admitted);
      await appendDurably(target.inbox, addition);
      inboxText += addition;
      for (const record of admitted) {
        corpus.push(record);
        known.add(record.id);
      }
    }
    let quarantine = null;
    if (refused.length > 0 || parsed.diagnostics.length > 0) {
      const lines = text.split('\n').filter((line) => line.trim() !== '');
      const refusedIds = new Set(refused.map((item) => item.record?.id));
      const keep = lines.filter((line) => {
        try {
          return refusedIds.has(JSON.parse(line)?.id);
        } catch {
          // Malformed spool line: kept for the quarantine copy.
          return true;
        }
      });
      quarantine = await quarantineData(target.stateDir, name, `${keep.join('\n')}\n`, {
        reason: 'spooled candidates that could not join the inbox',
        refused: refused.map((item) => ({ id: item.record?.id ?? null, codes: item.codes })),
        malformed_lines: parsed.diagnostics.length,
      });
    }
    await rm(path, { force: true });
    results.push({ kind: 'spool', action: 'drained', file: name, appended: admitted.length, skipped, refused: refused.length, quarantine });
  }
  return results;
}

// ---------------------------------------------------------------------------
// Locking

const JOURNAL_SOURCE = 'journal.json';

async function recoverOnAcquire(target, collect) {
  const quarantine = (data, report) => quarantineData(target.stateDir, JOURNAL_SOURCE, data, report);
  const found = [];
  const journal = await recoverJournal(target.stateDir, { quarantine });
  if (journal) found.push({ kind: 'journal', ...journal });
  for (const file of canonicalFiles(target)) {
    const tail = await repairTruncatedTail(file, target.stateDir);
    if (tail) found.push(tail);
  }
  try {
    found.push(...await drainSpool(target));
  } catch (error) {
    // A spool that cannot be drained stays for the next holder; the write
    // that took the lock still goes ahead.
    found.push({ kind: 'spool', action: 'failed', reason: error.message });
  }
  for (const entry of found) await logRecovery(target.stateDir, entry);
  if (collect) collect.push(...found);
}

async function assertNoPendingJournal(stateDir) {
  try {
    await lstat(journalPath(stateDir));
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  throw new Error('project memory has a pending journal');
}

// Runs `fn` holding the target's memory lock, after recovery. Options:
// waitMs, purpose, collect (an array that receives the recovery entries),
// recover (false refuses pending journals instead of replaying project data),
// onBusy ('throw', the default, or a function called instead of `fn` when the
// lock cannot be taken within waitMs; its result is returned).
export async function withWriteLock(target, fn, { waitMs = WRITE_LIMITS.lockWaitMs, purpose = 'memory write', collect = null, onBusy = 'throw', recover = true } = {}) {
  const resolved = writeTargetFor(target);
  try {
    return await withFileLock(join(resolved.stateDir, MEMORY_LOCK_FILENAME), fn, {
      waitMs,
      purpose,
      onAcquire: recover ? () => recoverOnAcquire(resolved, collect) : () => assertNoPendingJournal(resolved.stateDir),
    });
  } catch (error) {
    if (error.code === 'ELOCKTIMEOUT' && typeof onBusy === 'function') return onBusy(error);
    throw error;
  }
}

export function withMemoryLock(root, fn, options) {
  return withWriteLock(projectWriteTarget(root), fn, options);
}

export function withQueueLock(queue, fn, options) {
  return withWriteLock(writeTargetFor(queue), fn, options);
}

// A lightweight lock for one cache (`<cache>/<name>.lock`). With `onBusy` a
// function, a busy cache calls it instead of `fn`.
export async function withCacheLock(root, name, fn, { waitMs = WRITE_LIMITS.cacheLockWaitMs, onBusy = 'throw' } = {}) {
  const layout = resolveStoreLayout(root);
  const path = join(root, ...layout.cache, `${name}.lock`);
  try {
    return await withFileLock(path, fn, { waitMs, purpose: `${name} cache` });
  } catch (error) {
    if (error.code === 'ELOCKTIMEOUT' && typeof onBusy === 'function') return onBusy(error);
    throw error;
  }
}

// Called at CLI and MCP startup: when an interrupted operation or spooled
// candidates are waiting, takes the lock briefly so they are recovered before
// anything reads memory. A busy lock is fine (its holder recovers them).
// Returns the recovery entries (empty when there was nothing to do).
export async function recoverPendingWrites(root, { waitMs = 2_000 } = {}) {
  const target = projectWriteTarget(root);
  let pending = false;
  try {
    await stat(journalPath(target.stateDir));
    pending = true;
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
  if (!pending) pending = (await listSpoolFiles(target)).length > 0;
  if (!pending) return [];
  const layout = resolveStoreLayout(root);
  try {
    await stat(join(root, ...layout.dir));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const collect = [];
  await withWriteLock(target, async () => {}, { waitMs, purpose: 'startup recovery', collect, onBusy: () => undefined });
  return collect;
}
