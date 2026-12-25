// Cross-app thread store: one per-project journal of work in progress that
// every app and every swarm worker appends to, so the next session in any app
// can resume. A local cache under `<cache>/threads/`: losing it costs history,
// never memory records.
//
//   index.json               { schema, threads: { <id>: summary } }; written
//                            atomically, only while holding threads.lock
//   <id>.jsonl               append-only events (the main file)
//   <id>/workers/<w>.jsonl   one lock-free shard per swarm worker (appendFile
//                            'a', one line under 4096 bytes)
//   <id>/workers/.offsets.json  bytes of each shard already folded into main
//   <id>/spool/*.json        events written when the lock stayed busy
//
// Invariants:
// - Lock order: upkeep.lock -> threads.lock (upkeep holds its own run lock
//   while it sweeps), never the reverse; threads.lock is the only lock this
//   module takes and nothing is acquired while holding it. Only the lock holder writes the index, the main
//   file, or the offsets file.
// - Shards are append-only and never truncated, so a worker line appended while
//   a sweep runs is never lost: the sweep folds only whole lines up to the
//   offset it read, and the next sweep continues from the stored offset.
// - Folding is idempotent: events are deduped by id against the main file, so
//   a crash between "append to main" and "advance offset" only re-reads lines.
// - Fail-open: an event that cannot take the lock within the caller's wait is
//   spooled (and swept later), never dropped or thrown.
// - Ids are validated by strict patterns before any path is built.
import { randomBytes } from 'node:crypto';
import { appendFile, lstat, mkdir, open, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { memoryPaths } from './store.mjs';
import { atomicWriteFile } from './atomic-file.mjs';
import { LockTimeoutError, withFileLock } from './lock.mjs';
import { redactSecrets } from './redaction.mjs';

export const THREAD_SCHEMA = 'mnema.threads.v1';
export const THREAD_RETENTION_DAYS = 30;
export const WORKER_LINE_MAX_BYTES = 4000;
const THREAD_TEXT_MAX_CHARS = 2000;
const SPOOL_WAIT_MS = 150;
const DEFAULT_WAIT_MS = 5_000;
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const EVENT_KINDS = new Set(['checkpoint', 'note', 'fork', 'close']);

const THREAD_ID_PATTERN = /^thr_[0-9A-HJKMNP-TV-Z]{18}$/;
const EVENT_ID_PATTERN = /^evt_[0-9A-HJKMNP-TV-Z]{18}$/;
const WORKER_ID_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
// Names that are unsafe as object keys or as Windows file names.
const RESERVED_WORKER_IDS = /^(__proto__|constructor|prototype|con|prn|aux|nul|com\d|lpt\d)$/i;
const DEFAULT_EVENT_LIMIT = 200;

export function isThreadId(value) {
  return typeof value === 'string' && THREAD_ID_PATTERN.test(value);
}

export function isEventId(value) {
  return typeof value === 'string' && EVENT_ID_PATTERN.test(value);
}

function assertThreadId(id) {
  if (!isThreadId(id)) throw new Error(`invalid thread id: expected thr_ followed by 18 Crockford base32 characters`);
  return id;
}

function assertWorkerId(worker) {
  if (!WORKER_ID_PATTERN.test(worker ?? '') || RESERVED_WORKER_IDS.test(worker)) throw new Error('invalid worker id: use 1 to 64 letters, digits, ".", "_" or "-"');
  return worker;
}

// `<prefix>_` + 10 time characters (milliseconds, so ids sort by time) + 8
// random characters.
export function newId(prefix, now = new Date()) {
  let time = Math.max(0, Math.floor(now.getTime()));
  let timePart = '';
  for (let index = 0; index < 10; index += 1) {
    timePart = CROCKFORD[time % 32] + timePart;
    time = Math.floor(time / 32);
  }
  const random = randomBytes(8);
  let randomPart = '';
  for (const byte of random) randomPart += CROCKFORD[byte % 32];
  return `${prefix}_${timePart}${randomPart}`;
}

function paths(root) {
  const dir = join(memoryPaths(root).cache, 'threads');
  return { dir, index: join(dir, 'index.json'), lock: join(dir, 'threads.lock') };
}

function threadPaths(root, id) {
  assertThreadId(id);
  const { dir } = paths(root);
  return {
    main: join(dir, `${id}.jsonl`),
    workers: join(dir, id, 'workers'),
    offsets: join(dir, id, 'workers', '.offsets.json'),
    spool: join(dir, id, 'spool'),
  };
}

async function plainNode(path, directory) {
  try {
    const info = await lstat(path);
    return directory ? info.isDirectory() : info.isFile() && info.nlink === 1;
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  }
}

// True when every thread path a write or read would touch is a plain local
// node: no symlink and no hard link (a missing path is fine). The store lives
// in the repository's cache, so a cloned repository could plant links that
// make an append write elsewhere; hooks check this before touching a thread.
// With `id`, the thread's own files, shard and spool entries are checked too.
export async function threadFilesAreLocal(root, id = null) {
  const top = paths(root);
  if (!await plainNode(top.dir, true)) return false;
  if (!(await Promise.all([plainNode(top.index, false), plainNode(top.lock, false)])).every(Boolean)) return false;
  if (id === null) return true;
  const files = threadPaths(root, id);
  const dirs = [join(top.dir, id), files.workers, files.spool];
  if (!(await Promise.all(dirs.map((dir) => plainNode(dir, true)))).every(Boolean)) return false;
  const entries = [files.main, files.offsets];
  for (const dir of [files.workers, files.spool]) {
    for (const name of await listFiles(dir, '')) entries.push(join(dir, name));
  }
  return (await Promise.all(entries.map((path) => plainNode(path, false)))).every(Boolean);
}

function inLock(root, fn, waitMs = DEFAULT_WAIT_MS) {
  return withFileLock(paths(root).lock, fn, { waitMs, purpose: 'threads' });
}

async function readIndex(root) {
  try {
    const parsed = JSON.parse(await readFile(paths(root).index, 'utf8'));
    if (parsed && typeof parsed.threads === 'object' && parsed.threads !== null) return { schema: THREAD_SCHEMA, threads: parsed.threads };
  } catch (error) {
    // A missing or corrupt index starts empty; the journals stay on disk.
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  return { schema: THREAD_SCHEMA, threads: {} };
}

// Caller holds the lock.
async function writeIndex(root, index) {
  await atomicWriteFile(paths(root).index, `${JSON.stringify(index, null, 2)}\n`, { fsync: false });
}

function shorten(value, max) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// Event text as it is stored: secrets masked, ids kept. The length is measured
// on this text, so masking is never reported as a cut.
function storedText(value) {
  return shorten(redactSecrets(typeof value === 'string' ? value : '', { segmented: true, keepIds: true }), Infinity);
}

function stringList(value, count, max) {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item) => typeof item === 'string' && item !== '').slice(0, count).map((item) => shorten(item, max));
  return items.length > 0 ? items : undefined;
}

