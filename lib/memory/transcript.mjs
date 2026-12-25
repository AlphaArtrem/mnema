// Agent transcript parsing for the automatic session-close hook.
//
// Reads a harness transcript (JSONL) and extracts what a session did: the
// shell commands it ran, the files it edited, the scripts it created, and the
// commands that failed for real (not a no-match probe or a harness refusal)
// and never later succeeded. Two line shapes are
// understood:
//
// - Claude Code: `{ type: "assistant" | "user", message: { content: [...] } }`
//   with `tool_use` blocks (`id`, `name`, `input`) and `tool_result` blocks
//   (`tool_use_id`, `is_error`, `content`), plus `toolUseResult` on user lines.
// - Codex rollouts: `{ type: "response_item", payload: {...} }` with
//   `function_call` (`exec_command` / `shell`) and `function_call_output`, and
//   `custom_tool_call` for `apply_patch`. In code mode Codex runs its tools
//   from one JavaScript `exec` call instead, and the work is only readable
//   from `{ type: "event_msg", payload: { type: "item_completed", item } }`
//   lines: `CommandExecution` (argv, status, exit_code, aggregated_output) and
//   `FileChange` (changes keyed by path: add, update, delete, move_path).
//
// - Cursor agent transcripts: `{ role: "user" | "assistant", message: {
//   content: [...] } }` with `tool_use` blocks (`Shell` with `command`;
//   `Write`, `StrReplace`, `Edit`, `MultiEdit`, `Delete` with `path`) and no
//   tool results, so no failures can be read; `{ type: "turn_ended" }` lines.
//
// None of these formats is a stable public interface, so unknown lines are skipped
// and a transcript that yields nothing is not an error. Pure: no file access.
import { open } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { commandLeaves } from './guard.mjs';
import { isBenignRun, isSingleCommand, normalizeFailureCommand } from './session-failures.mjs';

// Transcripts can be large; callers read at most this many trailing bytes.
export const TRANSCRIPT_TAIL_BYTES = 16 * 1024 * 1024;

// Reads at most the last `maxBytes` (default TRANSCRIPT_TAIL_BYTES) of a
// transcript, dropping a partial first line.
export async function readTranscriptTail(path, size, maxBytes = TRANSCRIPT_TAIL_BYTES) {
  const start = Math.max(0, size - maxBytes);
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    const text = buffer.toString('utf8');
    return start === 0 ? text : text.slice(text.indexOf('\n') + 1);
  } finally {
    await handle.close();
  }
}

export const TRANSCRIPT_LIMITS = Object.freeze({
  commands: 50,
  files: 50,
  failures: 5,
  scripts: 10,
  command: 300,
  error: 200,
});

