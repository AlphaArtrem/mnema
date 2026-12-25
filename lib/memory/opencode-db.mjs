// Read-only OpenCode v2 SQLite session transcript reader.
//
// Reads session_v2, session_message, and session_part tables from OpenCode's
// SQLite database (`opencode.db`) using `node:sqlite` when available or the
// `sqlite3` CLI as a fallback, and extracts commands, edited files, created
// scripts, and lasting failures via the shared transcript helpers.
import { execFile as execFileCallback } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { isOffLimitsPath } from './importers/claude-auto.mjs';
import {
  createMaterialTracker,
  errorLine,
  isScratchPath,
  lastingFailures,
  markMaterial,
  materialSummary,
  oneLine,
  patchPaths,
  projectPath,
  SCRIPT_DIRS,
  trackRecordTool,
  trackShell,
  TRANSCRIPT_LIMITS,
} from './transcript.mjs';

const execFile = promisify(execFileCallback);

const OPENCODE_SHELL_TOOLS = new Set(['bash', 'shell', 'Bash', 'Shell', 'run_command', 'exec_command']);
const OPENCODE_EDIT_TOOLS = new Set([
  'edit', 'write', 'write_file', 'edit_file', 'multiedit',
  'apply_patch', 'patch', 'create_file', 'replace_string_in_file',
]);
const OPENCODE_CREATE_TOOLS = new Set(['write', 'write_file', 'create_file']);

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/**
 * Resolves the default OpenCode SQLite database path.
 */
export function defaultOpenCodeDbPath(env = process.env, home, platform = process.platform) {
  const override = nonEmptyString(env.OPENCODE_DB_PATH) ?? nonEmptyString(env.MNEMA_OPENCODE_DB_PATH);
  if (override) return override;

  const xdgData = nonEmptyString(env.XDG_DATA_HOME);
  if (xdgData) return join(xdgData, 'opencode', 'opencode.db');

  const baseHome = nonEmptyString(home) ?? nonEmptyString(env.HOME) ?? nonEmptyString(env.USERPROFILE) ?? homedir();
  const xdgLocal = join(baseHome, '.local', 'share');
  if (platform === 'win32' && !existsSync(xdgLocal)) {
    const localAppData = nonEmptyString(env.LOCALAPPDATA) ?? join(baseHome, 'AppData', 'Local');
    return join(localAppData, 'opencode', 'opencode.db');
  }
  return join(xdgLocal, 'opencode', 'opencode.db');
}

function isValidSessionId(sessionId) {
  return typeof sessionId === 'string' && sessionId.length > 0 && !/[\x00-\x1f\x7f]/.test(sessionId);
}

function sqlStringLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function isMissingTableError(error) {
  return /no such table/i.test(String(error?.message ?? ''));
}

async function queryViaNodeSqlite(dbPath, sessionId) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const session = db.prepare('SELECT * FROM session_v2 WHERE id = ?').get(sessionId);
    if (!session) return { found: false, reason: 'session not found' };
    const messages = db.prepare('SELECT * FROM session_message WHERE session_id = ? ORDER BY seq ASC, time_created ASC').all(sessionId);
    const parts = db.prepare('SELECT * FROM session_part WHERE session_id = ? ORDER BY ordinal ASC, time_created ASC').all(sessionId);
    return { found: true, session, messages, parts };
  } finally {
    db.close();
  }
}

async function runSqliteCliJson(dbPath, sql) {
  const { stdout } = await execFile('sqlite3', ['-readonly', '-json', dbPath, sql], { maxBuffer: 16 * 1024 * 1024 });
  const text = String(stdout ?? '').trim();
  if (text === '') return [];
  const parsed = JSON.parse(text);
  return Array.isArray(parsed) ? parsed : [];
}

async function queryViaSqliteCli(dbPath, sessionId) {
  const idSql = sqlStringLiteral(sessionId);
  const sessions = await runSqliteCliJson(dbPath, `SELECT * FROM session_v2 WHERE id = ${idSql};`);
  if (sessions.length === 0) return { found: false, reason: 'session not found' };
  const messages = await runSqliteCliJson(dbPath, `SELECT * FROM session_message WHERE session_id = ${idSql} ORDER BY seq ASC, time_created ASC;`);
  const parts = await runSqliteCliJson(dbPath, `SELECT * FROM session_part WHERE session_id = ${idSql} ORDER BY ordinal ASC, time_created ASC;`);
  return { found: true, session: sessions[0], messages, parts };
}

