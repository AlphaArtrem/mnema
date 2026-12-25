// Hook capture state: `.mnema/cache/hook-state.json`, one entry per
// harness session with the transcript size, modification time, and path seen
// at the last capture. The stop hooks use it to skip unchanged transcripts, and
// evidence verification uses it to find the transcript a `transcript:<id>`
// evidence ref came from. It is a local cache: losing it costs one extra
// (idempotent) capture and makes command evidence unverifiable, nothing more.
// The prompt and tool hooks also keep a `docs` object per session (whether
// the user asked for the docs, docs the session is updating, docs already
// warned about; docs-access.mjs), and the Stop hook records when it asked for
// doc updates (`doc_update_at`, doc-update.mjs). Losing those costs at most
// one repeated note or request.
//
// Material-work tracking (session-capture.mjs): the post-tool-use hook sets
// `material_work_unrecorded` (boolean) and `material_reasons` (at most 8 strings)
// when a session edits files or commits, and clears the flag (setting
// `recorded_at`) when the agent records to memory. Stop/pre-compact then
// auto-capture verified results (`capture_sig` dedupes repeats) and send at most
// one reminder (`capture_nudged`). Read-only turns never write these fields.
// `agent_files` holds files subagents edited until the next checkpoint lists them.
// Losing them only skips one capture or reminder.
//
// The pre-tool-use guard keeps `guard_seen` per session: the record ids (or
// policy rule keys) whose warning it already showed, at most 500, so a warning
// is shown once per session (hook-guard.mjs). Losing it repeats a warning.
//
// Each session entry may also track `card_hash` (string, SHA-256 of the
// source-independent SessionStart card inputs so `resume` can emit a one-line
// delta when memory is unchanged) and `notice_shown` (boolean, whether an
// advisory PreToolUse response in that session has already carried
// `MEMORY_DATA_NOTICE`). Losing either only costs one repeated card or notice.
//
// The state also keeps one project-wide map, `in_session_offers`: which
// session the in-session review (in-session-review.mjs) offered each candidate
// to, and whether that session left it for a human. It is not per session
// because a candidate one agent declined must not be offered to another.
// Losing it only lets a candidate be offered again.
//
// A second project-wide map, `command_failures`, remembers which normalized
// commands failed in which recent sessions (session-failures.mjs), so a
// failure becomes a candidate only when it recurs. At most 200 commands, five
// sessions each. Losing it only delays a candidate until the failure recurs.
//
// The Stop hook keeps a byte `offset` per session (where its last parse of
// the transcript ended) and `failure_carry` (per failing command so far), so
// each Stop parses only the lines added since (hooks.mjs).
//
// The file is written as compact JSON. Query vectors for the semantic guard
// live in their own cache file (`query-vectors.json`, at most 256, least
// recently stored dropped first), so the hook state every tool call reads
// stays small. An older hook-state that still carries `query_vectors` loads
// fine; the vectors are dropped on the next write (a cache miss, nothing more).
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { memoryPaths } from './store.mjs';
import { atomicWriteFile } from './atomic-file.mjs';
import { withCacheLock, WRITE_LIMITS } from './write-layer.mjs';
import { normalizeFailureMap } from './session-failures.mjs';

export const HOOK_STATE_FILENAME = 'hook-state.json';
export const HOOK_STATE_SESSIONS = 100;
const SESSION_START_PAIR_MS = 30_000;
export const QUERY_VECTOR_FILENAME = 'query-vectors.json';
// Query vectors kept for the pre-tool-use semantic guard, least recently
// stored dropped first.
export const QUERY_VECTOR_LIMIT = 256;
export const HOOK_QUERY_VECTOR_LIMIT = QUERY_VECTOR_LIMIT;