const SHELL_TOOLS = new Set(['Bash', 'exec_command', 'shell', 'local_shell', 'container.exec', 'run_command']);
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'write_file', 'edit_file']);
// Material-work signals, shared with session-capture.mjs (post-tool-use).
export const RECORD_TOOLS = new Set(['mnema_record', 'mnema_session_close', 'aw_memory_record']);
// A git command that writes commits the session made: it must start a command
// (start of line, or after ; & | ( or `then`), so quoted text (`grep "git
// commit"`) and look-alikes (`git merge-base`) do not count. pull, merge and
// rebase find their base from ORIG_HEAD (session-capture.mjs).
// Global options may precede the subcommand: -C <dir>, -c <k=v>, and
// argument-free or --opt=value forms such as --no-pager, -P, --git-dir=<dir>.
export const GIT_MATERIAL = /(?:^|[;&|(]|\bthen\b)\s*git\s+(?:(?:-[Cc]\s+\S+|-P|--[a-z][\w-]*(?:=\S+)?)\s+)*(commit|merge|pull|rebase|cherry-pick|revert)(?=\s|$)/m;
const MEMORY_CLI = /(?:^|[\\/])(?:aw-memory|mnema)(?:\.mjs|\.cmd)?$/;

// True when `command` writes to memory: `record`, `close-session`, `attempt`
// with a verdict (without one it lists attempts), or `handoff` with text (bare
// it prints the current one). The subcommand must directly follow the CLI at a
// command start, so `search "record"` and quoted examples do not count.
// `stage` does not count: one line holds no decisions.
export function isRecordCommand(command) {
  const text = String(command ?? '');
  if (!/aw-memory|mnema/.test(text)) return false;
  return commandLeaves(text).some((leaf) => {
    const words = nameOfNode(leaf[0]) ? leaf.slice(1) : leaf;
    // `AW=.aw/bin/aw-memory; $AW record ...`
    const variable = /^\$\{?(\w+)\}?$/.exec(words[0] ?? '')?.[1];
    const cli = variable ? new RegExp(`(?:^|[\\s;&])${variable}=["']?([^\\s;&"']+)`).exec(text)?.[1] : words[0];
    if (!MEMORY_CLI.test(cli ?? '')) return false;
    const [subcommand, ...rest] = words.slice(1);
    if (rest.includes('--help') || rest.includes('-h')) return false;
    if (subcommand === 'record' || subcommand === 'close-session') return true;
    if (subcommand === 'attempt') return rest.some((word) => /^--verdict(?:=|$)/.test(word));
    if (subcommand !== 'handoff') return false;
    return rest.some((word) => /^--(?:stdin|file)(?:=|$)/.test(word)) || (rest.length > 0 && !rest[0].startsWith('-'));
  });
}

function nameOfNode(word) {
  return /(?:^|[\\/])node(?:\.exe)?$/.test(word ?? '');
}

const MAX_MATERIAL_REASONS = 8;
export const COMMIT_REASON = 'git:commit';

// A record tool by name, plain or MCP-prefixed (`mcp__mnema__mnema_record`):
// the last `__` segment is what is compared, lowercased.
export function isRecordToolName(name) {
  const text = String(name ?? '').toLowerCase();
  return RECORD_TOOLS.has(text) || RECORD_TOOLS.has(text.slice(text.lastIndexOf('__') + 2));
}

export const SCRIPT_DIRS = /^(?:scripts|bin|tools)\//;

export function oneLine(text, limit) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > limit ? `${value.slice(0, limit - 3)}...` : value;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((item) => (typeof item === 'string' ? item : item?.text ?? '')).join('\n');
  }
  return '';
}

// First informative line of tool output, skipping exit-code and timing lines.
export function errorLine(output) {
  const line = String(output ?? '').split(/\r?\n/)
    .map((item) => item.trim())
    .find((item) => item !== ''
      && !/^(?:error: )?exit code:? \d+$/i.test(item)
      // npm's banner (`> pkg@1.0.0 test`) names the script, not the error.
      && !/^> \S/.test(item)
      && !/^(?:chunk id|wall time|process exited with code|original token count|output):?/i.test(item));
  return line ? oneLine(line, TRANSCRIPT_LIMITS.error) : '';
}

// Paths inside the root become root-relative; others stay absolute.
export function projectPath(path, root) {
  if (typeof path !== 'string' || path.trim() === '') return null;
  if (!root || !isAbsolute(path)) return path.replace(/\\/g, '/');
  const inside = relative(root, path).replace(/\\/g, '/');
  return inside !== '' && !inside.startsWith('../') && !isAbsolute(inside) ? inside : path;
}

// macOS reaches its temporary folders through links into /private.
function plainPath(path) {
  return path.replace(/\\/g, '/').replace(/^\/private(?=\/(?:tmp|var)\/)/, '');
}

function scratchFolders() {
  const claude = join(homedir(), '.claude');
  const temp = [tmpdir()];
  try {
    temp.push(realpathSync(tmpdir()));
  } catch (error) {
    // A temp folder that does not exist holds no edits.
    if (error.code !== 'ENOENT') throw error;
  }
  return ['/tmp', '/var/tmp', ...temp, join(claude, 'plans'), join(claude, 'projects')].map(plainPath);
}

// True for an edit that is no project work: a path outside `root` in a
// temporary folder or in Claude's own plan and session folders. Any other path
// outside the root (a sibling repository) still counts as work.
export function isScratchPath(path, root) {
  if (typeof path !== 'string' || !isAbsolute(path)) return false;
  const inside = (folder) => {
    const rest = relative(folder, plainPath(path));
    return rest === '' || (!rest.startsWith('..') && !isAbsolute(rest));
  };
  if (!root || inside(plainPath(root))) return false;
  return scratchFolders().some(inside);
}