function parseJsonData(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function commandFromInput(input) {
  if (!input || typeof input !== 'object') return '';
  const raw = input.command ?? input.cmd ?? input.commandLine;
  if (Array.isArray(raw)) return raw.map(String).join(' ').trim();
  return typeof raw === 'string' ? raw.trim() : '';
}

function extractToolInvocation(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const toolName = entry.tool ?? entry.name;
  if (typeof toolName !== 'string' || toolName.trim() === '') return null;
  const state = entry.state && typeof entry.state === 'object' ? entry.state : {};
  const input = (state.input && typeof state.input === 'object' ? state.input : null)
    ?? (entry.input && typeof entry.input === 'object' ? entry.input : {});
  const callId = entry.id ?? entry.callID ?? entry.callId ?? null;
  return { callId, toolName: toolName.trim(), state, input };
}

function recordEdit(path, added, toolName, root, acc) {
  const normalized = projectPath(path, root);
  if (!normalized || isScratchPath(path, root)) return;
  markMaterial(acc, `edit:${toolName.toLowerCase()}`);
  acc.files.push(normalized);
  if (added && SCRIPT_DIRS.test(normalized)) acc.scripts.push(normalized);
}

function recordToolInvocation(invocation, root, acc) {
  const { toolName, state, input } = invocation;
  if (state.status !== 'error') trackRecordTool(acc, toolName);
  if (OPENCODE_SHELL_TOOLS.has(toolName)) {
    const command = commandFromInput(input);
    if (!command) return;
    acc.commands.push(command);
    const status = typeof state.status === 'string' ? state.status : null;
    if (status === 'pending' || status === 'running') return;
    const rawExit = state.metadata?.exitCode ?? state.metadata?.exit ?? null;
    const exitCode = Number.isInteger(rawExit) ? rawExit : null;
    const failed = status === 'error' || Boolean(state.error) || (exitCode !== null && exitCode !== 0);
    const errorText = typeof state.error === 'string'
      ? state.error
      : (typeof state.error?.message === 'string' ? state.error.message : '');
    const contentText = Array.isArray(state.content)
      ? state.content
          .map((block) => (block?.type === 'text' && typeof block.text === 'string' ? block.text : ''))
          .filter(Boolean)
          .join('\n')
      : '';
    trackShell(acc, command, failed);
    const output = String(errorText || state.output || state.metadata?.output || contentText || '');
    acc.runs.push({
      command,
      failed,
      exitCode: failed ? exitCode : 0,
      error: failed ? errorLine(output) : '',
      output: failed ? output : '',
    });
    return;
  }

  if (OPENCODE_EDIT_TOOLS.has(toolName)) {
    if (state.status === 'error') return;
    if (toolName === 'apply_patch' || toolName === 'patch') {
      const patchText = input.patch ?? input.patchText ?? input.input;
      const patched = patchPaths(patchText);
      if (patched.length > 0) {
        for (const item of patched) recordEdit(item.path, item.added, toolName, root, acc);
        return;
      }
    }
    const rawPath = input.file_path ?? input.filePath ?? input.path ?? input.target_file;
    recordEdit(rawPath, OPENCODE_CREATE_TOOLS.has(toolName), toolName, root, acc);
  }
}

function uniqueTail(values, limit) {
  const unique = [...new Set(values)];
  return unique.slice(Math.max(0, unique.length - limit));
}

function computeSignature(sessionId, updatedAtMs, messages, parts) {
  const hash = createHash('sha256');
  hash.update(`${sessionId}\0${updatedAtMs}\0${messages.length}\0${parts.length}\n`);
  for (const m of messages) {
    hash.update(`m:${m.id ?? ''}:${m.seq ?? ''}:${m.time_created ?? ''}\n`);
  }
  for (const p of parts) {
    const data = parseJsonData(p.data);
    const status = data?.state?.status ?? '';
    const err = data?.state?.error ? '1' : '0';
    hash.update(`p:${p.message_id ?? ''}:${p.ordinal ?? ''}:${p.call_id ?? ''}:${p.time_updated ?? ''}:${p.type ?? ''}:${status}:${err}\n`);
  }
  return hash.digest('hex').slice(0, 24);
}

/**
 * Reads an OpenCode v2 SQLite session transcript without mutating the DB.
 * The database holds the whole session, so `recent` repeats only what changed after `since` (the `cursor` of the
 * last read): without it every capture would report the session's old work as new.
 */
export async function readOpenCodeSessionTranscript(dbPath, sessionId, { root = null, useSqliteCli = false, since = null } = {}) {
  if (typeof dbPath !== 'string' || dbPath.trim() === '' || !isValidSessionId(sessionId)) {
    return { found: false, reason: 'invalid dbPath or session_id' };
  }
  if (isOffLimitsPath(dbPath)) {
    return { found: false, reason: 'off-limits path' };
  }

  let info;
  try {
    info = await stat(dbPath);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return { found: false, reason: 'database not found' };
    }
    throw error;
  }
  if (!info.isFile()) return { found: false, reason: 'database path is not a file' };

  const realDbPath = await realpath(dbPath).catch(() => dbPath);
  if (isOffLimitsPath(realDbPath)) {
    return { found: false, reason: 'off-limits path' };
  }

  let queried;
  if (!useSqliteCli) {
    try {
      queried = await queryViaNodeSqlite(dbPath, sessionId);
    } catch (error) {
      if (isMissingTableError(error)) return { found: false, reason: 'missing OpenCode tables' };
      const unavailable = error?.code === 'ERR_UNKNOWN_BUILTIN_MODULE' || error?.code === 'ERR_MODULE_NOT_FOUND';
      if (!unavailable) throw error;
      try {
        queried = await queryViaSqliteCli(dbPath, sessionId);
      } catch (cliError) {
        if (isMissingTableError(cliError) || cliError?.code === 'ENOENT') {
          return { found: false, reason: 'sqlite3 unavailable or missing tables' };
        }
        throw cliError;
      }
    }
  } else {
    try {
      queried = await queryViaSqliteCli(dbPath, sessionId);
    } catch (cliError) {
      if (isMissingTableError(cliError) || cliError?.code === 'ENOENT') {
        return { found: false, reason: 'sqlite3 unavailable or missing tables' };
      }
      throw cliError;
    }
  }

  if (!queried.found) return { found: false, reason: queried.reason };

  const { session, messages, parts } = queried;
  const collector = () => ({ commands: [], files: [], scripts: [], runs: [], material: createMaterialTracker() });
  const acc = collector();
  const recent = collector();
  const seenCallIds = new Set();
  let cursor = Number.isFinite(since) ? since : 0;
  const record = (invocation, stamp) => {
    recordToolInvocation(invocation, root, acc);
    const at = Number(stamp);
    // A row without a usable time counts as new: repeated work is better than lost work.
    if (!Number.isFinite(at) || at <= 0 || !Number.isFinite(since) || at > since) recordToolInvocation(invocation, root, recent);
    if (Number.isFinite(at)) cursor = Math.max(cursor, at);
  };

  for (const part of parts) {
    const data = parseJsonData(part.data);
    if (part.type !== 'tool' && data?.type !== 'tool') continue;
    const invocation = extractToolInvocation(data ?? part);
    if (!invocation) continue;
    if (invocation.callId) seenCallIds.add(invocation.callId);
    record(invocation, part.time_updated ?? part.time_created);
  }

  for (const msg of messages) {
    if (msg.type !== 'assistant') continue;
    const data = parseJsonData(msg.data);
    const content = data?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type !== 'tool' && block.type !== 'tool_use' && block.type !== 'tool-call') continue;
      const invocation = extractToolInvocation(block);
      if (!invocation) continue;
      if (invocation.callId && seenCallIds.has(invocation.callId)) continue;
      if (invocation.callId) seenCallIds.add(invocation.callId);
      record(invocation, msg.time_created);
    }
  }

  const updatedAtMs = Number(session.time_updated ?? session.time_created ?? 0) || 0;
  return {
    found: true,
    format: 'opencode',
    updatedAtMs,
    signature: computeSignature(sessionId, updatedAtMs, messages, parts),
    commands: uniqueTail(acc.commands.map((c) => oneLine(c, 2000)), TRANSCRIPT_LIMITS.commands),
    files: uniqueTail(acc.files, TRANSCRIPT_LIMITS.files),
    scripts: uniqueTail(acc.scripts, TRANSCRIPT_LIMITS.scripts),
    failures: lastingFailures(acc.runs),
    material: materialSummary(acc.material),
    cursor,
    recent: {
      commands: uniqueTail(recent.commands.map((c) => oneLine(c, 2000)), TRANSCRIPT_LIMITS.commands),
      files: uniqueTail(recent.files, TRANSCRIPT_LIMITS.files),
      failures: lastingFailures(recent.runs),
    },
  };
}