function emptyState() {
  return { version: 1, sessions: {}, in_session_offers: {}, command_failures: {} };
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function readHookState(root) {
  try {
    const parsed = JSON.parse(await readFile(join(memoryPaths(root).cache, HOOK_STATE_FILENAME), 'utf8'));
    if (!isObject(parsed) || !isObject(parsed.sessions)) return emptyState();
    return {
      version: 1,
      sessions: parsed.sessions,
      in_session_offers: isObject(parsed.in_session_offers) ? parsed.in_session_offers : {},
      command_failures: normalizeFailureMap(parsed.command_failures),
      ...(isObject(parsed.worktree_notices) ? { worktree_notices: parsed.worktree_notices } : {}),
      ...(parsed.last_worktree_shadow_notice ? { last_worktree_shadow_notice: parsed.last_worktree_shadow_notice } : {}),
    };
  } catch (error) {
    // Missing or corrupt state only costs one extra (idempotent) capture.
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return emptyState();
    throw error;
  }
}

export async function readHookStateSafe(root) {
  try {
    return await readHookState(root);
  } catch {
    return emptyState();
  }
}

// Newest activity of a session entry: its last capture or its last update
// by the prompt and tool hooks (docs-access.mjs), whichever is later.
function entryTime(entry) {
  return [entry?.updated_at, entry?.captured_at].filter((value) => typeof value === 'string').sort().at(-1) ?? '';
}

async function saveSessions(root, sessions, offers, failures, extras = {}) {
  const kept = Object.entries(sessions)
    .sort((left, right) => entryTime(right[1]).localeCompare(entryTime(left[1])))
    .slice(0, HOOK_STATE_SESSIONS);
  const state = {
    version: 1,
    sessions: Object.fromEntries(kept),
    in_session_offers: offers,
    command_failures: failures,
    ...(isObject(extras.worktree_notices) && Object.keys(extras.worktree_notices).length > 0
      ? { worktree_notices: extras.worktree_notices }
      : {}),
    ...(extras.last_worktree_shadow_notice ? { last_worktree_shadow_notice: extras.last_worktree_shadow_notice } : {}),
  };
  // Compact: every prompt and tool hook parses this file.
  await atomicWriteFile(join(memoryPaths(root).cache, HOOK_STATE_FILENAME), `${JSON.stringify(state)}\n`, { fsync: false });
}

// Read-modify-write of one session entry under the hook-state lock, so
// concurrent hooks (parallel tool calls) never lose each other's fields.
// `update(entry)` gets the current entry (or null) and returns the new one,
// or null to leave the state untouched. `updateOffers(offers)` does the same
// for the project-wide `in_session_offers` map in the same write: it returns
// the new map, or null to leave it; `updateFailures(failures)` likewise for the
// `command_failures` map. Returns the saved entry, the current one
// when nothing changed, or false when the lock stayed busy.
export async function updateHookSession(root, key, update, { now = new Date(), waitMs = WRITE_LIMITS.hookLockWaitMs, updateOffers = null, updateFailures = null } = {}) {
  const { cache } = memoryPaths(root);
  await mkdir(cache, { recursive: true });
  return withCacheLock(root, 'hook-state', async () => {
    const current = await readHookState(root);
    const previous = current.sessions[key] ?? null;
    const next = update(previous);
    const offers = updateOffers ? updateOffers(current.in_session_offers) : null;
    const failures = updateFailures ? updateFailures(current.command_failures) : null;
    if ((next === null || next === undefined) && !offers && !failures) return previous;
    const entry = next === null || next === undefined ? previous : { ...next, updated_at: now.toISOString() };
    const sessions = entry ? { ...current.sessions, [key]: entry } : current.sessions;
    await saveSessions(root, sessions, offers ?? current.in_session_offers, failures ?? current.command_failures, current);
    return entry;
  }, { waitMs, onBusy: () => false });
}

export async function updateHookSessionSafe(root, key, update, options) {
  try {
    return await updateHookSession(root, key, update, options);
  } catch {
    return false;
  }
}

export async function updateHookState(root, update, { waitMs = WRITE_LIMITS.hookLockWaitMs } = {}) {
  const { cache } = memoryPaths(root);
  await mkdir(cache, { recursive: true });
  return withCacheLock(root, 'hook-state', async () => {
    const current = await readHookState(root);
    const next = update(current);
    if (!next) return current;
    await saveSessions(
      root,
      isObject(next.sessions) ? next.sessions : current.sessions,
      isObject(next.in_session_offers) ? next.in_session_offers : current.in_session_offers,
      isObject(next.command_failures) ? next.command_failures : current.command_failures,
      next,
    );
    return next;
  }, { waitMs, onBusy: () => false });
}

export async function updateHookStateSafe(root, update, options) {
  try {
    return await updateHookState(root, update, options);
  } catch {
    return false;
  }
}

const SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export function formatWorktreeShadowNotice(shadowedWorktreeStore, mainRoot) {
  return `Shadowed store in worktree ${shadowedWorktreeStore} is ignored; using main checkout store ${mainRoot}.`;
}

// Records a one-time-per-session shadow-worktree notice in hook-state.json and
// cache/hook.log. Returns the notice string when emitted, or null if already
// noticed in this session (or if no shadowed store was given).
export async function recordWorktreeShadowNotice(root, { shadowedWorktreeStore, sessionId = null, env = process.env, now = new Date() } = {}) {
  if (!shadowedWorktreeStore) return null;
  const candidateKey = typeof sessionId === 'string' && SESSION_ID_PATTERN.test(sessionId)
    ? sessionId
    : (typeof env?.CLAUDE_SESSION_ID === 'string' && SESSION_ID_PATTERN.test(env.CLAUDE_SESSION_ID) ? env.CLAUDE_SESSION_ID : null);
  const notice = formatWorktreeShadowNotice(shadowedWorktreeStore, root);
  if (candidateKey) {
    const state = await readHookStateSafe(root);
    if (state.sessions[candidateKey]?.worktree_shadow_noticed) return null;
    await updateHookSessionSafe(root, candidateKey, (entry) => ({
      ...(entry ?? {}),
      worktree_shadow_noticed: true,
      worktree_shadow_path: shadowedWorktreeStore,
    }), { now });
  } else {
    await updateHookStateSafe(root, (current) => ({
      ...current,
      last_worktree_shadow_notice: { path: shadowedWorktreeStore, at: now.toISOString() },
      worktree_notices: { ...(current.worktree_notices ?? {}), [shadowedWorktreeStore]: now.toISOString() },
    }));
  }
  try {
    const { cache } = memoryPaths(root);
    await mkdir(cache, { recursive: true });
    await appendFile(join(cache, 'hook.log'), `${now.toISOString()} boot info ${notice}\n`, 'utf8');
  } catch {
    // Logging is best effort.
  }
  return notice;
}

// Subagents tracked per session, most recent last. `agent`, the one just written, always keeps its slot. Of
// the others the oldest goes first, those with unsaved work last: their save reminder reads the slot.
const MAX_AGENTS = 20;
export function boundAgents(agents, agent) {
  const kept = { ...agents };
  for (let names = Object.keys(kept); names.length > MAX_AGENTS; names = Object.keys(kept)) {
    const others = names.filter((name) => name !== agent);
    delete kept[others.find((name) => kept[name]?.material_work_unrecorded !== true) ?? others[0]];
  }
  return kept;
}

function sessionStartSignature({ source, transcriptPath }) {
  return createHash('sha256').update(JSON.stringify([source, transcriptPath])).digest('hex');
}

// A user-level and a project-level hook both fire for one session start. True for the second of the two.
// Only opposite origins pair, so a quick restart seen by a single registration counts as a new start.
// Older project hooks have no harness marker.
export function isPairedSessionStart(entry, { source, transcriptPath, userHook, now }) {
  const previous = entry?.session_start;
  if (!previous) return false;
  return previous.signature === sessionStartSignature({ source, transcriptPath })
    && Boolean(previous.user_hook ?? previous.codex_user) !== Boolean(userHook)
    && Math.abs(now.getTime() - previous.at) <= SESSION_START_PAIR_MS;
}

// Records this start, or clears the record when it is the second of a pair, whose card is then dropped.
export async function duplicateSessionStartCard(root, key, { source, transcriptPath, codexUser, userHook = codexUser, now }) {
  const signature = sessionStartSignature({ source, transcriptPath });
  const at = now.getTime();
  const isUser = Boolean(userHook);
  let duplicate = false;
  await updateHookSession(root, key, (entry) => {
    const { session_start: _previous, ...rest } = entry ?? {};
    duplicate = isPairedSessionStart(entry, { source, transcriptPath, userHook, now });
    return duplicate ? rest : { ...rest, session_start: { signature, codex_user: isUser, user_hook: isUser, at } };
  }, { now });
  return duplicate;
}

// ---------------------------------------------------------------------------
// Query-vector cache (cache/query-vectors.json)

function queryVectorPath(root) {
  return join(memoryPaths(root).cache, QUERY_VECTOR_FILENAME);
}

function isQueryVector(entry) {
  return isObject(entry) && typeof entry.provider === 'string' && typeof entry.text === 'string'
    && Array.isArray(entry.vector) && entry.vector.every((item) => typeof item === 'number');
}

// The cached entries, most recently stored first. Missing or corrupt: none.
async function readQueryVectors(root) {
  try {
    const parsed = JSON.parse(await readFile(queryVectorPath(root), 'utf8'));
    return Array.isArray(parsed?.entries) ? parsed.entries.filter(isQueryVector).slice(0, QUERY_VECTOR_LIMIT) : [];
  } catch (error) {
    // A lost cache only costs a provider call.
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return [];
    throw error;
  }
}

// The cached vector of `text` for the embeddings provider `providerKey`, or
// null. A pure read: the recency order is refreshed when a vector is stored.
export async function readQueryVector(root, providerKey, text) {
  const hit = (await readQueryVectors(root)).find((entry) => entry.provider === providerKey && entry.text === text);
  return hit ? hit.vector : null;
}

// Stores a query vector as the most recent entry (an existing entry for the
// same provider and text is replaced), keeping QUERY_VECTOR_LIMIT. Returns
// false when the cache lock stayed busy: the cache only costs a provider call.
export async function rememberQueryVector(root, providerKey, text, vector, { waitMs = WRITE_LIMITS.hookLockWaitMs } = {}) {
  const { cache } = memoryPaths(root);
  await mkdir(cache, { recursive: true });
  return withCacheLock(root, 'query-vectors', async () => {
    const others = (await readQueryVectors(root)).filter((entry) => !(entry.provider === providerKey && entry.text === text));
    const entries = [{ provider: providerKey, text, vector }, ...others].slice(0, QUERY_VECTOR_LIMIT);
    await atomicWriteFile(queryVectorPath(root), `${JSON.stringify({ version: 1, entries })}\n`, { fsync: false });
    return true;
  }, { waitMs, onBusy: () => false });
}

// Short, filesystem-free session label used in evidence refs
// (`transcript:<label>:<line>`): the first 12 characters of the session id.
export function transcriptLabel(key) {
  return key.startsWith('path:') ? 'session' : key.slice(0, 12);
}

// The transcript path recorded for an evidence label, or null when the label
// is ambiguous, unknown, or was captured without a path.
export function transcriptPathForLabel(state, label) {
  if (label === 'session') return null;
  const matches = Object.entries(state.sessions)
    .filter(([key, entry]) => transcriptLabel(key) === label && typeof entry?.transcript_path === 'string');
  return matches.length === 1 ? matches[0][1].transcript_path : null;
}