// `*** Add File: p`, `*** Update File: p`, `*** Delete File: p`, `*** Move to: p`.
export function patchPaths(patch) {
  const paths = [];
  for (const match of String(patch ?? '').matchAll(/^\*\*\* (Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm)) {
    paths.push({ path: (match[2] ?? match[3]).trim(), added: match[1] === 'Add' });
  }
  return paths;
}

// Codex shell calls take `cmd` (string) or `command` (argv, often
// `["bash", "-lc", "<script>"]`).
function codexCommand(argumentsText) {
  let args;
  try {
    args = typeof argumentsText === 'string' ? JSON.parse(argumentsText) : argumentsText;
  } catch {
    return '';
  }
  if (typeof args?.cmd === 'string') return args.cmd;
  if (Array.isArray(args?.command)) {
    const argv = args.command.map(String);
    if (argv.length === 3 && /(?:^|\/)(?:ba|z)?sh$/.test(argv[0]) && /^-l?c$/.test(argv[1])) return argv[2];
    return argv.join(' ');
  }
  return typeof args?.command === 'string' ? args.command : '';
}

function codexExitCode(output) {
  const text = typeof output === 'string' ? output : textOf(output?.content ?? output?.output ?? '');
  const match = text.match(/Process exited with code (\d+)|Exit code:? (\d+)/i);
  if (match) return Number(match[1] ?? match[2]);
  try {
    const parsed = JSON.parse(text);
    if (Number.isInteger(parsed?.metadata?.exit_code)) return parsed.metadata.exit_code;
  } catch {
    // Plain output without a JSON envelope: no exit code to read.
  }
  return null;
}

function codexOutputText(output) {
  const text = typeof output === 'string' ? output : textOf(output?.content ?? '');
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed?.output === 'string') return parsed.output;
  } catch {
    // Not JSON; the text is the output.
  }
  return text;
}

function createState(root, includeSidechain) {
  return {
    root, includeSidechain, calls: new Map(), antigravityPending: [], commands: [], files: [], scripts: [], runs: [], lines: 0, skipped: 0,
    // Codex completed items, kept apart and used only for what the older
    // response-item shapes did not record (see mergeCodexItems).
    codexItems: { commands: [], files: [], runs: [] },
    codexLegacy: { shell: 0, edits: 0 },
    // Codex commands still running when their call returned, by session id.
    codexRunning: new Map(),
    material: createMaterialTracker(),
  };
}

// Ordered material-work tracker: `seq` counts events, the last material and
// record positions say which came later. `edited` is set by any material event
// other than a commit.
export function createMaterialTracker() {
  return { seq: 0, lastMaterial: -1, lastRecord: -1, edited: false, reasons: [] };
}

// `commitOnly`: the only unrecorded work is a commit, which matters only when
// the session has edits it did not record (session-capture.mjs).
export function materialSummary(tracker) {
  const unrecorded = tracker.lastMaterial > tracker.lastRecord;
  return {
    unrecorded,
    recorded: tracker.lastRecord > tracker.lastMaterial,
    commitOnly: unrecorded && !tracker.edited,
    reasons: tracker.reasons,
  };
}

export function markMaterial(state, reason) {
  const m = state.material;
  if (reason === COMMIT_REASON) {
    // Committing what was already recorded is no new work.
    if (m.lastRecord > m.lastMaterial) return;
  } else m.edited = true;
  m.lastMaterial = m.seq++;
  if (!m.reasons.includes(reason) && m.reasons.length < MAX_MATERIAL_REASONS) m.reasons.push(reason);
}

function markRecord(state) {
  state.material.lastRecord = state.material.seq++;
}

export function trackRecordTool(state, name) {
  if (isRecordToolName(name)) markRecord(state);
}

