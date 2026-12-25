// Which failed shell commands of a session are worth remembering (Phase 37.2).
//
// A non-zero exit is often routine: `grep` with no match, a `pgrep` polled in a
// loop, a command the harness refused to run. Those say nothing about the
// project. A failure becomes a candidate only when it recurs: the same
// normalized command failed twice in one session, or in this session and one
// of the last few sessions. The agent can still mark any failure itself with
// `mnema record`; that path is unchanged.
//
// Pure helpers: noise classification, command normalization, the per-project
// recurrence map kept in hook-state (hook-state.mjs), and the candidate item
// session close turns into a record (session-close.mjs).
import { commandLeaves, extractPathTokens } from './guard.mjs';
import { cliName } from './layout.mjs';
import { redactSecrets } from './redaction.mjs';

export const FAILURE_LIMITS = Object.freeze({
  // Commands tracked across sessions (least recently failed dropped first).
  entries: 200,
  // Sessions remembered per command.
  sessions: 5,
  // Longest normalized command and error line kept.
  key: 120,
  error: 200,
  // Recurrence needed before a failure becomes a candidate.
  recurrence: 2,
});

// Commands whose non-zero exit is routine (no match, file absent, differs),
// so a failure says nothing durable about the project.
export const ROUTINE_COMMANDS = new Set([
  'ag', 'cat', 'cd', 'cmp', 'command', 'diff', 'echo', 'egrep', 'false', 'fgrep', 'find', 'grep', 'head', 'ls',
  'pgrep', 'pidof', 'pwd', 'rg', 'sleep', 'stat', 'tail', 'test', 'type', 'wc', 'which', '[',
]);

// Tool errors that come from the harness or the user rather than the command:
// permission refusals, interrupts, hook blocks (including our own guard), and
// commands the harness or its sandbox would not run.
export const NON_COMMAND_ERRORS = /doesn't want to proceed|did not want to proceed|user rejected|was rejected|interrupted by user|\[Request interrupted|hook error|blocked by|permission denied by|(?:mnema|aw-memory) guard|\bnot allowed\b|\bblocked\b|requires? approval|denied by|\bsandbox/i;

// Search and probe tools: exit 1 answers "no match", "differs", or "false",
// it is not an error.
const PROBE_TOOLS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'pgrep', 'pidof', 'test', '[', '[[', 'diff', 'cmp', 'which']);
// Commands that carry no meaning of their own beside a probe (`cd x && grep`,
// `grep | wc -l`, `until pgrep x; do sleep 1; done`).
const NEUTRAL_TOOLS = new Set(['cd', 'sleep', 'echo', 'printf', 'export', 'set', 'true', 'pushd', 'popd', 'ps', 'wc', 'head', 'tail', 'sort', 'uniq', 'cat', 'tr', 'cut', 'exit']);
// Setup commands skipped when naming what a command is.
const SETUP_TOOLS = new Set(['cd', 'export', 'set', 'source', '.', 'pushd', 'popd']);
const SHELL_KEYWORDS = new Set(['while', 'until', 'if', 'elif', 'then', 'do', 'else', '!', '{']);
const SHELL_CLOSERS = new Set(['done', 'fi', 'esac', '}']);
// Package runners whose third word names the script (`npm run build`).
const RUNNER_SUBCOMMANDS = new Set(['run', 'run-script', 'exec', 'x', 'dlx']);
// A wait or poll the harness cut off, not a failure of the project.
const WAIT_COMMAND = /^\s*(?:until|while)\b|(?:^|[;&|(]\s*)(?:sleep|wait|watch)\b/;
const TIMEOUT_OUTPUT = /\btimed? ?out\b|\btimeout\b/i;

function oneLine(text, limit) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > limit ? `${value.slice(0, limit - 3)}...` : value;
}

function nameOf(word) {
  return String(word ?? '').split('/').pop();
}

