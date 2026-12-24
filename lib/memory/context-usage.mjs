// Tail-only context-window token reader for harness transcripts.
//
// Reads at most the trailing CONTEXT_TAIL_BYTES (256 KiB) of a JSONL
// transcript and scans bottom-up so even a 50+ MB session transcript answers in
// a few milliseconds. Missing, empty, directory, or malformed transcripts fail
// open returning null. Never stores or prints transcript message text.
import { execFile } from 'node:child_process';
import { open, stat } from 'node:fs/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const CONTEXT_TAIL_BYTES = 256 * 1024;
const UNKNOWN_CHARS_PER_TOKEN = 3.5;

const KNOWN_HARNESS_TYPES = new Set([
  'user',
  'assistant',
  'system',
  'progress',
  'event_msg',
  'response_item',
  'session_meta',
  'turn_context',
  'PLANNER_RESPONSE',
  'GENERIC',
  'session.usage_record',
  'session.compaction_complete',
]);

function isKnownHarnessLine(line) {
  return (typeof line.type === 'string' && KNOWN_HARNESS_TYPES.has(line.type))
    || typeof line.step_index === 'number';
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function nonNegOrZero(value) {
  return isNonNegNumber(value) ? value : 0;
}

function positiveIntOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : null;
}

function extractUsageFromLine(line, { includeSidechain = false } = {}) {
  // Copilot events.jsonl. The reference token-bench reader treats inputTokens as
  // already including cache read/write, so it is the current context size. A
  // successful compaction resets the context to its post-compaction size.
  if (line.type === 'session.usage_record' && isPlainObject(line.data?.usage)) {
    const usage = line.data.usage;
    if (isNonNegNumber(usage.inputTokens)) {
      return { ctx: usage.inputTokens, window: null, app: 'copilot', estimated: false };
    }
  }
  if (line.type === 'session.compaction_complete' && line.data?.success === true) {
    return { ctx: nonNegOrZero(line.data.postCompactionTokens), window: null, app: 'copilot', estimated: true };
  }

  // Claude Code writes this line when it compacts; the usage lines before it describe the old context.
  if (line.type === 'system' && line.subtype === 'compact_boundary' && (includeSidechain || !line.isSidechain)) {
    return { ctx: nonNegOrZero(line.compactMetadata?.postTokens), window: null, app: 'claude', estimated: true };
  }

  // Sidechain (subagent) lines are skipped unless the caller opts in.
  if (line.type === 'assistant' && (includeSidechain || !line.isSidechain) && isPlainObject(line.message?.usage)) {
    const usage = line.message.usage;
    if (
      isNonNegNumber(usage.input_tokens)
      || isNonNegNumber(usage.cache_creation_input_tokens)
      || isNonNegNumber(usage.cache_read_input_tokens)
    ) {
      const ctx = nonNegOrZero(usage.input_tokens)
        + nonNegOrZero(usage.cache_creation_input_tokens)
        + nonNegOrZero(usage.cache_read_input_tokens);
      const window = positiveIntOrNull(line.model_context_window ?? usage.model_context_window);
      return { ctx, window, app: 'claude', estimated: false };
    }
  }

  if (
    line.type === 'event_msg'
    && line.payload?.type === 'token_count'
    && isPlainObject(line.payload?.info?.last_token_usage)
  ) {
    const info = line.payload.info;
    const input = info.last_token_usage.input_tokens;
    if (isNonNegNumber(input)) {
      return {
        ctx: input,
        window: positiveIntOrNull(info.model_context_window),
        app: 'codex',
        estimated: false,
      };
    }
  }

  if (
    line.type === 'PLANNER_RESPONSE'
    && (isNonNegNumber(line.input_tokens) || isNonNegNumber(line.cache_read_tokens))
  ) {
    const ctx = nonNegOrZero(line.input_tokens) + nonNegOrZero(line.cache_read_tokens);
    return {
      ctx,
      window: positiveIntOrNull(line.model_context_window),
      app: 'antigravity',
      estimated: false,
    };
  }

  return null;
}