// A shell run that was not known to fail: a record command is a record, a
// git commit/merge/pull/rebase/cherry-pick/revert is material. Formats that
// carry no results (Cursor) call this with failed=false: a call that may have
// failed counts as made, the same trade the file-edit tracking makes there.
export function trackShell(state, command, failed) {
  if (failed || typeof command !== 'string') return;
  if (isRecordCommand(command)) {
    markRecord(state);
    return;
  }
  const git = GIT_MATERIAL.exec(command);
  if (git) markMaterial(state, `git:${git[1]}`);
}

function recordShellCall(state, id, command) {
  if (typeof command !== 'string' || command.trim() === '') return;
  state.calls.set(id, { kind: 'shell', command: command.trim() });
  state.commands.push(command.trim());
}

function recordEdit(state, path, { added = false, tool = 'edit' } = {}) {
  const normalized = projectPath(path, state.root);
  if (!normalized || isScratchPath(path, state.root)) return;
  markMaterial(state, `edit:${String(tool).toLowerCase()}`);
  state.files.push(normalized);
  if (added && SCRIPT_DIRS.test(normalized)) state.scripts.push(normalized);
}

function recordShellResult(state, id, { failed, output, exitCode = null }) {
  const call = state.calls.get(id);
  if (!call || call.kind !== 'shell') return;
  trackShell(state, call.command, failed);
  state.runs.push({
    command: call.command,
    failed,
    exitCode: failed ? (Number.isInteger(exitCode) ? exitCode : codexExitCode(output)) : 0,
    error: failed ? errorLine(output) : '',
    output: failed ? String(output ?? '') : '',
    // Edits seen so far: lets resolvedFailures() tell which files changed
    // between a failed run and its later passing run.
    editCount: state.files.length,
  });
}

function handleClaudeLine(state, line) {
  if (line.isSidechain && !state.includeSidechain) return;
  const content = line.message?.content;
  if (!Array.isArray(content)) return;

  if (line.type === 'assistant') {
    for (const block of content) {
      if (block?.type !== 'tool_use') continue;
      trackRecordTool(state, block.name);
      if (block.name === 'Bash') recordShellCall(state, block.id, block.input?.command);
      else if (EDIT_TOOLS.has(block.name)) {
        state.calls.set(block.id, { kind: 'edit', name: block.name, path: block.input?.file_path ?? block.input?.notebook_path });
      }
    }
    return;
  }

  if (line.type !== 'user') return;
  for (const block of content) {
    if (block?.type !== 'tool_result') continue;
    const call = state.calls.get(block.tool_use_id);
    if (!call) continue;
    if (call.kind === 'shell') {
      recordShellResult(state, block.tool_use_id, { failed: block.is_error === true, output: textOf(block.content) });
    } else if (block.is_error !== true) {
      const created = call.name === 'Write' && (line.toolUseResult?.type === 'create' || /created successfully/i.test(textOf(block.content)));
      recordEdit(state, call.path, { added: created, tool: call.name });
    }
  }
}

// What Codex answers for a command that has not ended: `Script running with
// cell ID 5` (seen in rollouts of code mode) or `Process running with session ID 5`.
const CODEX_RUNNING = /^(?:Process|Script) running with (?:session|cell) ID (\S+)/m;

function codexSessionId(argumentsText) {
  try {
    const args = typeof argumentsText === 'string' ? JSON.parse(argumentsText) : argumentsText;
    return String(args?.session_id ?? '');
  } catch {
    // Arguments that are not JSON name no session.
    return '';
  }
}

function handleCodexLine(state, payload) {
  if (payload.type === 'function_call') trackRecordTool(state, payload.name);
  if (payload.type === 'function_call' && SHELL_TOOLS.has(payload.name)) {
    state.codexLegacy.shell += 1;
    recordShellCall(state, payload.call_id, codexCommand(payload.arguments));
  } else if (payload.type === 'function_call' && payload.name === 'write_stdin') {
    // Reads on from a command that was still running: its result belongs to that command.
    const command = state.codexRunning.get(codexSessionId(payload.arguments));
    if (command) state.calls.set(payload.call_id, { kind: 'shell', command });
  } else if (payload.type === 'function_call_output') {
    const exitCode = codexExitCode(payload.output);
    const running = exitCode === null ? CODEX_RUNNING.exec(codexOutputText(payload.output))?.[1] : null;
    if (running) {
      // Not finished, so neither a pass nor a failure.
      const command = state.calls.get(payload.call_id)?.command;
      if (command) state.codexRunning.set(running, command);
      return;
    }
    recordShellResult(state, payload.call_id, { failed: exitCode !== null && exitCode !== 0, output: codexOutputText(payload.output) });
  } else if (payload.type === 'custom_tool_call' && payload.name === 'apply_patch') {
    state.codexLegacy.edits += 1;
    state.calls.set(payload.call_id, { kind: 'patch', paths: patchPaths(payload.input) });
  } else if (payload.type === 'custom_tool_call_output') {
    const call = state.calls.get(payload.call_id);
    const exitCode = codexExitCode(payload.output);
    if (call?.kind === 'patch' && (exitCode === null || exitCode === 0)) {
      call.paths.forEach((entry) => recordEdit(state, entry.path, { added: entry.added, tool: 'apply_patch' }));
    }
  }
}

