// Tail-only context-window token reader for harness transcripts.
//
// Reads at most the trailing CONTEXT_TAIL_BYTES (256 KiB) of a JSONL
// transcript and scans bottom-up so even a 50+ MB session transcript answers in
// a few milliseconds. Missing, empty, directory, or malformed transcripts fail
// open returning null. Never stores or prints transcript message text.
import { open, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { userSettingsPath } from './hook-install.mjs';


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
      const model = typeof line.message.model === 'string' ? { model: line.message.model } : {};
      return { ctx, window, app: 'claude', estimated: false, ...model };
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

// Where Claude Code compacts for `model`: the environment, then the model's own
// setting, then the general one. Null when none is set or the file is unreadable.
async function claudeCompactWindow(model, env) {
  const positive = (value) => (Number(value) > 0 && Number.isFinite(Number(value)) ? Number(value) : null);
  const fromEnv = positive(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
  if (fromEnv) return fromEnv;
  const settingsPath = env.CLAUDE_CONFIG_DIR && !env.MNEMA_USER_SETTINGS && !env.AW_USER_SETTINGS
    ? join(env.CLAUDE_CONFIG_DIR, 'settings.json')
    : userSettingsPath(env);
  try {
    const settings = JSON.parse(await readFile(settingsPath, 'utf8'));
    return positive(settings?.modelSettings?.[model]?.autoCompactWindow) ?? positive(settings?.autoCompactWindow);
  } catch {
    // No settings file, or one that Claude Code itself reports: the window is unknown.
    return null;
  }
}

// The context window of a session from its `usage` (readContextUsage), or null. For
// Claude it is the size at which the app compacts, if that is smaller.
export async function contextWindow(usage, { env = process.env } = {}) {
  const compactAt = usage.app === 'claude' ? await claudeCompactWindow(usage.model, env) : null;
  const known = [usage.window, compactAt].filter((value) => value !== null && value !== undefined);
  return known.length > 0 ? Math.min(...known) : null;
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