// Parses a transcript tail string bottom-up for the latest context token count.
// Returns { ctx, window, app, estimated } or null if no valid JSON lines exist
// or a known-harness tail carried no usage entry.
export function parseContextUsageTail(text, { fileBytes, includeSidechain = false } = {}) {
  const source = String(text ?? '');
  const lines = source.split(/\r?\n/);
  let validJsonLines = 0;
  let sawKnownHarnessLine = false;

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const raw = lines[index].trim();
    if (raw === '') continue;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isPlainObject(parsed)) continue;
    validJsonLines += 1;
    if (isKnownHarnessLine(parsed)) sawKnownHarnessLine = true;
    const usage = extractUsageFromLine(parsed, { includeSidechain });
    if (usage) return usage;
  }

  if (validJsonLines === 0 || sawKnownHarnessLine) return null;
  const chars = typeof fileBytes === 'number' && Number.isFinite(fileBytes) && fileBytes > 0
    ? fileBytes
    : source.length;
  if (chars <= 0) return null;
  return {
    ctx: Math.round(chars / UNKNOWN_CHARS_PER_TOKEN),
    window: null,
    app: 'unknown',
    estimated: true,
  };
}

// Reads at most the trailing `tailBytes` of `transcriptPath` and returns
// { ctx, window, app, estimated }, or null on missing/empty/unreadable files.
export async function readContextUsage(transcriptPath, { tailBytes = CONTEXT_TAIL_BYTES, includeSidechain = false } = {}) {
  if (typeof transcriptPath !== 'string' || transcriptPath.trim() === '') return null;
  const limit = typeof tailBytes === 'number' && Number.isFinite(tailBytes) && tailBytes > 0
    ? Math.trunc(tailBytes)
    : CONTEXT_TAIL_BYTES;

  let handle = null;
  try {
    const info = await stat(transcriptPath);
    if (!info.isFile() || info.size <= 0) return null;
    const len = Math.min(info.size, limit);
    const start = Math.max(0, info.size - len);
    handle = await open(transcriptPath, 'r');
    const buffer = Buffer.allocUnsafe(len);
    const { bytesRead } = await handle.read(buffer, 0, len, start);
    let text = buffer.subarray(0, bytesRead).toString('utf8');
    if (start > 0) {
      const newline = text.indexOf('\n');
      text = newline >= 0 ? text.slice(newline + 1) : '';
    }
    return parseContextUsageTail(text, { fileBytes: info.size, includeSidechain });
  } catch {
    return null;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

function rowToUsage(row) {
  if (!isPlainObject(row)) return null;
  const input = Number(row.tokens_input);
  const read = Number(row.tokens_cache_read);
  const write = Number(row.tokens_cache_write);
  const parts = [input, read, write].map((n) => (Number.isFinite(n) && n > 0 ? n : 0));
  if (![input, read, write].some((n) => Number.isFinite(n))) return null;
  return { ctx: parts[0] + parts[1] + parts[2], window: null, app: 'opencode', estimated: false };
}

// OpenCode keeps usage on the session_v2 row of opencode.db. Returns
// { ctx, window, app, estimated } or null on ANY failure (hook-safe, never
// throws). Prefers node:sqlite, falls back to the sqlite3 CLI.
export async function readOpenCodeContextUsage(sessionId, { dbPath, env = process.env } = {}) {
  try {
    if (typeof sessionId !== 'string' || sessionId === '' || /[\x00-\x1f\x7f]/.test(sessionId)) return null;
    const path = dbPath ?? (await import('./opencode-db.mjs')).defaultOpenCodeDbPath(env);
    const info = await stat(path);
    if (!info.isFile()) return null;
    const columns = 'tokens_input, tokens_cache_read, tokens_cache_write';
    try {
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        return rowToUsage(db.prepare(`SELECT ${columns} FROM session_v2 WHERE id = ?`).get(sessionId));
      } finally {
        db.close();
      }
    } catch {
      // node:sqlite missing or query failed: try the sqlite3 CLI once.
      const literal = `'${sessionId.replaceAll("'", "''")}'`;
      const { stdout } = await execFileAsync('sqlite3', ['-readonly', '-json', path, `SELECT ${columns} FROM session_v2 WHERE id = ${literal};`], { maxBuffer: 1024 * 1024, timeout: 5000 });
      const rows = JSON.parse(String(stdout).trim() || '[]');
      return Array.isArray(rows) ? rowToUsage(rows[0]) : null;
    }
  } catch {
    return null;
  }
}