// A Codex `item_completed` item. A command that never ran (declined, still
// running) and a file change that did not apply are skipped.
function handleCodexItem(state, item) {
  if (item?.type === 'CommandExecution') {
    if (item.status !== 'completed' && item.status !== 'failed') return;
    const command = codexCommand({ command: Array.isArray(item.command) ? item.command : [] }).trim();
    if (command === '') return;
    const output = String(item.aggregated_output ?? '');
    const failed = Number.isInteger(item.exit_code) ? item.exit_code !== 0 : item.status === 'failed';
    trackShell(state, command, failed);
    state.codexItems.commands.push(command);
    state.codexItems.runs.push({
      command,
      failed,
      exitCode: Number.isInteger(item.exit_code) ? item.exit_code : (failed ? null : 0),
      error: failed ? errorLine(output) : '',
      output: failed ? output : '',
    });
  } else if (item?.type === 'FileChange') {
    if (item.status !== 'completed' || !item.changes || typeof item.changes !== 'object') return;
    for (const [path, change] of Object.entries(item.changes)) {
      if (isScratchPath(path, state.root)) continue;
      markMaterial(state, 'edit:apply_patch');
      state.codexItems.files.push({ path, added: change?.type === 'add' });
      if (typeof change?.move_path === 'string' && change.move_path !== '') state.codexItems.files.push({ path: change.move_path, added: false });
    }
  }
}

// Adds the completed-item records for each kind the response items left
// empty, so a rollout carrying both shapes is not counted twice.
function mergeCodexItems(state) {
  const items = state.codexItems;
  if (state.codexLegacy.shell === 0) {
    state.commands.push(...items.commands);
    state.runs.push(...items.runs);
  }
  if (state.codexLegacy.edits === 0) items.files.forEach((entry) => recordEdit(state, entry.path, { added: entry.added, tool: 'apply_patch' }));
}

const CURSOR_EDIT_TOOLS = new Set(['Write', 'StrReplace', 'Edit', 'MultiEdit', 'Delete', 'EditNotebook']);

// Cursor records calls but not their results: a call counts as made. `Write`
// is the only tool that creates a file, so it is the one that can add a script.
function handleCursorLine(state, line) {
  if (line.role !== 'assistant' || !Array.isArray(line.message?.content)) return;
  for (const block of line.message.content) {
    if (block?.type !== 'tool_use') continue;
    trackRecordTool(state, block.name);
    const input = block.input && typeof block.input === 'object' ? block.input : {};
    if (block.name === 'Shell' && typeof input.command === 'string' && input.command.trim() !== '') {
      state.commands.push(input.command.trim());
      trackShell(state, input.command, false);
    } else if (CURSOR_EDIT_TOOLS.has(block.name)) {
      recordEdit(state, input.path, { added: block.name === 'Write', tool: block.name });
    }
  }
}

function unwrapAntigravityArg(value) {
  if (typeof value !== 'string') return value;
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  return value;
}

function isTruthyAppend(value) {
  const unwrapped = unwrapAntigravityArg(value);
  return unwrapped === true || unwrapped === 'true';
}