// Builds a normalised event; `worker` events are shrunk until the JSON line is
// under WORKER_LINE_MAX_BYTES so one append stays a single atomic write.
function buildEvent(threadId, input, { worker, now }) {
  const kind = input.kind ?? 'note';
  if (!EVENT_KINDS.has(kind)) throw new Error(`invalid event kind: ${String(kind)}`);
  if (input.parent !== undefined && !isEventId(input.parent) && !isThreadId(input.parent) && !/^thr_[0-9A-HJKMNP-TV-Z]{18}#evt_[0-9A-HJKMNP-TV-Z]{18}$/.test(String(input.parent))) {
    throw new Error('invalid parent reference');
  }
  const event = {
    id: newId('evt', now),
    ts: now.toISOString(),
    thread: threadId,
    kind,
    app: shorten(input.app, 40) || 'unknown',
    session: shorten(input.session, 128) || null,
    ...(worker ? { worker } : {}),
    ...(input.text ? { text: shorten(storedText(input.text), THREAD_TEXT_MAX_CHARS) } : {}),
    ...(stringList(input.files, 40, 300) ? { files: stringList(input.files, 40, 300) } : {}),
    ...(stringList(input.commands, 20, 300) ? { commands: stringList(input.commands, 20, 300) } : {}),
    ...(input.parent ? { parent: String(input.parent) } : {}),
  };
  if (!worker) return event;
  while (Buffer.byteLength(JSON.stringify(event)) > WORKER_LINE_MAX_BYTES) {
    if (event.commands) delete event.commands;
    else if (event.files) delete event.files;
    else if (event.text && event.text.length > 40) event.text = shorten(event.text, Math.floor(event.text.length / 2));
    else {
      event.text = undefined;
      event.session = null;
      if (Buffer.byteLength(JSON.stringify(event)) > WORKER_LINE_MAX_BYTES) throw new Error('event too large for a worker shard');
    }
  }
  return event;
}

