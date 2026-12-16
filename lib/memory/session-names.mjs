// Sets an app's own session name so a session that resumed a shared thread
// carries the thread's name. Supported: copilot, codex, cursor.
//
// Invariants: never throws (every path returns { ok, reason }), and only an
// app-generated name is replaced; a name the user set is never overwritten.
// A local copy of the title cleaner is kept (not imported from hooks.mjs):
// hooks.mjs will import this module, and the cleaner is tiny.
import { execFile as execFileCallback } from 'node:child_process';
import { access, readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { appendDurably, atomicWriteFile } from './atomic-file.mjs';

const execFileAsync = promisify(execFileCallback);
const TITLE_MAX = 80;
const SESSION_ID = /^[A-Za-z0-9_-]{8,64}$/;
const CURSOR_AUTO_NAME = 'New Agent';

function cleanTitle(title) {
  if (typeof title !== 'string') return '';
  const clean = title.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(clean);
  if (chars.length <= TITLE_MAX) return clean;
  return `${chars.slice(0, TITLE_MAX - 1).join('').trimEnd()}…`;
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// copilot: flat YAML workspace.yaml with `name:` and `user_named:` lines.

function yamlScalar(raw) {
  const text = raw.trim();
  if (text.startsWith('"')) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) return text.slice(1, -1).replaceAll("''", "'");
  return text;
}

async function renameCopilot(home, sessionId, title) {
  const file = join(home, '.copilot', 'session-state', sessionId, 'workspace.yaml');
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return { ok: false, reason: 'not-found' };
    throw error;
  }
  // Split on \n only so a \r stays with its line and every other byte survives.
  const lines = text.split('\n');
  const nameAt = lines.findIndex((line) => line.startsWith('name:'));
  const namedAt = lines.findIndex((line) => /^user_named:/.test(line));
  if (nameAt < 0 || namedAt < 0) return { ok: false, reason: 'error: unrecognized workspace.yaml' };
  if (yamlScalar(lines[nameAt].slice(5)) === title) return { ok: true, reason: 'unchanged' };
  if (lines[namedAt].slice(11).trim() !== 'false') return { ok: false, reason: 'user-named' };
  const eol = (line) => (line.endsWith('\r') ? '\r' : '');
  lines[nameAt] = `name: ${JSON.stringify(title)}${eol(lines[nameAt])}`;
  lines[namedAt] = `user_named: true${eol(lines[namedAt])}`;
  await atomicWriteFile(file, lines.join('\n'));
  return { ok: true, reason: 'renamed' };
}

// ---------------------------------------------------------------------------
// codex: append-only session_index.jsonl; the last line for an id wins.

async function renameCodex(home, sessionId, title) {
  const file = join(home, '.codex', 'session_index.jsonl');
  let text = '';
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  let current = null;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // a torn or foreign line is not ours to judge
    }
    if (entry?.id === sessionId && typeof entry.thread_name === 'string') current = entry.thread_name;
  }
  if (current === title) return { ok: true, reason: 'unchanged' };
  if (current !== null) return { ok: false, reason: 'user-named' };
  const entry = { id: sessionId, thread_name: title, updated_at: new Date().toISOString().replace(/(\.\d{3})Z$/, '$1000Z') };
  // Keep the file's last line terminated so the new entry starts on its own line.
  const prefix = text !== '' && !text.endsWith('\n') ? '\n' : '';
  await appendDurably(file, `${prefix}${JSON.stringify(entry)}\n`);
  return { ok: true, reason: 'renamed' };
}

// ---------------------------------------------------------------------------
// cursor: store.db meta row whose value is hex-encoded JSON.

async function findCursorDb(home, sessionId) {
  const root = join(home, '.cursor', 'chats');
  let hashes;
  try {
    hashes = await readdir(root);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
  for (const hash of hashes) {
    const candidate = join(root, hash, sessionId, 'store.db');
    if (await exists(candidate)) return candidate;
  }
  return null;
}

function decodeMeta(value) {
  const hex = Buffer.isBuffer(value) || value instanceof Uint8Array ? Buffer.from(value).toString('utf8') : String(value);
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(hex)) return null;
  try {
    const meta = JSON.parse(Buffer.from(hex, 'hex').toString('utf8'));
    return meta && typeof meta === 'object' && typeof meta.name === 'string' ? meta : null;
  } catch {
    return null;
  }
}

// Decides what to do with one meta row: returns a result, or the new encoded
// value (same type as the old one) to write.
function planCursorUpdate(value, title) {
  const meta = decodeMeta(value);
  if (!meta) return null;
  if (meta.name === title) return { result: { ok: true, reason: 'unchanged' } };
  if (meta.name !== CURSOR_AUTO_NAME) return { result: { ok: false, reason: 'user-named' } };
  const hex = Buffer.from(JSON.stringify({ ...meta, name: title }), 'utf8').toString('hex');
  const isBlob = typeof value !== 'string';
  return { write: isBlob ? Buffer.from(hex, 'utf8') : hex };
}

async function renameCursorWithNodeSqlite(dbPath, title) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout=500');
    for (const row of db.prepare('SELECT key, value FROM meta').all()) {
      const plan = planCursorUpdate(row.value, title);
      if (!plan) continue;
      if (plan.result) return plan.result;
      db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(plan.write, row.key);
      return { ok: true, reason: 'renamed' };
    }
    return { ok: false, reason: 'not-found' };
  } finally {
    db.close();
  }
}

// Fallback when node:sqlite is unavailable: the sqlite3 CLI, text rows only.
async function renameCursorWithCli(dbPath, title) {
  const quote = (text) => `'${String(text).replaceAll("'", "''")}'`;
  const run = (sql) => execFileAsync('sqlite3', ['-cmd', '.timeout 500', '-json', dbPath, sql], { maxBuffer: 1024 * 1024, timeout: 5000 });
  const { stdout } = await run("SELECT key, value FROM meta WHERE typeof(value) = 'text';");
  const rows = JSON.parse(String(stdout).trim() || '[]');
  for (const row of rows) {
    const plan = planCursorUpdate(row.value, title);
    if (!plan) continue;
    if (plan.result) return plan.result;
    await run(`UPDATE meta SET value = ${quote(plan.write)} WHERE key = ${quote(row.key)};`);
    return { ok: true, reason: 'renamed' };
  }
  return { ok: false, reason: 'not-found' };
}

async function renameCursor(home, sessionId, title) {
  const dbPath = await findCursorDb(home, sessionId);
  if (!dbPath) return { ok: false, reason: 'not-found' };
  let nodeSqlite;
  try {
    nodeSqlite = await import('node:sqlite');
  } catch {
    nodeSqlite = null;
  }
  return nodeSqlite ? renameCursorWithNodeSqlite(dbPath, title) : renameCursorWithCli(dbPath, title);
}

// ---------------------------------------------------------------------------

const RENAMERS = { copilot: renameCopilot, codex: renameCodex, cursor: renameCursor };

export async function renameAppSession({ app, sessionId, title, home = homedir() } = {}) {
  try {
    if (typeof app !== 'string' || !Object.hasOwn(RENAMERS, app)) return { ok: false, reason: 'unsupported' };
    if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return { ok: false, reason: 'error: invalid session id' };
    const clean = cleanTitle(title);
    if (clean === '') return { ok: false, reason: 'error: empty title' };
    return await RENAMERS[app](home, sessionId, clean);
  } catch (error) {
    return { ok: false, reason: `error: ${error?.message ?? String(error)}` };
  }
}