function handleAntigravityLine(state, line) {
  if (line.type === 'PLANNER_RESPONSE' && Array.isArray(line.tool_calls)) {
    state.antigravityPending = [];
    line.tool_calls.forEach((toolCall, idx) => {
      const name = toolCall?.name;
      const args = toolCall?.args && typeof toolCall.args === 'object' ? toolCall.args : {};
      const callId = `agy_${line.step_index}_${idx}`;
      if (name === 'run_command') {
        const command = unwrapAntigravityArg(args.CommandLine);
        recordShellCall(state, callId, command);
        state.antigravityPending.push({ kind: 'shell', id: callId });
      } else if (name === 'write_file' || name === 'edit_file') {
        const path = unwrapAntigravityArg(args.Path);
        state.antigravityPending.push({
          kind: 'edit',
          name,
          path,
          append: name === 'write_file' && isTruthyAppend(args.Append),
        });
      } else {
        state.antigravityPending.push({ kind: 'other' });
      }
    });
    return;
  }

  if (line.type === 'GENERIC' && state.antigravityPending.length > 0) {
    const pending = state.antigravityPending.shift();
    const content = String(line.content ?? '');
    if (pending.kind === 'shell') {
      const exitMatch = content.match(/Command exited with code (\d+)\./);
      if (!exitMatch) return;
      const exitCode = Number(exitMatch[1]);
      const marker = 'Command output:\n';
      const markerIdx = content.indexOf(marker);
      const output = markerIdx >= 0 ? content.slice(markerIdx + marker.length) : content;
      const call = state.calls.get(pending.id);
      if (!call || call.kind !== 'shell') return;
      const failed = exitCode !== 0;
      trackShell(state, call.command, failed);
      state.runs.push({
        command: call.command,
        failed,
        exitCode,
        error: failed ? errorLine(output) : '',
        output: failed ? output : '',
      });
    } else if (pending.kind === 'edit') {
      const body = content.replace(/^(?:Created At|Completed At):[^\n]*\n/gm, '').trim();
      // A step that did not run (denied by a hook, failed) has status ERROR
      // and an `error` field; its content reads "Encountered error in step
      // execution: ...", so the leading-word check alone misses it.
      const stepFailed = line.status === 'ERROR' || (typeof line.error === 'string' && line.error !== '');
      if (!stepFailed && !/^(?:Error|Failed|Encountered error)\b/i.test(body)) {
        recordEdit(state, pending.path, { added: pending.name === 'write_file' && !pending.append, tool: pending.name });
      }
    }
  }
}

const COPILOT_SHELL_TOOLS = new Set([...SHELL_TOOLS, 'bash', 'Shell', 'run_in_terminal', 'runInTerminal']);
const COPILOT_CREATE_TOOLS = new Set(['create', 'write', 'Write', 'create_file', 'write_file']);
const COPILOT_EDIT_TOOLS = new Set([
  ...EDIT_TOOLS, ...COPILOT_CREATE_TOOLS, 'edit', 'replace_string_in_file', 'multi_replace_string_in_file',
]);
const COPILOT_EVENT_TYPES = new Set([
  'session.start', 'user.message', 'assistant.message', 'tool.execution_start', 'tool.execution_complete',
]);

function parseCopilotArguments(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || raw.trim() === '') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function copilotTextValue(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    for (const key of ['detailedContent', 'content', 'output', 'message']) {
      if (typeof value[key] === 'string' && value[key] !== '') return value[key];
    }
  }
  return '';
}