function parseEventLines(text, threadId) {
  const events = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const event = JSON.parse(line);
      if (event && isEventId(event.id) && event.thread === threadId && typeof event.ts === 'string') events.push(event);
    } catch {
      // A damaged line is skipped; it must not block the journal.
    }
  }
  return events;
}

function byTime(left, right) {
  return left.ts.localeCompare(right.ts) || left.id.localeCompare(right.id);
}

async function readText(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function listFiles(dir, suffix) {
  try {
    return (await readdir(dir)).filter((name) => name.endsWith(suffix));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function readOffsets(file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    // A null-prototype object: worker ids are keys and must never reach Object.prototype.
    const offsets = Object.create(null);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) Object.assign(offsets, parsed);
    return offsets;
  } catch (error) {
    // Lost offsets only mean a shard is re-read; dedupe by id makes that safe.
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return Object.create(null);
    throw error;
  }
}

// Whole lines of each shard past its stored offset. Returns the events and the
// offsets to store once they are folded. Never reads past the last newline, so
// a half-written line waits for the next sweep.
async function readShards(files) {
  const events = [];
  const offsets = await readOffsets(files.offsets);
  for (const name of await listFiles(files.workers, '.jsonl')) {
    const worker = name.slice(0, -'.jsonl'.length);
    const path = join(files.workers, name);
    const size = (await stat(path)).size;
    const stored = offsets[worker];
    const start = Number.isInteger(stored) && stored >= 0 && stored <= size ? stored : 0;
    if (size <= start) continue;
    // Read only the bytes past the offset.
    const buffer = Buffer.alloc(size - start);
    const handle = await open(path, 'r');
    let read = 0;
    try {
      read = (await handle.read(buffer, 0, buffer.length, start)).bytesRead;
    } finally {
      await handle.close();
    }
    const end = buffer.subarray(0, read).lastIndexOf(0x0a) + 1;
    if (end === 0) continue;
    events.push(...parseEventLines(buffer.subarray(0, end).toString('utf8'), files.threadId));
    offsets[worker] = start + end;
  }
  return { events, offsets };
}

async function readSpool(files) {
  const events = [];
  const names = await listFiles(files.spool, '.json');
  for (const name of names) {
    try {
      const event = JSON.parse(await readFile(join(files.spool, name), 'utf8'));
      if (event && isEventId(event.id) && event.thread === files.threadId && typeof event.ts === 'string') events.push(event);
    } catch {
      // A damaged spool file is dropped at the next sweep.
    }
  }
  return { events, names };
}

function filesFor(root, id) {
  return { ...threadPaths(root, id), threadId: id };
}

function summarize(thread, events) {
  const last = events.at(-1);
  return last ? { ...thread, updated_at: last.ts > thread.updated_at ? last.ts : thread.updated_at, last_app: last.app ?? thread.last_app, last_session: last.session ?? thread.last_session } : thread;
}

export async function createThread(root, { title, branch = null, app = 'unknown', session = null, now = new Date() } = {}) {
  const cleanTitle = shorten(storedText(title), 200);
  if (!cleanTitle) throw new Error('a thread needs a --title');
  const id = newId('thr', now);
  const files = filesFor(root, id);
  await mkdir(paths(root).dir, { recursive: true });
  return inLock(root, async () => {
    const thread = {
      id,
      title: cleanTitle,
      branch: branch ? shorten(branch, 200) : null,
      status: 'open',
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
      last_app: shorten(app, 40) || 'unknown',
      last_session: session ? shorten(session, 128) : null,
      events: 0,
    };
    await writeFile(files.main, '', { flag: 'a' });
    const index = await readIndex(root);
    index.threads[id] = thread;
    await writeIndex(root, index);
    return { ok: true, thread };
  });
}

export async function listThreads(root, { status, limit } = {}) {
  const threads = Object.values((await readIndex(root)).threads)
    .filter((thread) => isThreadId(thread?.id) && (!status || thread.status === status))
    .sort((left, right) => right.id.localeCompare(left.id));
  return limit ? threads.slice(0, limit) : threads;
}

async function indexedThread(root, id) {
  assertThreadId(id);
  const thread = (await readIndex(root)).threads[id];
  if (!thread) throw new Error(`thread not found: ${id}`);
  return thread;
}

// Read-only view: the main file plus shard lines and spool files not yet
// folded in, deduped by id and ordered by time. Newest `limit` events (default 200).
export async function readThread(root, id, { limit = DEFAULT_EVENT_LIMIT } = {}) {
  if (!Number.isInteger(limit) || limit < 1) throw new Error('limit must be a positive integer');
  const thread = await indexedThread(root, id);
  const files = filesFor(root, id);
  const main = parseEventLines(await readText(files.main), id);
  const shards = await readShards(files);
  const spool = await readSpool(files);
  const seen = new Set();
  const events = [...main, ...shards.events, ...spool.events].filter((event) => !seen.has(event.id) && seen.add(event.id)).sort(byTime);
  return { thread, events: events.slice(-limit) };
}

// The thread and event an event id names, or null. The id does not say which
// thread holds it, so every thread is read, newest first; one whose files are
// links is skipped.
export async function findThreadEvent(root, eventId) {
  if (!isEventId(eventId)) return null;
  for (const { id } of await listThreads(root)) {
    if (!await threadFilesAreLocal(root, id)) continue;
    const { thread, events } = await readThread(root, id, { limit: Number.MAX_SAFE_INTEGER });
    const event = events.find((item) => item.id === eventId);
    if (event) return { thread, event };
  }
  return null;
}

// Appends one event. Without `worker` it goes to the main file under the lock
// (spooled when the lock stays busy for `waitMs`); with `worker` it goes to
// that worker's shard with no lock at all.
export async function appendThreadEvent(root, id, input = {}, { worker, waitMs = SPOOL_WAIT_MS, now = new Date() } = {}) {
  assertThreadId(id);
  if (worker !== undefined) assertWorkerId(worker);
  const files = filesFor(root, id);
  if (!(await exists(files.main))) throw new Error(`thread not found: ${id}`);
  const event = buildEvent(id, input, { worker, now });
  const length = storedText(input.text).length;
  const cut = length > (event.text?.length ?? 0) ? { cut: { kept: event.text?.length ?? 0, length } } : {};

  if (worker) {
    await mkdir(files.workers, { recursive: true });
    await appendFile(join(files.workers, `${worker}.jsonl`), `${JSON.stringify(event)}\n`, { flag: 'a' });
    return { ok: true, id: event.id, via: 'worker', ...cut };
  }
  try {
    await inLock(root, () => appendMain(root, id, [event]), waitMs);
    return { ok: true, id: event.id, via: 'main', ...cut };
  } catch (error) {
    if (!(error instanceof LockTimeoutError)) throw error;
    await mkdir(files.spool, { recursive: true });
    const name = `${now.getTime()}-${process.pid}-${randomBytes(4).toString('hex')}.json`;
    await atomicWriteFile(join(files.spool, name), `${JSON.stringify(event)}\n`, { fsync: false });
    return { ok: true, id: event.id, via: 'spool', ...cut };
  }
}

async function endsWithoutNewline(path) {
  const size = (await stat(path)).size;
  if (size === 0) return false;
  const handle = await open(path, 'r');
  try {
    const { buffer } = await handle.read(Buffer.alloc(1), 0, 1, size - 1);
    return buffer[0] !== 0x0a;
  } finally {
    await handle.close();
  }
}

// Caller holds the lock. Appends events (already deduped by the caller) and
// refreshes the thread's index entry.
async function appendMain(root, id, events, { status } = {}) {
  const files = filesFor(root, id);
  if (events.length > 0) {
    // A crash or full disk can leave a last line without its newline; start on
    // a fresh line so the new event is not glued onto the damaged one.
    const prefix = (await endsWithoutNewline(files.main)) ? '\n' : '';
    await appendFile(files.main, prefix + events.map((event) => `${JSON.stringify(event)}\n`).join(''), { flag: 'a' });
  }
  const index = await readIndex(root);
  const thread = index.threads[id];
  if (!thread) return;
  index.threads[id] = { ...summarize(thread, [...events].sort(byTime)), events: thread.events + events.length, ...(status ? { status } : {}) };
  await writeIndex(root, index);
}

export async function closeThread(root, id, { app = 'unknown', session = null, now = new Date() } = {}) {
  assertThreadId(id);
  await indexedThread(root, id);
  const event = buildEvent(id, { kind: 'close', app, session }, { now });
  await inLock(root, () => appendMain(root, id, [event], { status: 'closed' }));
  return { ok: true, id };
}

export async function forkThread(root, id, { title, fromEvent, app, session, now = new Date() } = {}) {
  const source = await indexedThread(root, id);
  if (fromEvent !== undefined && !isEventId(fromEvent)) throw new Error('invalid event id for --from-event');
  const created = await createThread(root, { title, branch: source.branch, app, session, now });
  const parent = fromEvent ? `${id}#${fromEvent}` : id;
  await appendThreadEvent(root, created.thread.id, { kind: 'fork', parent, text: `forked from ${source.title}`, app, session }, { waitMs: DEFAULT_WAIT_MS, now });
  return { ok: true, thread: (await indexedThread(root, created.thread.id)) };
}

export async function threadForBranch(root, branch) {
  return (await listThreads(root, { status: 'open' })).find((thread) => thread.branch === branch) ?? null;
}

// Folds shard lines and spool files into the main file. Idempotent: running it
// twice folds each event once.
export async function sweepThread(root, id, { waitMs = DEFAULT_WAIT_MS } = {}) {
  const files = filesFor(root, id);
  if (!(await exists(files.main))) return { ok: true, folded: 0 };
  return inLock(root, async () => {
    const known = new Set(parseEventLines(await readText(files.main), id).map((event) => event.id));
    const shards = await readShards(files);
    const spool = await readSpool(files);
    const fresh = [];
    for (const event of [...shards.events, ...spool.events]) {
      if (known.has(event.id)) continue;
      known.add(event.id);
      fresh.push(event);
    }
    fresh.sort(byTime);
    // Order matters for crash safety: main first, then offsets, then spool
    // removal. A crash in between only repeats work that dedupe absorbs.
    await appendMain(root, id, fresh);
    if (await exists(files.workers)) {
      await atomicWriteFile(files.offsets, `${JSON.stringify(shards.offsets)}\n`, { fsync: false });
    }
    for (const name of spool.names) await rm(join(files.spool, name), { force: true });
    return { ok: true, folded: fresh.length };
  }, waitMs);
}

// Newest mtime of anything that can still be folded into the thread.
async function newestArrival(files) {
  let newest = 0;
  for (const [dir, suffix] of [[files.workers, '.jsonl'], [files.spool, '.json']]) {
    for (const name of await listFiles(dir, suffix)) newest = Math.max(newest, (await stat(join(dir, name))).mtimeMs);
  }
  return newest;
}

// Upkeep entry point: sweeps every thread, then removes threads (journal and
// directory) idle for longer than the retention, and orphan directories with
// no journal. Policy: an idle open thread is deleted after the retention too,
// and a closed one ages the same way, from its last event. A thread something
// arrived in after its sweep started (newer shard or spool file) is kept.
export async function sweepThreads(root, { now = new Date(), maxAgeDays = THREAD_RETENTION_DAYS, waitMs = DEFAULT_WAIT_MS } = {}) {
  const result = { swept: 0, folded: 0, removed: 0 };
  const cutoff = now.getTime() - maxAgeDays * 86_400_000;
  const sweptAt = new Map();
  for (const { id } of await listThreads(root)) {
    sweptAt.set(id, Date.now());
    result.folded += (await sweepThread(root, id, { waitMs })).folded;
    result.swept += 1;
  }
  await inLock(root, async () => {
    const index = await readIndex(root);
    for (const thread of Object.values(index.threads)) {
      if (!isThreadId(thread?.id) || !(Date.parse(thread.updated_at) < cutoff)) continue;
      const files = filesFor(root, thread.id);
      if ((await newestArrival(files)) > (sweptAt.get(thread.id) ?? Date.now())) continue;
      await rm(files.main, { force: true });
      await rm(join(paths(root).dir, thread.id), { recursive: true, force: true });
      delete index.threads[thread.id];
      result.removed += 1;
    }
    for (const name of await readdir(paths(root).dir)) {
      if (!isThreadId(name) || index.threads[name]) continue;
      const dir = join(paths(root).dir, name);
      if (await exists(filesFor(root, name).main)) continue;
      if ((await stat(dir)).mtimeMs < cutoff) await rm(dir, { recursive: true, force: true });
    }
    if (result.removed > 0) await writeIndex(root, index);
  }, waitMs);
  return result;
}