// The commands that matter in `command`: loop and condition keywords dropped,
// loop closers removed.
function significantLeaves(command) {
  const leaves = [];
  for (const leaf of commandLeaves(command)) {
    let words = leaf;
    while (words.length > 0 && SHELL_KEYWORDS.has(words[0])) words = words.slice(1);
    if (words.length > 0 && !SHELL_CLOSERS.has(words[0])) leaves.push(words);
  }
  return leaves;
}

function isProbe(words) {
  const name = nameOf(words[0]);
  if (PROBE_TOOLS.has(name)) return true;
  if (name === 'command') return /^-[vV]$/.test(words[1] ?? '');
  if (name !== 'git') return false;
  if (words[1] === 'grep') return true;
  return words[1] === 'diff' && words.some((word) => word === '--quiet' || word === '--exit-code');
}

// The commands that do the work: no directory or environment setup, and no
// helpers such as `echo` or `| tail` beside a real command.
function workLeaves(command) {
  const leaves = significantLeaves(command).filter((words) => !SETUP_TOOLS.has(nameOf(words[0])));
  const real = leaves.filter((words) => !NEUTRAL_TOOLS.has(nameOf(words[0])));
  return real.length > 0 ? real : leaves;
}

// The first command that does the work, or null.
function primaryLeaf(command) {
  return workLeaves(command)[0] ?? null;
}

// False for a chain such as `git status && npm test`: a transcript has one
// exit code for the whole line, so which command failed is unknown.
export function isSingleCommand(command) {
  return workLeaves(command).length <= 1;
}

// True when a failed run says nothing about the project. `run` is
// { command, output, exitCode, error }: `exitCode` is null when the transcript
// gave none, and `error` is the first informative output line ('' when there
// was none).
function hasCliGuardError(output) {
  const configured = cliName().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:${configured}) guard`, 'i').test(output);
}

export function isBenignRun(run) {
  const output = String(run.output ?? '');
  if (NON_COMMAND_ERRORS.test(output) || hasCliGuardError(output)) return true;

  const leaves = significantLeaves(run.command);
  const primary = primaryLeaf(run.command);
  if (leaves.length > 0 && primary === null) return true;
  if (primary && ROUTINE_COMMANDS.has(nameOf(primary[0]))) return true;

  const noMatch = run.exitCode === 1 || (run.exitCode === null && run.error === '');
  if (noMatch && leaves.some(isProbe) && leaves.every((words) => isProbe(words) || NEUTRAL_TOOLS.has(nameOf(words[0])))) return true;

  return TIMEOUT_OUTPUT.test(output) && WAIT_COMMAND.test(run.command);
}

// The command a failure is tracked under: its first two words (three for
// `npm run <script>`) plus any script or file paths, with wrappers and
// `bash -c` unwrapped and secrets redacted.
export function normalizeFailureCommand(command) {
  const words = primaryLeaf(command) ?? [];
  if (words.length === 0) return oneLine(redactSecrets(command), FAILURE_LIMITS.key);
  const headLength = RUNNER_SUBCOMMANDS.has(words[1]) ? 3 : 2;
  const head = words.slice(0, headLength);
  const paths = extractPathTokens(words.slice(headLength).join(' ')).filter((path) => !head.includes(path)).slice(0, 3);
  return oneLine(redactSecrets([...head, ...paths].join(' ')), FAILURE_LIMITS.key);
}

// A short, stable label for what kind of error a line shows: its first words
// with quoted text, paths, and numbers removed. Two runs of one command that
// fail the same way share a class even when file names or counts differ.
export function errorClass(error) {
  return redactSecrets(error).toLowerCase()
    .replace(/(["'`]).*?\1/g, ' ')
    .split(/\s+/)
    .filter((word) => word !== '' && !/\d/.test(word) && !word.includes('/'))
    .slice(0, 4)
    .join(' ');
}