function handleCopilotLine(state, line) {
  const data = line.data && typeof line.data === 'object' && !Array.isArray(line.data) ? line.data : line;
  const toolCallId = data.toolCallId ?? line.toolCallId;
  if (typeof toolCallId !== 'string' || toolCallId === '') return;

  if (line.type === 'tool.execution_start') {
    const toolName = data.toolName ?? line.toolName;
    trackRecordTool(state, toolName);
    const rawArgs = data.arguments ?? line.arguments;
    const args = parseCopilotArguments(rawArgs);
    // Copilot CLI's apply_patch passes the patch text itself, not JSON.
    const patched = typeof rawArgs === 'string' ? patchPaths(rawArgs) : [];
    if (patched.length > 0) {
      state.calls.set(toolCallId, { kind: 'edit', name: toolName, paths: patched.map((entry) => entry.path), addedPaths: new Set(patched.filter((entry) => entry.added).map((entry) => entry.path)) });
    } else if (COPILOT_SHELL_TOOLS.has(toolName)) {
      recordShellCall(state, toolCallId, args.command ?? args.cmd ?? args.commandLine);
    } else if (COPILOT_EDIT_TOOLS.has(toolName)) {
      const replacementPaths = Array.isArray(args.replacements)
        ? args.replacements.map((item) => item?.filePath ?? item?.path ?? item?.file_path).filter((p) => typeof p === 'string' && p !== '')
        : [];
      const primaryPath = args.file_path ?? args.path ?? args.filePath ?? args.target_file ?? args.file ?? args.uri;
      const paths = primaryPath ? [primaryPath, ...replacementPaths] : replacementPaths;
      state.calls.set(toolCallId, { kind: 'edit', name: toolName, paths: [...new Set(paths)], added: COPILOT_CREATE_TOOLS.has(toolName) });
    }
    return;
  }

  if (line.type === 'tool.execution_complete') {
    const call = state.calls.get(toolCallId);
    if (!call) return;
    const success = data.success ?? line.success;
    const errorVal = data.error ?? line.error;
    const resultVal = data.result ?? line.result;
    const failed = success === false || Boolean(errorVal);
    if (call.kind === 'shell') {
      const combined = [copilotTextValue(errorVal), copilotTextValue(resultVal)].filter(Boolean).join('\n');
      const exitCode = Number.isInteger(resultVal?.exitCode) ? resultVal.exitCode : null;
      recordShellResult(state, toolCallId, { failed, output: combined, exitCode });
    } else if (call.kind === 'edit' && !failed) {
      for (const path of call.paths) {
        recordEdit(state, path, { added: Boolean(call.added) || Boolean(call.addedPaths?.has(path)), tool: call.name });
      }
    }
  }
}

// A failed run that says something about the project and names what failed.
function isRealFailure(run) {
  return run.failed && run.error !== '' && isSingleCommand(run.command) && !isBenignRun(run);
}

// The failure keys whose last run in `runs` passed.
export function passedCommands(runs) {
  const last = new Map(runs.map((run) => [normalizeFailureCommand(run.command), run.failed]));
  return [...last].filter(([, failed]) => !failed).map(([key]) => key);
}

// Failures that may be worth a candidate, grouped by normalized command
// (session-failures.mjs): not benign (no-match probes, harness refusals, cut
// off waits), with some output beyond the exit code, and never followed by a
// run of the same command that succeeded. `count` is how many times the
// command failed in this session; whether that is enough is decided where
// the earlier sessions are known (hooks.mjs).
export function lastingFailures(runs) {
  const groups = new Map();
  for (const run of runs) {
    const key = normalizeFailureCommand(run.command);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(run);
  }
  const failures = [];
  for (const [key, group] of groups) {
    if (!group.at(-1).failed) continue;
    const real = group.filter(isRealFailure);
    if (real.length === 0) continue;
    failures.push({ command: oneLine(real.at(-1).command, TRANSCRIPT_LIMITS.command), error: real.at(-1).error, key, count: real.length });
  }
  return failures.slice(-TRANSCRIPT_LIMITS.failures);
}

function uniqueTail(values, limit) {
  const unique = [...new Set(values)];
  return unique.slice(Math.max(0, unique.length - limit));
}

// Parses transcript text. `root` makes edited paths root-relative. Returns
// { format, lines, skipped, commands, files, scripts, failures }; lists are
// deduplicated and bounded (most recent kept).
// Claude marks a subagent's lines `isSidechain`, in the subagent's own file too: they are skipped unless
// `includeSidechain` says that the file is the subagent's.
export function parseTranscript(text, { root = null, includeSidechain = false } = {}) {
  const state = createState(root, includeSidechain);
  let claude = 0;
  let codex = 0;
  let antigravity = 0;
  let cursor = 0;
  let copilot = 0;

  for (const raw of String(text ?? '').split(/\r?\n/)) {
    if (raw.trim() === '') continue;
    state.lines += 1;
    let line;
    try {
      line = JSON.parse(raw);
    } catch {
      state.skipped += 1;
      continue;
    }
    if (line === null || typeof line !== 'object') {
      state.skipped += 1;
    } else if (line.type === 'response_item' && line.payload && typeof line.payload === 'object') {
      codex += 1;
      handleCodexLine(state, line.payload);
    } else if (line.type === 'event_msg' && line.payload?.type === 'item_completed') {
      codex += 1;
      handleCodexItem(state, line.payload.item);
    } else if (typeof line.step_index === 'number' && typeof line.type === 'string') {
      antigravity += 1;
      handleAntigravityLine(state, line);
    } else if (COPILOT_EVENT_TYPES.has(line.type)) {
      copilot += 1;
      handleCopilotLine(state, line);
    } else if (line.type === 'assistant' || line.type === 'user') {
      claude += 1;
      handleClaudeLine(state, line);
    } else if (line.type === undefined && (line.role === 'assistant' || line.role === 'user')) {
      cursor += 1;
      handleCursorLine(state, line);
    }
  }

  mergeCodexItems(state);
  let format = 'unknown';
  const top = Math.max(claude, codex, antigravity, cursor, copilot);
  if (top > 0) {
    if (copilot === top && copilot > claude && copilot > codex && copilot > antigravity && copilot > cursor) format = 'copilot';
    else if (cursor === top && cursor > claude && cursor > codex && cursor > antigravity) format = 'cursor';
    else if (antigravity === top && antigravity > claude && antigravity > codex) format = 'antigravity';
    else format = claude >= codex ? 'claude' : 'codex';
  }
  return {
    format,
    lines: state.lines,
    skipped: state.skipped,
    commands: uniqueTail(state.commands.map((command) => oneLine(command, 2000)), TRANSCRIPT_LIMITS.commands),
    files: uniqueTail(state.files, TRANSCRIPT_LIMITS.files),
    scripts: uniqueTail(state.scripts, TRANSCRIPT_LIMITS.scripts),
    failures: lastingFailures(state.runs),
    passed: passedCommands(state.runs),
    resolved: resolvedFailures(state.runs, state.files),
    material: materialSummary(state.material),
  };
}

// Failure -> fix pairs: a command that failed and later passed (same
// whitespace-normalized text) with at least one file edit in between. The
// failure must be a real one of a single command, else the pair would name a
// cause nobody saw. Pure
// and deterministic; at most 5 pairs, each with at most 5 changed files.
// Needs the whole transcript, so callers parse in full (session-capture.mjs).
export function resolvedFailures(runs, files, limit = 5) {
  const out = [];
  const done = new Set();
  runs.forEach((run, index) => {
    if (!isRealFailure(run)) return;
    const key = run.command.replace(/\s+/g, ' ').trim();
    if (done.has(key)) return;
    const fix = runs.slice(index + 1).find((later) => !later.failed && later.command.replace(/\s+/g, ' ').trim() === key);
    // Runs from formats that do not track edit order carry no editCount.
    if (!fix || !Number.isInteger(run.editCount) || !Number.isInteger(fix.editCount)) return;
    const changed = [...new Set(files.slice(run.editCount, fix.editCount))];
    if (changed.length === 0) return;
    done.add(key);
    out.push({ command: key, error: run.error, files: changed.slice(0, 5) });
  });
  return out.slice(-limit);
}

// Session-close input for a parsed transcript. New scripts are written as a
// session summary (`## Artifacts`) so the sessions importer's parser turns them
// into candidates that cite `<ref>:<line>`. Commands and edited files are
// context only: they let candidates cite the commands and changed files they
// name. Failures are not here: only recurring ones become candidates, and
// that needs the earlier sessions (hooks.mjs, session-failures.mjs).
export function sessionCloseInputFromTranscript(parsed) {
  const lines = [];
  if (parsed.scripts.length > 0) {
    lines.push('## Artifacts', ...parsed.scripts.map((path) => `- New script added during an agent session: ${path}`), '');
  }
  const input = {};
  if (lines.length > 0) input.summary = lines.join('\n');
  if (parsed.commands.length > 0) input.commands = parsed.commands;
  if (parsed.files.length > 0) input.changed = parsed.files;
  return input;
}