// ---------------------------------------------------------------------------
// Recurrence across sessions

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// The stored map as it is read back: entries with a usable shape only.
export function normalizeFailureMap(value) {
  const map = {};
  if (!isObject(value)) return map;
  for (const [key, entry] of Object.entries(value)) {
    if (!isObject(entry) || !Array.isArray(entry.sessions) || !isObject(entry.runs)) continue;
    const sessions = entry.sessions.filter((id) => typeof id === 'string' && Number.isInteger(entry.runs[id]) && entry.runs[id] > 0);
    if (sessions.length === 0) continue;
    map[key] = {
      count: sessions.reduce((sum, id) => sum + entry.runs[id], 0),
      last_failed_at: typeof entry.last_failed_at === 'string' ? entry.last_failed_at : '',
      sessions,
      runs: Object.fromEntries(sessions.map((id) => [id, entry.runs[id]])),
    };
  }
  return map;
}

// Records what this session's lasting failures were, replacing what an earlier
// Stop of the same session recorded (so a repeated Stop never double counts),
// and forgetting this session for commands that no longer fail in it (they
// were fixed). Per command: { count, last_failed_at, sessions: [ids, newest
// last, at most 5], runs: { id: failed runs in that session } }. `count` is
// the sum of `runs`. The map keeps the most recently failed 200 commands.
// Returns { map, totals } where totals maps each of `failures` to
// { count, sessions }.
export function recordSessionFailures(current, sessionId, failures, now = new Date()) {
  const map = normalizeFailureMap(current);
  const failing = new Set(failures.map((failure) => failure.key));

  for (const [key, entry] of Object.entries(map)) {
    if (failing.has(key) || !entry.sessions.includes(sessionId)) continue;
    const sessions = entry.sessions.filter((id) => id !== sessionId);
    delete map[key];
    if (sessions.length > 0) {
      map[key] = { ...entry, sessions, runs: Object.fromEntries(sessions.map((id) => [id, entry.runs[id]])), count: sessions.reduce((sum, id) => sum + entry.runs[id], 0) };
    }
  }

  const totals = new Map();
  for (const failure of failures) {
    const entry = map[failure.key];
    const others = (entry?.sessions ?? []).filter((id) => id !== sessionId);
    const sessions = [...others, sessionId].slice(-FAILURE_LIMITS.sessions);
    const runs = Object.fromEntries(sessions.map((id) => [id, id === sessionId ? failure.count : entry.runs[id]]));
    const count = sessions.reduce((sum, id) => sum + runs[id], 0);
    delete map[failure.key];
    map[failure.key] = { count, last_failed_at: now.toISOString(), sessions, runs };
    totals.set(failure.key, { count, sessions: sessions.length });
  }

  const entries = Object.entries(map);
  const kept = entries.length > FAILURE_LIMITS.entries
    ? [...entries].sort((left, right) => right[1].last_failed_at.localeCompare(left[1].last_failed_at)).slice(0, FAILURE_LIMITS.entries)
    : entries;
  return { map: Object.fromEntries(kept), totals };
}

// ---------------------------------------------------------------------------
// Candidate items

// The session-close item for one recurring failure, or null while it has not
// recurred. `failure` is { command, key, error, count } from the transcript
// parser; `total` is { count, sessions } from recordSessionFailures. The id
// derives from the normalized command and the error class only, so more
// failures of the same kind later (or a repeated Stop) never add a duplicate.
export function recurringFailureItem(failure, total) {
  if (total.count < FAILURE_LIMITS.recurrence) return null;
  const error = oneLine(redactSecrets(failure.error), FAILURE_LIMITS.error);
  return {
    type: 'failure',
    scope: 'project',
    text: `Command \`${failure.key}\` failed ${total.count} time(s) across ${total.sessions} session(s): ${error}`,
    subject: `command failure: ${failure.key}`,
    idParts: ['failure', 'project', failure.key, errorClass(failure.error)],
    source: { kind: 'transcript' },
  };
}
