// Installs, removes, and reports the harness and git hooks that run
// `mnema hook <event>` (see hooks.mjs).
//
// Targets:
// - `claude`: merges SessionStart, UserPromptSubmit, PreToolUse (Bash, edits,
//   and the Read, Grep, and Glob reads the docs-access check needs), Stop,
//   SessionEnd, and PreCompact entries into `<root>/.claude/settings.json`.
// - `codex`: installs lifecycle hooks in `<root>/.codex/hooks.json` or
//   $CODEX_HOME/hooks.json. Stop captures each turn and SessionEnd checkpoints
//   closing transcript additions with a 3-second cap. Codex reviews both sources.
// - `git`: a `post-commit` hook that imports each commit as a candidate.
// - `pre-commit`: a git `pre-commit` hook that guards the staged paths.
//
// Ownership: an entry is ours when its command mentions `MNEMA_BIN` and
// runs `hook <event>`. JSON merges keep every other key, group, and hook in
// place and only add, update, or (on uninstall) remove our own entries. A file
// is rewritten only when its parsed content changes, so a re-run is
// byte-stable. Invalid JSON is never overwritten; it is reported as skipped.
// Git hooks go to `git rev-parse --git-path hooks`, which honours
// `core.hooksPath`. An existing hook that is not ours is renamed to
// `<name>.mnema-chained` and run first by ours; uninstall renames it back.
//
// Harness hook commands find the CLI by a chain, so a committed
// `.claude/settings.json` works on every teammate's machine:
//   1. `node "$MNEMA_BIN"` when that file exists (per-machine override);
//   2. the per-clone pin `<git common dir>/mnema-bin` (node on the path
//      it names; keeps a pinned project on its checkout, linked worktrees
//      included). Nothing in the working tree is ever executed;
//   3. `mnema` on PATH;
//   4. `$HOME/.agents/bin/mnema` (the shim the installer writes);
//   5. user-level only (`~/.claude/settings.json`, never committed): node on
//      this workspace's `scripts/mnema.mjs`, baked in at install time.
// No absolute path goes into a project file. With nothing found, SessionStart
// in a memory project prints one visible line (MISSING_CLI_NOTICE) and every
// other event exits 0 silently, so a missing CLI never breaks the harness.
// Git hooks live in `.git/hooks` (never committed) and keep the baked
// `${MNEMA_BIN:-<absolute path>}` form.
//
// Install also writes `.mnema/bin/mnema`, a small shim, so people can run
// memory commands in this project without an `mnema` on PATH (pilot bug
// B10). It is per clone and ignored by its own `.mnema/bin/.gitignore`; hooks
// and the merge driver never run it (a repository could force-commit one),
// and agents are pointed at it only when it matches the pin byte for byte.
//
// Team files: every memory project gets a committed `.mnema/.gitignore`
// for machine-local files, a `.mnema/*.jsonl merge=mnema-ledger` line in the
// project `.gitattributes`, and a repo-local `merge.mnema-ledger` driver that runs
// `mnema merge-driver` (ensureTeamFiles). init (through ensureShim, which
// store.mjs calls on every write), `hooks install`, and SessionStart add them
// idempotently, so existing projects pick them up with no manual step.
import { execFile as execFileCallback } from 'node:child_process';
import { accessSync, constants as fsConstants, realpathSync } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFile } from './atomic-file.mjs';
import { resolveFor } from './platform-path.mjs';
import { hasExplicitCli, resolveBrand, resolveBrandForEnv, resolveStoreLayout, resolveUserHome } from './layout.mjs';
import { promisify } from 'node:util';

const execFile = promisify(execFileCallback);
const MODULE_BRAND = resolveBrand(process.env);
const BRAND = MODULE_BRAND;

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function resolveHarnessHome(env = process.env, explicitHome) {
  if (nonEmpty(explicitHome)) return explicitHome;
  if (nonEmpty(env?.AW_HOME)) return env.AW_HOME;
  if (nonEmpty(env?.HOME)) return env.HOME;
  if (nonEmpty(env?.USERPROFILE)) return env.USERPROFILE;
  return homedir();
}

export const HOOK_TARGETS = Object.freeze(['claude', 'codex', 'cursor', 'copilot', 'antigravity', 'opencode', 'git', 'pre-commit']);
export const DEFAULT_HOOK_TARGETS = Object.freeze(['claude', 'git']);
export const CLAUDE_SETTINGS_PATH = '.claude/settings.json';
export const CODEX_HOOKS_PATH = '.codex/hooks.json';
export const CURSOR_HOOKS_PATH = '.cursor/hooks.json';
export const CURSOR_MCP_PATH = '.cursor/mcp.json';
export const CURSOR_RULE_PATH = BRAND.cursorRulePath;
export const COPILOT_HOOKS_PATH = '.github/hooks/aw-hooks.json';
export const ANTIGRAVITY_HOOKS_PATH = '.agents/hooks.json';
export const ANTIGRAVITY_HOOK_BUNDLE = BRAND.antigravityHookBundle;
export const OPENCODE_PLUGIN_DIR_NAME = BRAND.opencodePluginDirName;
export const OPENCODE_HOOKS_PATH = BRAND.opencodeHooksPath;
export const OPENCODE_USER_HOOK_MARKER = BRAND.opencodeUserHookMarker;
export const OPENCODE_PROJECT_HOOK_MARKER = BRAND.opencodeProjectHookMarker;
export const CHAINED_SUFFIX = BRAND.chainedSuffix;
export const GIT_HOOK_MARKER = BRAND.gitHookMarker;
export const SHIM_PATH = BRAND.shimPath;
const SHIM_MARKER = BRAND.shimMarker;
const CODEX_USER_HOOK_MARKER = BRAND.codexUserHookMarker;
const ANTIGRAVITY_USER_HOOK_MARKER = BRAND.antigravityUserHookMarker;
const CURSOR_USER_HOOK_MARKER = BRAND.cursorUserHookMarker;
const COPILOT_USER_HOOK_MARKER = BRAND.copilotUserHookMarker;

// Default CLI path: bin/mnema.mjs (or scripts/aw-memory.mjs when shimmed).
export const DEFAULT_MEMORY_BIN = BRAND.defaultMemoryBin ?? fileURLToPath(new URL('../../bin/mnema.mjs', import.meta.url));
export const DEFAULT_MCP_BIN = BRAND.defaultMcpBin ?? fileURLToPath(new URL('../../bin/mnema-mcp.mjs', import.meta.url));

// Harness hook entries: event, matcher (null for none), hook event, timeout (s).
const CLAUDE_ENTRIES = Object.freeze([
  ['SessionStart', null, 'session-start', 10],
  ['UserPromptSubmit', null, 'user-prompt-submit', 10],
  ['PreToolUse', 'Bash|Edit|Write|MultiEdit|NotebookEdit|Read|Grep|Glob', 'pre-tool-use', 10],
  ['Stop', null, 'stop', 30],
  ['SessionEnd', null, 'session-end', 30],
  ['PreCompact', 'manual|auto', 'pre-compact', 30],
  ['SubagentStart', null, 'subagent-start', 10],
  ['SubagentStop', null, 'subagent-stop', 10],
]);
const CODEX_ENTRIES = Object.freeze([
  ['SessionStart', 'startup|resume|clear|compact|fork', 'session-start', 10],
  ['UserPromptSubmit', null, 'user-prompt-submit', 10],
  ['PreToolUse', 'Bash|apply_patch|Edit|Write|Read|Grep|Glob|exec_command|shell|local_shell', 'pre-tool-use', 10],
  ['Stop', null, 'stop', 30],
  ['PreCompact', 'manual|auto', 'pre-compact', 30],
  ['SubagentStart', null, 'subagent-start', 10],
  ['SubagentStop', null, 'subagent-stop', 10],
  ['SessionEnd', null, 'session-end', 3],
]);
const CODEX_USER_ENTRIES = CODEX_ENTRIES;
const CURSOR_ENTRIES = Object.freeze([
  ['sessionStart', null, 'session-start', 10],
  ['beforeSubmitPrompt', null, 'user-prompt-submit', 10],
  ['preToolUse', 'Shell|Write|Edit|StrReplace|MultiEdit|EditNotebook|Read|Grep|Glob|Delete|ApplyPatch|apply_patch', 'pre-tool-use', 10],
  ['preCompact', null, 'pre-compact', 30],
  ['stop', null, 'stop', 30],
  // cursor-agent -p (headless, as a swarm worker) fires sessionEnd but never
  // stop (checked live on 2026.12.10), so capture also runs at session end.
  ['sessionEnd', null, 'session-end', 30],
]);
const COPILOT_ENTRIES = Object.freeze([
  ['sessionStart', null, 'session-start', 10],
  ['userPromptSubmitted', null, 'user-prompt-submit', 10],
  ['preToolUse', null, 'pre-tool-use', 10],
  ['postToolUse', null, 'post-tool-use', 10],
  ['agentStop', null, 'stop', 30],
  ['sessionEnd', null, 'session-end', 30],
  // Claude Code names, which Copilot CLI accepts (`copilot help hooks`).
  ['SubagentStart', null, 'subagent-start', 10],
  ['SubagentStop', null, 'subagent-stop', 10],
  ['PreCompact', null, 'pre-compact', 30],
]);
const ANTIGRAVITY_ENTRIES = Object.freeze([
  ['SessionStart', null, 'session-start', 10],
  ['PreInvocation', null, 'user-prompt-submit', 10],
  ['PreToolUse', 'run_command|edit_file|write_file|read_file|view_file|grep_search|find_by_name|write_to_file|replace_file_content|multi_replace_file_content', 'pre-tool-use', 10],
  ['PostInvocation', null, 'post-invocation', 10],
  ['Stop', null, 'stop', 30],
]);
const OPENCODE_ENTRIES = Object.freeze([
  ['session-start', null, 'session-start', 10],
  ['user-prompt-submit', null, 'user-prompt-submit', 10],
  ['pre-tool-use', null, 'pre-tool-use', 10],
  ['pre-compact', null, 'pre-compact', 30],
  ['stop', null, 'stop', 30],
]);
const GIT_HOOKS = Object.freeze({ git: 'post-commit', 'pre-commit': 'pre-commit' });
// Scripts each git target writes. `git` also writes post-merge (it runs the
// hook runner's `post-merge` event); status and doctor keep reading GIT_HOOKS.
const GIT_HOOK_SCRIPTS = Object.freeze({ git: ['post-commit', 'post-merge'], 'pre-commit': ['pre-commit'] });
export const TRACKED_HOOKSPATH_REASON = 'tracked core.hooksPath';

function diagnostic(code, path, message) {
  return { code, path, message };
}

// `"${MNEMA_BIN:-<bin>}"` (or `"${AW_MEMORY_BIN:-<bin>}"`) as one double-quoted shell word. Inside the
// quotes `\`, `"`, `$`, backquote, and `}` (which would end the expansion) are
// escaped with a backslash.
export function binShellWord(bin = DEFAULT_MEMORY_BIN, env = process.env) {
  const envVar = resolveBrandForEnv(env, MODULE_BRAND).binEnvVar;
  return `"\${${envVar}:-${escapeInQuotes(bin)}}"`;
}

function escapeInQuotes(text) {
  return String(text).replace(/[\\"$`}]/g, (char) => `\\${char}`);
}

const BIN_PATTERN = /\$\{(?:MNEMA_BIN|AW_MEMORY_BIN):-((?:[^}"\\]|\\.)*)\}/;
// The install-time path in a user-level hook command: `b="<path>"`.
const BAKED_PATTERN = /\bb="((?:[^"\\]|\\.)*)"/;

// The fallback path inside a command or script we wrote, unescaped; null
// when it names none (a project-level command).
function fallbackBin(text) {
  for (const pattern of [BIN_PATTERN, BAKED_PATTERN]) {
    const match = String(text).match(pattern);
    if (match && match[1] !== '') return match[1].replace(/\\(.)/g, '$1');
  }
  return null;
}

export const MISSING_CLI_NOTICE = BRAND.missingCliNotice;

// One line of SessionStart JSON: `systemMessage` shows it to the user, the
// additionalContext tells the agent. Single quotes never occur in it, so it
// can sit inside a single-quoted shell word.
function missingCliJson(brand = BRAND) {
  return JSON.stringify({ systemMessage: brand.missingCliNotice, hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: brand.missingCliNotice } });
}

const PROJECT_DIR = '${CLAUDE_PROJECT_DIR:-$PWD}';

// The per-clone pin: `<git common dir>/<pinFilename>` holds the absolute
// path of the CLI this clone runs (one line). It lives inside `.git`, so a
// repository can never ship one, and a linked worktree shares its main
// checkout's. Hooks and the merge driver read it; they never execute a file
// from the working tree (a force-committed shim is ignored).
export const PIN_FILENAME = BRAND.pinFilename;

// Sets `g` to the git common dir of `dir` (empty outside git). A plain
// checkout needs no process; a worktree or subdirectory asks git once.
function gitDirLookup(dir) {
  return `if [ -d "${dir}/.git" ]; then g="${dir}/.git"; else g=$(git -C "${dir}" rev-parse --path-format=absolute --git-common-dir 2>/dev/null); fi`;
}

// The resolution chain as `if ... fi`, leaving the CLI in "$@" (needs `g`
// from gitDirLookup): binEnvVar (only when its file exists), then the
// pin (node on the path it names, when that file exists), then `cli`
// on PATH, then ~/.agents/bin/<cli>, then `fallback` (an `elif`, or
// null). `missing` is the `else` body.
function resolveChain({ fallback = null, missing = 'exit 0', brand = BRAND } = {}) {
  return [
    `p=; if [ -n "\${${brand.binEnvVar}:-}" ] && [ -f "$${brand.binEnvVar}" ]; then set -- node "$${brand.binEnvVar}"`,
    `elif [ -n "$g" ] && [ -f "$g/${brand.pinFilename}" ] && { read -r p < "$g/${brand.pinFilename}" || [ -n "$p" ]; } && [ -f "$p" ]; then set -- node "$p"`,
    `elif command -v ${brand.cli} >/dev/null 2>&1; then set -- ${brand.cli}`,
    `elif [ -x "$HOME/.agents/bin/${brand.cli}" ]; then set -- "$HOME/.agents/bin/${brand.cli}"`,
    ...(fallback ? [fallback] : []),
    `else ${missing}`,
    'fi',
  ].join('; ');
}

function userGateFor(brand = BRAND) {
  return brand.isAw
    ? 'd="${CLAUDE_PROJECT_DIR:-$PWD}"; if [ ! -d "$d/.aw/memory" ] && [ ! -d "$d/.mnema" ]; then r=$(git -C "$d" rev-parse --show-toplevel 2>/dev/null || printf \'%s\' "$d"); c=$(git -C "$d" rev-parse --path-format=absolute --git-common-dir 2>/dev/null); [ -d "$r/.aw/memory" ] || [ -d "${c%/.git}/.aw/memory" ] || [ -d "$r/.mnema" ] || [ -d "${c%/.git}/.mnema" ] || exit 0; fi'
    : 'd="${CLAUDE_PROJECT_DIR:-$PWD}"; if [ ! -d "$d/.mnema" ] && [ ! -d "$d/.aw/memory" ]; then r=$(git -C "$d" rev-parse --show-toplevel 2>/dev/null || printf \'%s\' "$d"); c=$(git -C "$d" rev-parse --path-format=absolute --git-common-dir 2>/dev/null); [ -d "$r/.mnema" ] || [ -d "${c%/.git}/.mnema" ] || [ -d "$r/.aw/memory" ] || [ -d "${c%/.git}/.aw/memory" ] || exit 0; fi';
}

function sessionStartUserGateFor(brand = BRAND) {
  return brand.isAw
    ? 'd="${CLAUDE_PROJECT_DIR:-$PWD}"; d="${d%/}"; d="${d%/}"; d="${d:-/}"; t="${TMPDIR:-}"; t="${t%/}"; t="${t%/}"; h="${HOME:-/__aw_no_home__}"; h="${h%/}"; h="${h%/}"; case "$d" in /|/Users|/home|/var|/etc|/opt|/usr|/bin|/sbin|/Applications|/Applications/*|/System|/System/*|/Library|/Library/*|"$h"|"$h"/.cache|"$h"/.cache/*|"$h"/.npm|"$h"/.npm/*|"$h"/.cargo|"$h"/.cargo/*|*/node_modules|*/node_modules/*|*tor_vm/shared*|*tor-vm/shared*|*tor_vm/vm-docs*|*tor-vm/vm-docs*|/Users/Shared/torvm-handoff*|/Users/vault*|*.utm|*.utm/*|/tmp|/private/tmp|/var/tmp|/private/var/tmp|/var/folders|/private/var/folders) exit 0 ;; esac; [ -n "$t" ] && [ "$d" = "$t" ] && exit 0; case "$d" in /tmp/*|/private/tmp/*|/var/tmp/*|/private/var/tmp/*|/var/folders/*|/private/var/folders/*) _tmp=1 ;; *) _tmp=0; [ -n "$t" ] && case "$d" in "$t"/*) _tmp=1 ;; esac ;; esac; if [ "$_tmp" -eq 1 ] && [ "${AW_MEMORY_AUTO_INIT_ALLOW_TMP:-}" != "1" ] && [ ! -d "$d/.aw/memory" ] && [ ! -d "$d/.mnema" ]; then r=$(git -C "$d" rev-parse --show-toplevel 2>/dev/null || printf \'%s\' "$d"); c=$(git -C "$d" rev-parse --path-format=absolute --git-common-dir 2>/dev/null); [ -d "$r/.aw/memory" ] || [ -d "${c%/.git}/.aw/memory" ] || [ -d "$r/.mnema" ] || [ -d "${c%/.git}/.mnema" ] || exit 0; fi'
    : 'd="${CLAUDE_PROJECT_DIR:-$PWD}"; d="${d%/}"; d="${d%/}"; d="${d:-/}"; t="${TMPDIR:-}"; t="${t%/}"; t="${t%/}"; h="${HOME:-/__mnema_no_home__}"; h="${h%/}"; h="${h%/}"; case "$d" in /|/Users|/home|/var|/etc|/opt|/usr|/bin|/sbin|/Applications|/Applications/*|/System|/System/*|/Library|/Library/*|"$h"|"$h"/.cache|"$h"/.cache/*|"$h"/.npm|"$h"/.npm/*|"$h"/.cargo|"$h"/.cargo/*|*/node_modules|*/node_modules/*|*tor_vm/shared*|*tor-vm/shared*|*tor_vm/vm-docs*|*tor-vm/vm-docs*|/Users/Shared/torvm-handoff*|/Users/vault*|*.utm|*.utm/*|/tmp|/private/tmp|/var/tmp|/private/var/tmp|/var/folders|/private/var/folders) exit 0 ;; esac; [ -n "$t" ] && [ "$d" = "$t" ] && exit 0; case "$d" in /tmp/*|/private/tmp/*|/var/tmp/*|/private/var/tmp/*|/var/folders/*|/private/var/folders/*) _tmp=1 ;; *) _tmp=0; [ -n "$t" ] && case "$d" in "$t"/*) _tmp=1 ;; esac ;; esac; if [ "$_tmp" -eq 1 ] && [ "${MNEMA_AUTO_INIT_ALLOW_TMP:-}" != "1" ] && [ "${AW_MEMORY_AUTO_INIT_ALLOW_TMP:-}" != "1" ] && [ ! -d "$d/.mnema" ] && [ ! -d "$d/.aw/memory" ]; then r=$(git -C "$d" rev-parse --show-toplevel 2>/dev/null || printf \'%s\' "$d"); c=$(git -C "$d" rev-parse --path-format=absolute --git-common-dir 2>/dev/null); [ -d "$r/.mnema" ] || [ -d "${c%/.git}/.mnema" ] || [ -d "$r/.aw/memory" ] || [ -d "${c%/.git}/.aw/memory" ] || exit 0; fi';
}

// The command a harness runs for one hook event. Project-level commands
// (`gate: false`) are committed, so they name no path on this machine;
// user-level commands (`gate: true`) end the chain at `bin`, baked in at
// install time.
export function hookCommand(event, bin = DEFAULT_MEMORY_BIN, { gate = false, extraArgs = '', env = process.env } = {}) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const fallback = gate ? `elif b="${escapeInQuotes(bin)}"; [ -f "$b" ]; then set -- node "$b"` : null;
  // The user gate already proved memory exists; a project command checks.
  let missing = 'exit 0';
  if (event === 'session-start') {
    const hasMemory = gate
      ? (brand.isAw ? '([ -d "$d/.aw/memory" ] || [ -d "$d/.mnema" ]) && ' : '([ -d "$d/.mnema" ] || [ -d "$d/.aw/memory" ]) && ')
      : (brand.isAw ? `([ -d "${PROJECT_DIR}/.aw/memory" ] || [ -d "${PROJECT_DIR}/.mnema" ]) && ` : `[ -d "${PROJECT_DIR}/.mnema" ] && `);
    missing = `${hasMemory}printf '%s\\n' '${missingCliJson(brand)}'; exit 0`;
  }
  const dir = gate ? '$d' : PROJECT_DIR;
  const gatePrefix = gate ? `${event === 'session-start' ? sessionStartUserGateFor(brand) : userGateFor(brand)}; ` : '';
  return `${gatePrefix}${gitDirLookup(dir)}; ${resolveChain({ fallback, missing, brand })}; exec "$@" hook ${event}${extraArgs}`;
}

export const USER_GATE = userGateFor(BRAND);

export const SESSION_START_USER_GATE = sessionStartUserGateFor(BRAND);

// The user-level Claude settings file; MNEMA_USER_SETTINGS / AW_USER_SETTINGS overrides it (tests).
export function userSettingsPath(env = process.env, home) {
  const baseHome = resolveHarnessHome(env, home);
  return env.MNEMA_USER_SETTINGS || env.AW_USER_SETTINGS || join(baseHome, '.claude', 'settings.json');
}

export function codexUserSettingsPath(env = process.env, home) {
  const customSettings = nonEmpty(env.MNEMA_CODEX_USER_SETTINGS)
    ? env.MNEMA_CODEX_USER_SETTINGS
    : (nonEmpty(env.AW_CODEX_USER_SETTINGS) ? env.AW_CODEX_USER_SETTINGS : null);
  if (customSettings) return resolve(process.cwd(), customSettings);
  const baseHome = resolveHarnessHome(env, home);
  const codexHome = nonEmpty(env.CODEX_HOME) ? env.CODEX_HOME : null;
  return join(codexHome || join(baseHome, '.codex'), 'hooks.json');
}

export function cursorUserSettingsPath(env = process.env, home) {
  const customSettings = nonEmpty(env.MNEMA_CURSOR_USER_SETTINGS)
    ? env.MNEMA_CURSOR_USER_SETTINGS
    : (nonEmpty(env.AW_CURSOR_USER_SETTINGS)
      ? env.AW_CURSOR_USER_SETTINGS
      : (nonEmpty(env.CURSOR_HOOKS_PATH) ? env.CURSOR_HOOKS_PATH : null));
  if (customSettings) return resolve(process.cwd(), customSettings);
  const baseHome = resolveHarnessHome(env, home);
  return join(baseHome, '.cursor', 'hooks.json');
}

export function copilotUserSettingsPath(env = process.env, home) {
  const customSettings = nonEmpty(env.MNEMA_COPILOT_USER_SETTINGS)
    ? env.MNEMA_COPILOT_USER_SETTINGS
    : (nonEmpty(env.AW_COPILOT_USER_SETTINGS)
      ? env.AW_COPILOT_USER_SETTINGS
      : (nonEmpty(env.COPILOT_HOOKS_PATH) ? env.COPILOT_HOOKS_PATH : null));
  if (customSettings) return resolve(process.cwd(), customSettings);
  const baseHome = resolveHarnessHome(env, home);
  return join(baseHome, '.copilot', 'hooks', 'aw-hooks.json');
}

export function antigravityUserSettingsPath(env = process.env, home) {
  const customSettings = nonEmpty(env.MNEMA_ANTIGRAVITY_USER_SETTINGS)
    ? env.MNEMA_ANTIGRAVITY_USER_SETTINGS
    : (nonEmpty(env.AW_ANTIGRAVITY_USER_SETTINGS) ? env.AW_ANTIGRAVITY_USER_SETTINGS : null);
  if (customSettings) return resolve(process.cwd(), customSettings);
  const custom = nonEmpty(env.GEMINI_CONFIG_DIR) ? resolve(process.cwd(), env.GEMINI_CONFIG_DIR) : null;
  const baseHome = resolveUserHome(env, home);
  const base = custom ?? join(baseHome, '.gemini', 'config');
  return join(base, 'hooks.json');
}

export function opencodeUserConfigDir(env = process.env, home) {
  const custom = nonEmpty(env.MNEMA_OPENCODE_CONFIG_DIR)
    ? env.MNEMA_OPENCODE_CONFIG_DIR
    : (nonEmpty(env.AW_OPENCODE_CONFIG_DIR)
      ? env.AW_OPENCODE_CONFIG_DIR
      : (nonEmpty(env.OPENCODE_CONFIG_DIR) ? env.OPENCODE_CONFIG_DIR : null));
  if (custom) return resolve(process.cwd(), custom);
  if (nonEmpty(home)) return join(home, '.config', 'opencode');
  const customHome = nonEmpty(env.AW_HOME) ? env.AW_HOME : null;
  const osHome = nonEmpty(env.HOME) ? env.HOME : (nonEmpty(env.USERPROFILE) ? env.USERPROFILE : null);
  if (customHome && (!osHome || customHome !== osHome)) {
    return join(customHome, '.config', 'opencode');
  }
  const baseHome = osHome || homedir();
  const xdgConfig = nonEmpty(env.XDG_CONFIG_HOME)
    ? resolve(process.cwd(), env.XDG_CONFIG_HOME)
    : join(baseHome, '.config');
  return join(xdgConfig, 'opencode');
}

export function opencodeUserPluginDir(env = process.env, home) {
  return join(opencodeUserConfigDir(env, home), 'plugins', resolveBrandForEnv(env, MODULE_BRAND).opencodePluginDirName);
}

export function isMnemaHookCommand(command) {
  return typeof command === 'string'
    && (command.includes('MNEMA_BIN') || command.includes('AW_MEMORY_BIN'))
    && /\bhook [a-z-]+\b/.test(command);
}
export const isAwHookCommand = isMnemaHookCommand;

// Extracts the baked CLI path from a codex/cursor/antigravity user-level hook command.
function userHookCommandBin(command) {
  if (typeof command !== 'string') return null;
  const unixMatch = command.match(/(?:^|;\s*)(?:if )?\[ -f '((?:[^']|'"'"')*)' \]/);
  if (unixMatch) return unixMatch[1].replaceAll(`'"'"'`, "'");
  const winMatch = command.match(/^if exist "[^"]*" \(if exist "([^"]*)"/);
  if (winMatch) return winMatch[1];
  const psMatch = command.match(/Test-Path -LiteralPath '((?:[^']|'')*)' -PathType Leaf/);
  if (psMatch) return psMatch[1].replaceAll("''", "'");
  return null;
}

// The path a hook command falls back to, or null when it is not ours.
export function hookCommandBin(commandOrHook) {
  const command = typeof commandOrHook === 'string'
    ? commandOrHook
    : (process.platform === 'win32'
      ? (commandOrHook?.powershell ?? commandOrHook?.commandWindows ?? commandOrHook?.bash ?? commandOrHook?.command)
      : (commandOrHook?.bash ?? commandOrHook?.command ?? commandOrHook?.powershell));
  return isMnemaHookCommand(command) ? fallbackBin(command) : userHookCommandBin(command);
}

// ---------------------------------------------------------------------------
// Options

export function normalizeHookTargets(value) {
  if (value === undefined || value === null) return { ok: true, targets: [...DEFAULT_HOOK_TARGETS] };
  const list = (Array.isArray(value) ? value : String(value).split(',')).map((item) => String(item).trim()).filter(Boolean);
  const named = list.filter((item) => item !== 'none');
  const unknown = named.filter((item) => !HOOK_TARGETS.includes(item));
  if (list.length === 0 || unknown.length > 0 || (list.includes('none') && named.length > 0)) {
    return { ok: false, diagnostics: [diagnostic('hooks.target', 'hooks', `must be none or a list of: ${HOOK_TARGETS.join(', ')}`)] };
  }
  return { ok: true, targets: HOOK_TARGETS.filter((target) => named.includes(target)) };
}

// ---------------------------------------------------------------------------
// JSON settings (Claude Code settings.json, Codex hooks.json)

async function readJsonObject(path) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { exists: false, value: {} };
    throw error;
  }
  try {
    const value = JSON.parse(text);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return { exists: true, invalid: 'not a JSON object' };
    return { exists: true, value };
  } catch (error) {
    return { exists: true, invalid: `invalid JSON (${error.message})` };
  }
}

function hookEntry(event, timeout, bin, gate = false, env = process.env) {
  return { type: 'command', command: hookCommand(event, bin, { gate, env }), timeout };
}

// Removes our hooks from every group of one event and drops a group only when
// removing ours left it empty.
function withoutOurHooks(groups, ownsCommand) {
  return groups.flatMap((group) => {
    if (!Array.isArray(group?.hooks)) return [group];
    const hooks = group.hooks.filter((hook) => !ownsCommand(hook?.command));
    if (hooks.length === group.hooks.length) return [group];
    return hooks.length > 0 ? [{ ...group, hooks }] : [];
  });
}

// Pure: settings with our entries added or updated. Our hook stays in the
// group it is already in; otherwise a new group is appended after the user's.
export function mergeHookSettings(settings, entries, bin, { gate = false, ownsCommand = isMnemaHookCommand, buildEntry = hookEntry, env = process.env } = {}) {
  const next = structuredClone(settings);
  if (next.hooks === undefined) next.hooks = {};
  if (next.hooks === null || typeof next.hooks !== 'object' || Array.isArray(next.hooks)) {
    throw new TypeError('"hooks" is not an object');
  }
  for (const [eventName, matcher, event, timeout] of entries) {
    const groups = Array.isArray(next.hooks[eventName]) ? next.hooks[eventName] : [];
    if (next.hooks[eventName] !== undefined && !Array.isArray(next.hooks[eventName])) {
      throw new TypeError(`"hooks.${eventName}" is not an array`);
    }
    const wanted = buildEntry(event, timeout, bin, gate, env);
    const ownsEvent = (hook) => ownsCommand(hook?.command) && hook.command.includes(`hook ${event}`);
    const owner = groups.find((group) => Array.isArray(group?.hooks) && group.hooks.some(ownsEvent));
    if (owner) {
      owner.hooks = owner.hooks.map((hook) => (ownsEvent(hook) ? { ...hook, ...wanted } : hook));
      // A group we share with user hooks keeps its matcher.
      if (owner.hooks.every((hook) => ownsCommand(hook?.command))) {
        if (matcher === null) delete owner.matcher;
        else owner.matcher = matcher;
      }
    } else {
      groups.push(matcher === null ? { hooks: [wanted] } : { matcher, hooks: [wanted] });
    }
    next.hooks[eventName] = groups;
  }
  return next;
}

// Pure: settings with our entries removed; empty events and `hooks` dropped.
export function removeHookSettings(settings, ownsCommand = isMnemaHookCommand) {
  const next = structuredClone(settings);
  if (!next.hooks || typeof next.hooks !== 'object' || Array.isArray(next.hooks)) return next;
  for (const [eventName, groups] of Object.entries(next.hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept = withoutOurHooks(groups, ownsCommand);
    if (kept.length === 0) delete next.hooks[eventName];
    else next.hooks[eventName] = kept;
  }
  if (Object.keys(next.hooks).length === 0) delete next.hooks;
  return next;
}

function renderJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function applyJsonTarget(root, target, relativePath, entries, { action, bin, dryRun, buildEntry = hookEntry, env = process.env }) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const path = join(root, relativePath);
  const current = await readJsonObject(path);
  if (current.invalid) {
    return { target, path: relativePath, result: 'skipped', reason: `${current.invalid}; fix it or add the hooks by hand` };
  }
  if (action === 'uninstall' && !current.exists) return { target, path: relativePath, result: 'unchanged', reason: 'not installed' };

  let next;
  try {
    next = action === 'install' ? mergeHookSettings(current.value, entries, bin, { buildEntry, env }) : removeHookSettings(current.value);
  } catch (error) {
    return { target, path: relativePath, result: 'skipped', reason: `${error.message}; fix it or add the hooks by hand` };
  }
  if (JSON.stringify(next) === JSON.stringify(current.value)) {
    return { target, path: relativePath, result: 'unchanged', reason: action === 'install' ? 'hooks already installed' : `no ${brand.cli} hooks` };
  }
  let result;
  if (action === 'install') result = current.exists ? 'updated' : 'created';
  else result = 'removed';
  const events = entries.map(([eventName]) => eventName).join(', ');
  if (!dryRun) {
    if (action === 'uninstall' && target === 'claude' && Object.keys(next).length === 0) {
      await rm(path);
    } else {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, renderJson(next), 'utf8');
    }
  }
  return { target, path: relativePath, result, reason: action === 'install' ? `${brand.cli} hooks for ${events}; other settings and hooks kept` : `${brand.cli} hooks removed; other settings and hooks kept` };
}

// True when the user-level settings file carries our hooks.
export async function userHooksInstalled(settingsPath = userSettingsPath()) {
  const current = await readJsonObject(settingsPath);
  if (current.invalid || !current.exists) return false;
  const groups = current.value.hooks && typeof current.value.hooks === 'object' ? Object.values(current.value.hooks) : [];
  return groups.some((list) => Array.isArray(list) && list.some((group) => Array.isArray(group?.hooks) && group.hooks.some((hook) => isMnemaHookCommand(hook?.command))));
}

// User-wide Codex trust applies even in untrusted projects. Pin both paths
// so a project cannot redirect the hook via PATH or MNEMA_BIN.
const shQuote = (path) => `'${path.replaceAll("'", `'"'"'`)}'`;
const psQuote = (path) => `'${path.replaceAll("'", "''")}'`;

function codexProjectHookEntry(event, timeout, bin, _gate = false, env = process.env) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const missingWin = event === 'session-start'
    ? (brand.isAw
      ? `if ((Test-Path -LiteralPath (Join-Path $d '.aw/memory') -PathType Container) -or (Test-Path -LiteralPath (Join-Path $d '.mnema') -PathType Container)) { Write-Output '${missingCliJson(brand).replaceAll("'", "''")}' }; exit 0`
      : `if (Test-Path -LiteralPath (Join-Path $d '.mnema') -PathType Container) { Write-Output '${missingCliJson(brand).replaceAll("'", "''")}' }; exit 0`)
    : 'exit 0';
  const commandWindows = [
    `$d = if ($env:CLAUDE_PROJECT_DIR) { $env:CLAUDE_PROJECT_DIR } else { $PWD.Path }`,
    `$g = if (Test-Path -LiteralPath (Join-Path $d '.git') -PathType Container) { Join-Path $d '.git' } else { (git -C $d rev-parse --path-format=absolute --git-common-dir 2>$null | Select-Object -First 1) }`,
    `$cmd = $null; $a = @()`,
    `if ($env:${brand.binEnvVar} -and (Test-Path -LiteralPath $env:${brand.binEnvVar} -PathType Leaf)) { $cmd = 'node'; $a = @($env:${brand.binEnvVar}) }`,
    `elseif ($g -and (Test-Path -LiteralPath (Join-Path $g '${brand.pinFilename}') -PathType Leaf)) { $p = (Get-Content -LiteralPath (Join-Path $g '${brand.pinFilename}') -TotalCount 1).Trim(); if ($p -and (Test-Path -LiteralPath $p -PathType Leaf)) { $cmd = 'node'; $a = @($p) } }`,
    `if (-not $cmd) { $found = Get-Command ${brand.cli} -ErrorAction SilentlyContinue | Select-Object -First 1; if ($found) { $cmd = $found.Source } }`,
    `if (-not $cmd) { $h = if ($env:HOME) { $env:HOME } elseif ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }; foreach ($n in @('${brand.cli}.cmd','${brand.cli}')) { $c = Join-Path (Join-Path (Join-Path $h '.agents') 'bin') $n; if (Test-Path -LiteralPath $c -PathType Leaf) { $cmd = $c; break } } }`,
    `if ($cmd) { & $cmd @a hook ${event}; exit $LASTEXITCODE } else { ${missingWin} }`,
  ].join('; ');
  return {
    type: 'command',
    command: hookCommand(event, bin, { env }),
    commandWindows,
    timeout,
  };
}

function codexUserHookEntry(event, timeout, bin, { platform = process.platform, env = process.env, runtime = stableNodePath({ env, platform }) } = {}) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const marker = brand.codexUserHookMarker;
  const unixBin = shQuote(bin);
  const unixRuntime = shQuote(runtime);
  const windowsBin = psQuote(bin);
  const windowsRuntime = psQuote(runtime);
  return {
    type: 'command',
    command: `if [ -f ${unixBin} ] && [ -x ${unixRuntime} ]; then exec ${unixRuntime} ${unixBin} hook ${event} --codex-user; fi; printf '%s\\n' ${shQuote(`${brand.cli}: Codex hook engine or Node runtime is missing`)} >&2; exit 1 ${marker}`,
    commandWindows: `if ((Test-Path -LiteralPath ${windowsBin} -PathType Leaf) -and (Test-Path -LiteralPath ${windowsRuntime} -PathType Leaf)) { & ${windowsRuntime} ${windowsBin} hook ${event} --codex-user; exit $LASTEXITCODE }; [Console]::Error.WriteLine(${psQuote(`${brand.cli}: Codex hook engine or Node runtime is missing`)}); exit 1 ${marker}`,
    timeout,
  };
}

function isCodexUserHookCommand(command) {
  return typeof command === 'string' && (command.endsWith('# MNEMA_CODEX_USER_HOOK') || command.endsWith('# AW_CODEX_USER_MEMORY_HOOK'));
}

function isAntigravityUserHookCommand(command) {
  return typeof command === 'string' && (command.includes('MNEMA_ANTIGRAVITY_USER_HOOK') || command.includes('AW_ANTIGRAVITY_USER_MEMORY_HOOK'));
}

function antigravityFallbackJson(event) {
  return event === 'pre-tool-use' ? '{"decision":"allow"}' : '{}';
}

function antigravityShellFallback(event) {
  return event === 'pre-tool-use'
    ? '(printf "%s\\n" "{\\"decision\\":\\"allow\\"}") || echo {"decision":"allow"}'
    : 'echo {}';
}

function antigravityProjectCommand(event, { env = process.env } = {}) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  // Antigravity runs `.agents/hooks.json` via `sh -c` on Unix and `cmd /c` on
  // Windows with working directory `<repo>/.agents`. Keep the `-e` script free
  // of `"`, `\`, `$`, backticks, `%`, and `!` so both shells pass it to Node
  // verbatim without escaping differences or environment expansion.
  const storeCheck = brand.isAw ? "(fs.existsSync('../.aw/memory')||fs.existsSync('../.mnema'))" : "fs.existsSync('../.mnema')";
  const script = [
    "const fs=require('node:fs'),cp=require('node:child_process'),p=require('node:path'),os=require('node:os')",
    `const ev='${event}',nl=String.fromCharCode(10)`,
    "const fb=ev==='pre-tool-use'?JSON.stringify({decision:'allow'}):'{}'",
    "const isWin=process.platform==='win32'",
    "const isFile=(f)=>{try{return Boolean(f)&&fs.statSync(f).isFile()}catch{return false}}",
    "const isExec=(f)=>{try{if(isFile(f)===false)return false;if(isWin===false)fs.accessSync(f,fs.constants.X_OK);return true}catch{return false}}",
    "let cmd=null,args=[]",
    `const envBin=process.env.${brand.binEnvVar}`,
    "if(isFile(envBin)){cmd=process.execPath;args=[envBin]}",
    `if(cmd===null){let g=isFile('../.git')?null:(fs.existsSync('../.git')?'../.git':null);if(g===null){const r=cp.spawnSync('git',['-c','core.fsmonitor=','-C','..','rev-parse','--path-format=absolute','--git-common-dir'],{encoding:'utf8'});if(r.status===0)g=r.stdout.trim()}if(g&&isFile(p.join(g,'${brand.pinFilename}'))){const pin=fs.readFileSync(p.join(g,'${brand.pinFilename}'),'utf8').split(nl)[0].trim();if(isFile(pin)){cmd=process.execPath;args=[pin]}}}`,
    `const names=isWin?['${brand.cli}.cmd','${brand.cli}']:['${brand.cli}']`,
    "if(cmd===null){for(const d of String(process.env.PATH||'').split(p.delimiter)){if(d){for(const n of names){const c=p.join(d,n);if(isExec(c)){cmd=c;break}}}if(cmd)break}}",
    "if(cmd===null){const h=process.env.HOME||process.env.USERPROFILE||os.homedir();for(const n of names){const c=p.join(h,'.agents','bin',n);if(isExec(c)){cmd=c;break}}}",
    `if(cmd===null){if(ev==='session-start'&&${storeCheck}){process.stdout.write(JSON.stringify({injectSteps:[{systemMessage:{systemMessage:'${brand.missingCliNotice}'}}]})+nl)}else{process.stdout.write(fb+nl)}process.exit(0)}`,
    `const run=cp.spawnSync(cmd,args.concat('hook ${event} --antigravity'.split(' ')),{stdio:['inherit','pipe','inherit'],encoding:'utf8',shell:isWin&&cmd.toLowerCase().endsWith('.cmd')})`,
    "process.stdout.write((run.status===0&&run.stdout&&run.stdout.trim())?run.stdout:(fb+nl))",
  ].join(';');
  if (/["\\$`%!\r\n]/.test(script)) {
    throw new Error('antigravityProjectCommand script contains shell-unsafe characters');
  }
  return `node -e "${script}" || ${antigravityShellFallback(event)}`;
}

function antigravityUserHookEntry(event, timeout, bin, { platform = process.platform, env = process.env, runtime = stableNodePath({ env, platform }) } = {}) {
  const marker = resolveBrandForEnv(env, MODULE_BRAND).antigravityUserHookMarker;
  const fallback = antigravityFallbackJson(event);
  const resolvedBin = /^[A-Za-z]:[\\/]/.test(String(bin)) ? String(bin) : resolve(String(bin));
  if (platform === 'win32') {
    const winRuntime = String(runtime).replace(/["%]/g, '');
    const winBin = resolvedBin.replace(/["%]/g, '');
    return {
      type: 'command',
      command: `if exist "${winRuntime}" (if exist "${winBin}" ("${winRuntime}" "${winBin}" hook ${event} --antigravity-user || echo ${fallback}) else echo ${fallback}) else (echo ${fallback}) & rem ${marker}`,
      timeout,
    };
  }
  const unixBin = shQuote(resolvedBin);
  const unixRuntime = shQuote(runtime);
  return {
    type: 'command',
    command: `[ -f ${unixBin} ] && [ -x ${unixRuntime} ] || { printf '%s\\n' '${fallback}'; exit 0; }; ${unixRuntime} ${unixBin} hook ${event} --antigravity-user || { printf '%s\\n' '${fallback}'; exit 0; } # ${marker}`,
    timeout,
  };
}

function mergeAntigravitySettings(settings, buildEntry, { env = process.env } = {}) {
  const bundleKey = resolveBrandForEnv(env, MODULE_BRAND).antigravityHookBundle;
  const next = structuredClone(settings);
  const existing = next[bundleKey];
  if (existing !== undefined && (existing === null || typeof existing !== 'object' || Array.isArray(existing))) {
    throw new TypeError(`"${bundleKey}" is not an object`);
  }
  const eventNames = new Set(ANTIGRAVITY_ENTRIES.map(([name]) => name));
  const bundle = {};
  if (existing) {
    for (const [key, value] of Object.entries(existing)) {
      if (!eventNames.has(key)) bundle[key] = value;
    }
  }
  for (const [eventName, matcher, event, timeout] of ANTIGRAVITY_ENTRIES) {
    const handler = buildEntry(event, timeout);
    bundle[eventName] = matcher === null ? [handler] : [{ matcher, hooks: [handler] }];
  }
  next[bundleKey] = bundle;
  return next;
}

function removeAntigravitySettings(settings, { env = process.env } = {}) {
  const bundleKey = resolveBrandForEnv(env, MODULE_BRAND).antigravityHookBundle;
  const next = structuredClone(settings);
  if (next[bundleKey] && typeof next[bundleKey] === 'object' && !Array.isArray(next[bundleKey])) {
    delete next[bundleKey];
  }
  return next;
}

async function applyAntigravityProjectTarget(root, { action, dryRun, env = process.env }) {
  const path = join(root, ANTIGRAVITY_HOOKS_PATH);
  const current = await readJsonObject(path);
  if (current.invalid) {
    return { target: 'antigravity', path: ANTIGRAVITY_HOOKS_PATH, result: 'skipped', reason: `${current.invalid}; fix it or add the hooks by hand` };
  }
  if (action === 'uninstall' && !current.exists) {
    return { target: 'antigravity', path: ANTIGRAVITY_HOOKS_PATH, result: 'unchanged', reason: 'not installed' };
  }
  let next;
  try {
    next = action === 'install'
      ? mergeAntigravitySettings(current.value, (event, timeout) => ({ type: 'command', command: antigravityProjectCommand(event, { env }), timeout }), { env })
      : removeAntigravitySettings(current.value, { env });
  } catch (error) {
    return { target: 'antigravity', path: ANTIGRAVITY_HOOKS_PATH, result: 'skipped', reason: `${error.message}; fix it or add the hooks by hand` };
  }
  if (JSON.stringify(next) === JSON.stringify(current.value)) {
    return { target: 'antigravity', path: ANTIGRAVITY_HOOKS_PATH, result: 'unchanged', reason: action === 'install' ? 'hooks already installed' : 'no mnema hooks' };
  }
  const result = action === 'install' ? (current.exists ? 'updated' : 'created') : 'removed';
  if (!dryRun) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, renderJson(next), 'utf8');
  }
  const events = ANTIGRAVITY_ENTRIES.map(([eventName]) => eventName).join(', ');
  return {
    target: 'antigravity',
    path: ANTIGRAVITY_HOOKS_PATH,
    result,
    reason: action === 'install' ? `mnema hooks for ${events}; other settings and hooks kept` : 'mnema hooks removed; other settings and hooks kept',
  };
}

function inspectAntigravityHooks(value, ownsCommand = isMnemaHookCommand) {
  const bundle = value?.[ANTIGRAVITY_HOOK_BUNDLE] ?? value?.['aw-memory'] ?? value?.['mnema'];
  const validBundle = bundle && typeof bundle === 'object' && !Array.isArray(bundle) ? bundle : {};
  const events = [];
  const bins = new Set();
  for (const [eventName, matcher, event] of ANTIGRAVITY_ENTRIES) {
    const list = Array.isArray(validBundle[eventName]) ? validBundle[eventName] : [];
    const handlers = matcher === null
      ? list
      : list.flatMap((group) => (Array.isArray(group?.hooks) ? group.hooks : []));
    const ours = handlers.find((hook) => ownsCommand(hook?.command) && hook.command.includes(`hook ${event}`));
    if (ours) {
      events.push(eventName);
      bins.add(hookCommandBin(ours.command));
    }
  }
  return {
    installed: events.length === ANTIGRAVITY_ENTRIES.length,
    events,
    missing: ANTIGRAVITY_ENTRIES.map(([eventName]) => eventName).filter((name) => !events.includes(name)),
    bins: [...bins].filter(Boolean),
  };
}

async function antigravityTargetStatus(root) {
  const current = await readJsonObject(join(root, ANTIGRAVITY_HOOKS_PATH));
  if (current.invalid) return { target: 'antigravity', path: ANTIGRAVITY_HOOKS_PATH, installed: false, detail: current.invalid, bins: [] };
  return {
    target: 'antigravity',
    path: ANTIGRAVITY_HOOKS_PATH,
    ...inspectAntigravityHooks(current.value, isMnemaHookCommand),
  };
}

function cursorFallbackJson(event) {
  if (event === 'pre-tool-use') return '{"permission":"allow"}';
  return '{}';
}

export function cursorProjectCommand(event, { platform = process.platform, env = process.env } = {}) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  if (platform === 'win32') {
    const fb = cursorFallbackJson(event);
    const script = [
      "const fs=require('node:fs'),cp=require('node:child_process'),p=require('node:path'),os=require('node:os')",
      `const ev='${event}',nl=String.fromCharCode(10),fb=ev==='pre-tool-use'?JSON.stringify({permission:'allow'}):'{}'`,
      "const isWin=process.platform==='win32'",
      "const isFile=(f)=>{try{return Boolean(f)&&fs.statSync(f).isFile()}catch{return false}}",
      "const isExec=(f)=>{try{if(isFile(f)===false)return false;if(isWin===false)fs.accessSync(f,fs.constants.X_OK);return true}catch{return false}}",
      "let cmd=null,args=[]",
      `const envBin=process.env.${brand.binEnvVar}`,
      "if(isFile(envBin)){cmd=process.execPath;args=[envBin]}",
      `if(cmd===null){let g=isFile('.git')?null:(fs.existsSync('.git')?'.git':null);if(g===null){const r=cp.spawnSync('git',['-c','core.fsmonitor=','rev-parse','--path-format=absolute','--git-common-dir'],{encoding:'utf8'});if(r.status===0)g=r.stdout.trim()}if(g&&isFile(p.join(g,'${brand.pinFilename}'))){const pin=fs.readFileSync(p.join(g,'${brand.pinFilename}'),'utf8').split(nl)[0].trim();if(isFile(pin)){cmd=process.execPath;args=[pin]}}}`,
      `const names=isWin?['${brand.cli}.cmd','${brand.cli}']:['${brand.cli}']`,
      "if(cmd===null){for(const d of String(process.env.PATH||'').split(p.delimiter)){if(d){for(const n of names){const c=p.join(d,n);if(isExec(c)){cmd=c;break}}}if(cmd)break}}",
      "if(cmd===null){const h=process.env.HOME||process.env.USERPROFILE||os.homedir();for(const n of names){const c=p.join(h,'.agents','bin',n);if(isExec(c)){cmd=c;break}}}",
      "if(cmd===null){process.stdout.write(fb+nl);process.exit(0)}",
      `const run=cp.spawnSync(cmd,args.concat('hook ${event} --cursor'.split(' ')),{stdio:['inherit','pipe','inherit'],encoding:'utf8',shell:isWin&&cmd.toLowerCase().endsWith('.cmd')})`,
      "process.stdout.write((run.status===0&&run.stdout&&run.stdout.trim())?run.stdout:(fb+nl))",
    ].join(';');
    if (/["\\$`%!\r\n]/.test(script)) {
      throw new Error('cursorProjectCommand script contains shell-unsafe characters');
    }
    return `node -e "${script}" || echo ${fb}`;
  }
  const dir = PROJECT_DIR;
  const fallback = `printf '%s\\n' '${cursorFallbackJson(event)}'; exit 0`;
  return `${gitDirLookup(dir)}; ${resolveChain({ missing: fallback, brand })}; exec "$@" hook ${event} --cursor`;
}

function cursorUserHookEntry(event, timeout, bin, { platform = process.platform, env = process.env, runtime = stableNodePath({ env, platform }) } = {}) {
  const marker = resolveBrandForEnv(env, MODULE_BRAND).cursorUserHookMarker;
  const resolvedBin = /^[A-Za-z]:[\\/]/.test(String(bin)) ? String(bin) : resolve(String(bin));
  const fallback = cursorFallbackJson(event);
  if (platform === 'win32') {
    const winRuntime = String(runtime).replace(/["%]/g, '');
    const winBin = resolvedBin.replace(/["%]/g, '');
    return {
      command: `if exist "${winRuntime}" (if exist "${winBin}" ("${winRuntime}" "${winBin}" hook ${event} --cursor-user || echo ${fallback}) else echo ${fallback}) else (echo ${fallback}) & rem ${marker.replace(/^#\s*/, '')}`,
      timeout,
    };
  }
  const unixBin = shQuote(resolvedBin);
  const unixRuntime = shQuote(runtime);
  return {
    command: `[ -f ${unixBin} ] && [ -x ${unixRuntime} ] || { printf '%s\\n' '${fallback}'; exit 0; }; ${unixRuntime} ${unixBin} hook ${event} --cursor-user || { printf '%s\\n' '${fallback}'; exit 0; } ${marker}`,
    timeout,
  };
}

function isCursorHookCommand(command) {
  return typeof command === 'string' && (
    isMnemaHookCommand(command)
    || command.includes('MNEMA_CURSOR_USER_HOOK')
    || command.includes('AW_CURSOR_USER_MEMORY_HOOK')
  );
}

export function mergeCursorSettings(settings, buildEntry) {
  const next = structuredClone(settings);
  if (next.version === undefined) next.version = 1;
  if (next.hooks === undefined) next.hooks = {};
  if (next.hooks === null || typeof next.hooks !== 'object' || Array.isArray(next.hooks)) {
    throw new TypeError('"hooks" is not an object');
  }
  if (Array.isArray(next.hooks.beforeShellExecution)) {
    const keptLegacy = next.hooks.beforeShellExecution.filter((hook) => !isCursorHookCommand(hook?.command));
    if (keptLegacy.length === 0) delete next.hooks.beforeShellExecution;
    else next.hooks.beforeShellExecution = keptLegacy;
  }
  for (const [eventName, matcher, event, timeout] of CURSOR_ENTRIES) {
    const existing = next.hooks[eventName];
    if (existing !== undefined && !Array.isArray(existing)) {
      throw new TypeError(`"hooks.${eventName}" is not an array`);
    }
    const list = Array.isArray(existing) ? existing : [];
    const baseWanted = buildEntry(event, timeout);
    const wanted = matcher === null ? baseWanted : { ...baseWanted, matcher };
    const ownsEvent = (hook) => isCursorHookCommand(hook?.command) && hook.command.includes(`hook ${event}`);
    if (list.some(ownsEvent)) {
      next.hooks[eventName] = list.map((hook) => {
        if (!ownsEvent(hook)) return hook;
        const updated = { ...hook, ...wanted };
        if (matcher === null) delete updated.matcher;
        return updated;
      });
    } else {
      next.hooks[eventName] = [...list, wanted];
    }
  }
  return next;
}

export function removeCursorSettings(settings) {
  const next = structuredClone(settings);
  if (!next.hooks || typeof next.hooks !== 'object' || Array.isArray(next.hooks)) return next;
  for (const [eventName, list] of Object.entries(next.hooks)) {
    if (!Array.isArray(list)) continue;
    const kept = list.filter((hook) => !isCursorHookCommand(hook?.command));
    if (kept.length === 0) delete next.hooks[eventName];
    else next.hooks[eventName] = kept;
  }
  if (Object.keys(next.hooks).length === 0) delete next.hooks;
  return next;
}

async function applyCursorTarget(root, { action, dryRun, platform = process.platform, env = process.env }) {
  const path = join(root, CURSOR_HOOKS_PATH);
  const current = await readJsonObject(path);
  if (current.invalid) {
    return { target: 'cursor', path: CURSOR_HOOKS_PATH, result: 'skipped', reason: `${current.invalid}; fix it or add the hooks by hand` };
  }
  if (action === 'uninstall' && !current.exists) {
    return { target: 'cursor', path: CURSOR_HOOKS_PATH, result: 'unchanged', reason: 'not installed' };
  }
  let next;
  try {
    next = action === 'install'
      ? mergeCursorSettings(current.value, (event, timeout) => ({ command: cursorProjectCommand(event, { platform, env }), timeout }))
      : removeCursorSettings(current.value);
  } catch (error) {
    return { target: 'cursor', path: CURSOR_HOOKS_PATH, result: 'skipped', reason: `${error.message}; fix it or add the hooks by hand` };
  }
  if (JSON.stringify(next) === JSON.stringify(current.value)) {
    return { target: 'cursor', path: CURSOR_HOOKS_PATH, result: 'unchanged', reason: action === 'install' ? 'hooks already installed' : 'no mnema hooks' };
  }
  const result = action === 'install' ? (current.exists ? 'updated' : 'created') : 'removed';
  if (!dryRun) {
    if (action === 'uninstall' && Object.keys(next).every((key) => key === 'version') && !next.hooks) {
      await rm(path, { force: true });
    } else {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, renderJson(next), 'utf8');
    }
  }
  const events = CURSOR_ENTRIES.map(([eventName]) => eventName).join(', ');
  return {
    target: 'cursor',
    path: CURSOR_HOOKS_PATH,
    result,
    reason: action === 'install' ? `mnema hooks for ${events}; other settings and hooks kept` : 'mnema hooks removed; other settings and hooks kept',
  };
}

function inspectCursorHooks(value) {
  const hooks = value?.hooks && typeof value.hooks === 'object' && !Array.isArray(value.hooks) ? value.hooks : {};
  const events = [];
  const bins = new Set();
  for (const [eventName, , event] of CURSOR_ENTRIES) {
    const list = Array.isArray(hooks[eventName]) ? hooks[eventName] : [];
    const ours = list.find((hook) => isCursorHookCommand(hook?.command) && hook.command.includes(`hook ${event}`));
    if (ours) {
      events.push(eventName);
      bins.add(hookCommandBin(ours.command));
    }
  }
  return {
    installed: events.length === CURSOR_ENTRIES.length,
    events,
    missing: CURSOR_ENTRIES.map(([eventName]) => eventName).filter((name) => !events.includes(name)),
    bins: [...bins].filter(Boolean),
  };
}

async function cursorTargetStatus(root) {
  const current = await readJsonObject(join(root, CURSOR_HOOKS_PATH));
  if (current.invalid) return { target: 'cursor', path: CURSOR_HOOKS_PATH, installed: false, detail: current.invalid, bins: [] };
  return {
    target: 'cursor',
    path: CURSOR_HOOKS_PATH,
    ...inspectCursorHooks(current.value),
  };
}

export function copilotProjectCommand(event, { shell = 'bash', env = process.env } = {}) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  if (shell === 'powershell') {
    return [
      `$d = if ($env:CLAUDE_PROJECT_DIR) { $env:CLAUDE_PROJECT_DIR } else { $PWD.Path }`,
      `$g = if (Test-Path -LiteralPath (Join-Path $d '.git') -PathType Container) { Join-Path $d '.git' } else { (git -C $d rev-parse --path-format=absolute --git-common-dir 2>$null | Select-Object -First 1) }`,
      `$cmd = $null; $a = @()`,
      `if ($env:${brand.binEnvVar} -and (Test-Path -LiteralPath $env:${brand.binEnvVar} -PathType Leaf)) { $cmd = 'node'; $a = @($env:${brand.binEnvVar}) }`,
      `elseif ($g -and (Test-Path -LiteralPath (Join-Path $g '${brand.pinFilename}') -PathType Leaf)) { $p = (Get-Content -LiteralPath (Join-Path $g '${brand.pinFilename}') -TotalCount 1).Trim(); if ($p -and (Test-Path -LiteralPath $p -PathType Leaf)) { $cmd = 'node'; $a = @($p) } }`,
      `if (-not $cmd) { $found = Get-Command ${brand.cli} -ErrorAction SilentlyContinue | Select-Object -First 1; if ($found) { $cmd = $found.Source } }`,
      `if (-not $cmd) { $h = if ($env:HOME) { $env:HOME } elseif ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }; foreach ($n in @('${brand.cli}.cmd','${brand.cli}')) { $c = Join-Path (Join-Path (Join-Path $h '.agents') 'bin') $n; if (Test-Path -LiteralPath $c -PathType Leaf) { $cmd = $c; break } } }`,
      `if ($cmd) { & $cmd @a hook ${event} --copilot; if ($LASTEXITCODE -ne 0) { Write-Output '{}' } } else { Write-Output '{}' }; exit 0`,
    ].join('; ');
  }
  const fallback = "printf '%s\\n' '{}'; exit 0";
  return `${gitDirLookup(PROJECT_DIR)}; ${resolveChain({ missing: fallback, brand })}; exec "$@" hook ${event} --copilot`;
}

function copilotUserPowershellGate(event, env = process.env) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const firstDir = brand.isAw ? '.aw/memory' : '.mnema';
  const secondDir = brand.isAw ? '.mnema' : '.aw/memory';
  const allowTmpCheck = brand.isAw
    ? "$env:AW_MEMORY_AUTO_INIT_ALLOW_TMP -ne '1'"
    : "$env:MNEMA_AUTO_INIT_ALLOW_TMP -ne '1' -and $env:AW_MEMORY_AUTO_INIT_ALLOW_TMP -ne '1'";
  const hasDir = (rootVar, dir) => `(Test-Path -LiteralPath (Join-Path ${rootVar} '${dir}') -PathType Container)`;
  if (event === 'session-start') {
    return [
      `$d = if ($env:CLAUDE_PROJECT_DIR) { $env:CLAUDE_PROJECT_DIR } else { $PWD.Path }`,
      `$d = $d.TrimEnd('/', '\\')`,
      `$up = if ($env:USERPROFILE) { $env:USERPROFILE.TrimEnd('/', '\\') } else { '' }`,
      `if (-not $d -or $d -match '^[A-Za-z]:$' -or $d -eq $up -or $d -like '*\\Windows' -or $d -like '*\\Program Files*') { Write-Output '{}'; exit 0 }`,
      `$tmp = [System.IO.Path]::GetTempPath().TrimEnd('/', '\\')`,
      `$isTmp = ($tmp -and ($d -eq $tmp -or $d.StartsWith("$tmp\\") -or $d.StartsWith("$tmp/")))`,
      `if ($isTmp -and ${allowTmpCheck} -and -not ${hasDir('$d', firstDir)} -and -not ${hasDir('$d', secondDir)}) { $r = (git -C $d rev-parse --show-toplevel 2>$null | Select-Object -First 1); $c = (git -C $d rev-parse --path-format=absolute --git-common-dir 2>$null | Select-Object -First 1); $cr = if ($c) { Split-Path -Parent $c } else { '' }; if (-not ($r -and (${hasDir('$r', firstDir)} -or ${hasDir('$r', secondDir)})) -and -not ($cr -and (${hasDir('$cr', firstDir)} -or ${hasDir('$cr', secondDir)}))) { Write-Output '{}'; exit 0 } }`,
    ].join('; ');
  }
  return [
    `$d = if ($env:CLAUDE_PROJECT_DIR) { $env:CLAUDE_PROJECT_DIR } else { $PWD.Path }`,
    `if (-not ${hasDir('$d', firstDir)} -and -not ${hasDir('$d', secondDir)}) { $r = (git -C $d rev-parse --show-toplevel 2>$null | Select-Object -First 1); $c = (git -C $d rev-parse --path-format=absolute --git-common-dir 2>$null | Select-Object -First 1); $cr = if ($c) { Split-Path -Parent $c } else { '' }; if (-not ($r -and (${hasDir('$r', firstDir)} -or ${hasDir('$r', secondDir)})) -and -not ($cr -and (${hasDir('$cr', firstDir)} -or ${hasDir('$cr', secondDir)}))) { Write-Output '{}'; exit 0 } }`,
  ].join('; ');
}

function copilotUserBashGate(event, env = process.env) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const base = event === 'session-start' ? sessionStartUserGateFor(brand) : userGateFor(brand);
  return base.replaceAll('exit 0', "{ printf '%s\\n' '{}'; exit 0; }");
}

function copilotUserHookEntry(event, timeout, bin, { platform = process.platform, env = process.env, runtime = stableNodePath({ env, platform }) } = {}) {
  const marker = resolveBrandForEnv(env, MODULE_BRAND).copilotUserHookMarker;
  const resolvedBin = /^[A-Za-z]:[\\/]/.test(String(bin)) ? String(bin) : resolve(String(bin));
  const unixBin = shQuote(resolvedBin);
  const unixRuntime = shQuote(runtime);
  const windowsBin = psQuote(resolvedBin);
  const windowsRuntime = psQuote(runtime);
  const bashGate = copilotUserBashGate(event, env);
  const psGate = copilotUserPowershellGate(event, env);
  return {
    type: 'command',
    bash: `${bashGate}; [ -f ${unixBin} ] && [ -x ${unixRuntime} ] || { printf '%s\\n' '{}'; exit 0; }; ${unixRuntime} ${unixBin} hook ${event} --copilot-user || { printf '%s\\n' '{}'; exit 0; } # ${marker}`,
    powershell: `${psGate}; if ((Test-Path -LiteralPath ${windowsBin} -PathType Leaf) -and (Test-Path -LiteralPath ${windowsRuntime} -PathType Leaf)) { & ${windowsRuntime} ${windowsBin} hook ${event} --copilot-user; if ($LASTEXITCODE -ne 0) { Write-Output '{}' } } else { Write-Output '{}' }; exit 0 # ${marker}`,
    timeoutSec: timeout,
  };
}

function copilotHookCommands(hook) {
  if (!hook || typeof hook !== 'object') return [];
  return [hook.bash, hook.powershell, hook.command].filter((val) => typeof val === 'string' && val.trim() !== '');
}

function isCopilotHookCommand(commandOrHook) {
  const hasMarker = (cmd) => isMnemaHookCommand(cmd)
    || cmd.includes('MNEMA_COPILOT_USER_HOOK')
    || cmd.includes('AW_COPILOT_USER_MEMORY_HOOK');
  if (typeof commandOrHook === 'string') return hasMarker(commandOrHook);
  return copilotHookCommands(commandOrHook).some(hasMarker);
}

export function mergeCopilotSettings(settings, buildEntry) {
  const next = structuredClone(settings);
  if (next.version === undefined) next.version = 1;
  if (next.hooks === undefined) next.hooks = {};
  if (next.hooks === null || typeof next.hooks !== 'object' || Array.isArray(next.hooks)) {
    throw new TypeError('"hooks" is not an object');
  }
  for (const [eventName, matcher, event, timeout] of COPILOT_ENTRIES) {
    const existing = next.hooks[eventName];
    if (existing !== undefined && !Array.isArray(existing)) {
      throw new TypeError(`"hooks.${eventName}" is not an array`);
    }
    const list = Array.isArray(existing) ? existing : [];
    const baseWanted = buildEntry(event, timeout);
    const wanted = matcher === null ? baseWanted : { ...baseWanted, matcher };
    const ownsEvent = (hook) => isCopilotHookCommand(hook) && copilotHookCommands(hook).some((cmd) => cmd.includes(`hook ${event}`));
    if (list.some(ownsEvent)) {
      next.hooks[eventName] = list.map((hook) => {
        if (!ownsEvent(hook)) return hook;
        const updated = { ...hook, ...wanted };
        if (matcher === null) delete updated.matcher;
        return updated;
      });
    } else {
      next.hooks[eventName] = [...list, wanted];
    }
  }
  return next;
}

export function removeCopilotSettings(settings) {
  const next = structuredClone(settings);
  if (!next.hooks || typeof next.hooks !== 'object' || Array.isArray(next.hooks)) return next;
  for (const [eventName, list] of Object.entries(next.hooks)) {
    if (!Array.isArray(list)) continue;
    const kept = list.filter((hook) => !isCopilotHookCommand(hook));
    if (kept.length === 0) delete next.hooks[eventName];
    else next.hooks[eventName] = kept;
  }
  if (Object.keys(next.hooks).length === 0) delete next.hooks;
  return next;
}

async function applyCopilotTarget(root, { action, dryRun, env = process.env }) {
  const path = join(root, COPILOT_HOOKS_PATH);
  const current = await readJsonObject(path);
  if (current.invalid) {
    return { target: 'copilot', path: COPILOT_HOOKS_PATH, result: 'skipped', reason: `${current.invalid}; fix it or add the hooks by hand` };
  }
  if (action === 'uninstall' && !current.exists) {
    return { target: 'copilot', path: COPILOT_HOOKS_PATH, result: 'unchanged', reason: 'not installed' };
  }
  let next;
  try {
    next = action === 'install'
      ? mergeCopilotSettings(current.value, (event, timeout) => ({
        type: 'command',
        bash: copilotProjectCommand(event, { env }),
        powershell: copilotProjectCommand(event, { shell: 'powershell', env }),
        timeoutSec: timeout,
      }))
      : removeCopilotSettings(current.value);
  } catch (error) {
    return { target: 'copilot', path: COPILOT_HOOKS_PATH, result: 'skipped', reason: `${error.message}; fix it or add the hooks by hand` };
  }
  if (JSON.stringify(next) === JSON.stringify(current.value)) {
    return { target: 'copilot', path: COPILOT_HOOKS_PATH, result: 'unchanged', reason: action === 'install' ? 'hooks already installed' : 'no mnema hooks' };
  }
  const result = action === 'install' ? (current.exists ? 'updated' : 'created') : 'removed';
  if (!dryRun) {
    if (action === 'uninstall' && Object.keys(next).every((key) => key === 'version') && !next.hooks) {
      await rm(path, { force: true });
    } else {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, renderJson(next), 'utf8');
    }
  }
  const events = COPILOT_ENTRIES.map(([eventName]) => eventName).join(', ');
  return {
    target: 'copilot',
    path: COPILOT_HOOKS_PATH,
    result,
    reason: action === 'install' ? `mnema hooks for ${events}; other settings and hooks kept` : 'mnema hooks removed; other settings and hooks kept',
  };
}

function inspectCopilotHooks(value, ownsCommand = isCopilotHookCommand) {
  const hooks = value?.hooks && typeof value.hooks === 'object' && !Array.isArray(value.hooks) ? value.hooks : {};
  const events = [];
  const bins = new Set();
  for (const [eventName, , event] of COPILOT_ENTRIES) {
    const list = Array.isArray(hooks[eventName]) ? hooks[eventName] : [];
    const ours = list.find((hook) => ownsCommand(hook) && copilotHookCommands(hook).some((cmd) => cmd.includes(`hook ${event}`)));
    if (ours) {
      events.push(eventName);
      bins.add(hookCommandBin(ours));
    }
  }
  return {
    installed: events.length === COPILOT_ENTRIES.length,
    events,
    missing: COPILOT_ENTRIES.map(([eventName]) => eventName).filter((name) => !events.includes(name)),
    bins: [...bins].filter(Boolean),
  };
}

async function copilotTargetStatus(root) {
  const current = await readJsonObject(join(root, COPILOT_HOOKS_PATH));
  if (current.invalid) return { target: 'copilot', path: COPILOT_HOOKS_PATH, installed: false, detail: current.invalid, bins: [] };
  return {
    target: 'copilot',
    path: COPILOT_HOOKS_PATH,
    ...inspectCopilotHooks(current.value),
  };
}

export function renderOpenCodePluginPackageJson(env = process.env) {
  return renderJson({
    name: resolveBrandForEnv(env, MODULE_BRAND).opencodePluginName,
    private: true,
    type: 'module',
    exports: {
      '.': './index.mjs',
      './server': './index.mjs',
    },
  });
}

export function renderOpenCodePluginIndex({
  bin = DEFAULT_MEMORY_BIN,
  user = true,
  platform = process.platform,
  env = process.env,
  runtime = stableNodePath({ env, platform }),
  pluginId,
} = {}) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const resolvedPluginId = pluginId ?? (user ? brand.opencodePluginIdUser : brand.opencodePluginIdProject);
  const storeCheckExpr = (rootVar) => (brand.isAw
    ? `existsSync(join(${rootVar}, '.aw', 'memory')) || existsSync(join(${rootVar}, '.mnema'))`
    : `existsSync(join(${rootVar}, '.mnema')) || existsSync(join(${rootVar}, '.aw', 'memory'))`);
  const resolvedBin = user
    ? (/^[A-Za-z]:[\\/]/.test(String(bin)) ? String(bin) : resolve(String(bin)))
    : '';
  const marker = user ? brand.opencodeUserHookMarker : brand.opencodeProjectHookMarker;
  const hookFlag = user ? '--opencode-user' : '--opencode';
  const nodeLiteral = JSON.stringify(user ? runtime : '');
  const binLiteral = JSON.stringify(resolvedBin);
  const envBinExpr = `process.env.${brand.binEnvVar}`;
  const pinLiteral = JSON.stringify(brand.pinFilename);
  const cliLiteral = JSON.stringify(brand.cli);
  const cliCmdLiteral = JSON.stringify(`${brand.cli}.cmd`);

  return `// ${marker}
import { execFileSync, spawn } from 'node:child_process';
import { constants as fsConstants, existsSync, readFileSync, statSync } from 'node:fs';
import { accessSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const NODE_BIN = ${nodeLiteral};
const CLI_BIN = ${binLiteral};
const PLUGIN_MARKER = ${JSON.stringify(marker)};
const HOOK_FLAG = ${JSON.stringify(hookFlag)};
const IS_USER_PLUGIN = ${user ? 'true' : 'false'};
const BASH_TOOLS = new Set(['bash', 'shell', 'Bash', 'Shell', 'run_command', 'exec_command']);

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
const RTK_CONFIG_PATH = join(PLUGIN_DIR, 'rtk.json');

const EXCLUDED_EXACT = new Set([
  '/', '/Users', '/home', '/var', '/etc', '/opt', '/usr', '/bin', '/sbin',
  '/Applications', '/System', '/Library',
  '/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp', '/var/folders', '/private/var/folders',
]);

function normPosix(value) {
  return String(value ?? '').replace(/\\\\/g, '/').replace(/\\/+$/, '') || '/';
}

const MEMORY_STORE_CACHE = new Map();
const MEMORY_STORE_TTL_MS = 2000;

function invalidateMemoryStoreCache(dir) {
  if (dir) MEMORY_STORE_CACHE.delete(dir);
  else MEMORY_STORE_CACHE.clear();
}

function checkMemoryStore(dir) {
  let cur = resolve(dir);
  while (true) {
    if (${storeCheckExpr('cur')}) return true;
    const gitPath = join(cur, '.git');
    if (existsSync(gitPath)) {
      try {
        if (statSync(gitPath).isDirectory()) return false;
      } catch {
        // Fall through to git rev-parse check.
      }
      break;
    }
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
  try {
    const top = execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (top && (${storeCheckExpr('top')})) return true;
    const common = execFileSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (common) {
      const commonRoot = dirname(common);
      if (${storeCheckExpr('commonRoot')}) return true;
    }
  } catch {
    // Not a git repo or git unavailable.
  }
  return false;
}

function hasMemoryStore(dir) {
  if (!dir) return false;
  const now = Date.now();
  const cached = MEMORY_STORE_CACHE.get(dir);
  if (cached && (now - cached.ts) < MEMORY_STORE_TTL_MS) {
    return cached.value;
  }
  const value = checkMemoryStore(dir);
  MEMORY_STORE_CACHE.set(dir, { value, ts: now });
  return value;
}

function isExcludedDir(dir) {
  if (typeof dir !== 'string' || dir.trim() === '') return true;
  const norm = normPosix(dir);
  if (EXCLUDED_EXACT.has(norm)) return true;
  if (/^[A-Za-z]:$/.test(norm)) return true;
  if (norm.startsWith('/Applications/') || norm.startsWith('/System/') || norm.startsWith('/Library/')) return true;
  if (/(?:^|\\/)node_modules(?:\\/|$)/.test(norm)) return true;
  if (/(?:^|\\/)tor[_-]vm\\/(?:shared|vm-docs)(?:\\/|$)|^\\/Users\\/Shared\\/torvm-handoff(?:\\/|$)|^\\/Users\\/vault(?:\\/|$)|(?:^|\\/)[^/]+\\.utm(?:\\/|$)/i.test(norm)) return true;
  const home = normPosix(process.env.HOME || process.env.USERPROFILE || homedir());
  if (home && home !== '/' && (norm === home || norm === home + '/.cache' || norm.startsWith(home + '/.cache/') || norm === home + '/.npm' || norm.startsWith(home + '/.npm/') || norm === home + '/.cargo' || norm.startsWith(home + '/.cargo/'))) {
    return true;
  }
  const tmpCandidates = [
    '/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp', '/var/folders', '/private/var/folders',
    normPosix(tmpdir()),
    process.env.TMPDIR ? normPosix(process.env.TMPDIR) : null,
  ].filter(Boolean);
  let insideTmp = false;
  for (const t of tmpCandidates) {
    if (norm === t) return true;
    if (norm.startsWith(t + '/')) {
      insideTmp = true;
      break;
    }
  }
  if (insideTmp && process.env.AW_MEMORY_AUTO_INIT_ALLOW_TMP !== '1' && process.env.MNEMA_AUTO_INIT_ALLOW_TMP !== '1' && !hasMemoryStore(dir)) {
    return true;
  }
  return false;
}

function isFile(filePath) {
  try {
    return Boolean(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isExecutable(filePath) {
  if (!isFile(filePath)) return false;
  if (process.platform === 'win32') return true;
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveCli(cwd) {
  if (IS_USER_PLUGIN) {
    if (!NODE_BIN || !CLI_BIN || !isExecutable(NODE_BIN) || !isFile(CLI_BIN)) return null;
    return { cmd: NODE_BIN, prefixArgs: [CLI_BIN] };
  }
  const envBin = ${envBinExpr};
  if (isFile(envBin)) return { cmd: process.execPath, prefixArgs: [envBin] };
  try {
    const common = execFileSync('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (common) {
      const pinFile = join(common, ${pinLiteral});
      if (isFile(pinFile)) {
        const pinned = readFileSync(pinFile, 'utf8').split(/\\r?\\n/)[0].trim();
        if (isFile(pinned)) return { cmd: process.execPath, prefixArgs: [pinned] };
      }
    }
  } catch {
    // Ignore git probe failure.
  }
  const names = process.platform === 'win32' ? [${cliCmdLiteral}, ${cliLiteral}] : [${cliLiteral}];
  for (const dir of String(process.env.PATH || '').split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExecutable(candidate)) return { cmd: candidate, prefixArgs: [] };
    }
  }
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  for (const name of names) {
    const candidate = join(home, '.agents', 'bin', name);
    if (isExecutable(candidate)) return { cmd: candidate, prefixArgs: [] };
  }
  return null;
}

function execWithTimeout(cmd, args, stdinText, timeoutMs) {
  return new Promise((resolvePromise) => {
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(val);
    };
    let child;
    try {
      child = spawn(cmd, args, {
        stdio: [stdinText !== null ? 'pipe' : 'ignore', 'pipe', 'ignore'],
        shell: process.platform === 'win32' && cmd.toLowerCase().endsWith('.cmd'),
      });
    } catch {
      done({ status: 1, stdout: '' });
      return;
    }
    const chunks = [];
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      done({ status: 1, stdout: '' });
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    child.stdout?.on('data', (chunk) => chunks.push(chunk));
    child.on('error', () => done({ status: 1, stdout: '' }));
    child.on('close', (code) => done({ status: code ?? 1, stdout: Buffer.concat(chunks).toString('utf8') }));
    if (stdinText !== null && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdinText);
    }
  });
}

// Stop runs detached in its own process group: a headless 'opencode run'
// shuts down right after the turn ends and SIGTERMs the plugin's children
// (checked live on OpenCode 2.5.1: killed after 11 ms). Its output is not
// used, and MNEMA_HOOK_MAX_MS bounds a run that no parent can stop.
function startMnemaHookDetached(event, payload, cwd) {
  if (!hasMemoryStore(cwd)) return false;
  const resolved = resolveCli(cwd);
  if (!resolved) return false;
  try {
    const child = spawn(resolved.cmd, [...resolved.prefixArgs, 'hook', event, HOOK_FLAG], {
      stdio: ['pipe', 'ignore', 'ignore'],
      detached: process.platform !== 'win32',
      env: { ...process.env, MNEMA_HOOK_MAX_MS: '30000' },
      shell: process.platform === 'win32' && resolved.cmd.toLowerCase().endsWith('.cmd'),
    });
    child.on('error', () => {});
    child.stdin?.on('error', () => {});
    child.stdin?.end(JSON.stringify({ ...payload, cwd }));
    child.unref();
    return true;
  } catch {
    return false;
  }
}

async function runMnemaHook(event, payload, cwd) {
  if (event === 'session-start') {
    invalidateMemoryStoreCache(cwd);
    if (isExcludedDir(cwd)) return null;
  } else if (!hasMemoryStore(cwd)) {
    return null;
  }
  const resolved = resolveCli(cwd);
  if (!resolved) return null;
  const timeoutMs = event === 'stop' || event === 'pre-compact' ? 30000 : 10000;
  const res = await execWithTimeout(
    resolved.cmd,
    [...resolved.prefixArgs, 'hook', event, HOOK_FLAG],
    JSON.stringify({ ...payload, cwd }),
    timeoutMs,
  );
  if (event === 'session-start') invalidateMemoryStoreCache(cwd);
  if (res.status !== 0 || !res.stdout || res.stdout.trim() === '') return null;
  try {
    return JSON.parse(res.stdout);
  } catch {
    return null;
  }
}

function isRtkEnabled() {
  if (process.env.AW_OPENCODE_RTK === '1') return true;
  try {
    if (!isFile(RTK_CONFIG_PATH)) return false;
    const cfg = JSON.parse(readFileSync(RTK_CONFIG_PATH, 'utf8'));
    return cfg?.enabled === true;
  } catch {
    return false;
  }
}

async function rewriteWithRtk(command) {
  if (typeof command !== 'string' || command.trim() === '') return null;
  const res = await execWithTimeout('rtk', ['rewrite', command], null, 3000);
  // rtk rewrite docs specify exit 0, while rtk 0.51.0 exits 3 when rewriting.
  if (res.status !== 0 && res.status !== 3) return null;
  const rewritten = res.stdout.trim();
  return rewritten && rewritten !== command ? rewritten : null;
}

// Tells one user message from the next. The same words sent twice are two prompts, while this callback runs again
// for every model step of one prompt.
function latestUserPromptKey(messages, prompt) {
  const users = messages.filter((msg) => (msg?.role ?? msg?.info?.role) === 'user');
  const last = users[users.length - 1];
  const id = last?.id ?? last?.info?.id;
  return id ? 'id:' + id : users.length + ':' + prompt;
}

function extractLatestUserPrompt(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    const role = msg?.role ?? msg?.info?.role;
    if (role !== 'user') continue;
    const content = msg?.content ?? msg?.parts;
    if (typeof content === 'string' && content.trim() !== '') return content;
    if (Array.isArray(content)) {
      const text = content
        .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('\\n')
        .trim();
      if (text !== '') return text;
    }
    return '';
  }
  return '';
}

let define = (d) => d;
try {
  const mod = await import('@opencode/plugin/promise/plugin');
  if (typeof mod?.define === 'function') define = mod.define;
} catch {}

export const mnemaPluginMarker = PLUGIN_MARKER;

export default define({
  id: ${JSON.stringify(resolvedPluginId)},
  async setup(ctx) {
    const abort = new AbortController();
    const sessionDirCache = new Map();
    const sessionState = new Map();
    let lastCheckedShell = null;

    function getSessionState(sessionID) {
      let state = sessionState.get(sessionID);
      if (!state) {
        state = { booted: false, bootContext: '', lastPromptKey: null, promptContext: [], rules: [], compacted: false, pendingNotes: [] };
        sessionState.set(sessionID, state);
      }
      return state;
    }

    // A guard note is for the next model step. Domain rules stay until compaction: the hook sends them once.
    function keepToolNotes(sessionID, res) {
      const rules = typeof res?.rules === 'string' ? res.rules : '';
      const kept = getSessionState(sessionID).rules;
      if (rules && !kept.includes(rules)) kept.push(rules);
      if (typeof res?.additionalContext === 'string') pushPendingNote(sessionID, res.additionalContext.replace(rules, () => '').trim());
    }

    function pushPendingNote(sessionID, note) {
      if (typeof note !== 'string' || note.trim() === '') return;
      const state = getSessionState(sessionID);
      if (state.pendingNotes.includes(note)) return;
      if (state.pendingNotes.length >= 5) {
        state.pendingNotes.shift();
      }
      state.pendingNotes.push(note);
    }

    async function resolveCwd(sessionID, hintCwd) {
      if (typeof hintCwd === 'string' && hintCwd.trim() !== '') {
        if (sessionID && sessionID !== 'default') sessionDirCache.set(sessionID, hintCwd);
        return hintCwd;
      }
      if (sessionID && sessionID !== 'default' && sessionDirCache.has(sessionID)) {
        return sessionDirCache.get(sessionID);
      }
      if (sessionID && sessionID !== 'default' && typeof ctx?.session?.get === 'function') {
        try {
          const info = await ctx.session.get({ sessionID });
          const dir = info?.location?.directory ?? info?.data?.location?.directory ?? info?.directory ?? info?.cwd;
          if (typeof dir === 'string' && dir.trim() !== '') {
            sessionDirCache.set(sessionID, dir);
            return dir;
          }
        } catch {
          // Fall back to ctx.location.directory / process.cwd().
        }
      }
      if (typeof ctx?.location?.directory === 'string' && ctx.location.directory.trim() !== '') {
        return ctx.location.directory;
      }
      return process.cwd();
    }

    if (typeof ctx?.session?.hook === 'function') {
      ctx.session.hook('context', async (payload) => {
        const sessionID = payload?.sessionID ?? payload?.sessionId ?? payload?.session_id ?? 'default';
        const hintCwd = payload?.location?.directory ?? payload?.directory ?? payload?.cwd;
        const cwd = await resolveCwd(sessionID, hintCwd);
        const state = getSessionState(sessionID);
        if (!state.booted) {
          state.booted = true;
          const source = state.compacted ? 'compact' : 'startup';
          state.compacted = false;
          const boot = await runMnemaHook('session-start', { sessionID, hook_event_name: 'session-start', source }, cwd);
          if (typeof boot?.additionalContext === 'string' && boot.additionalContext.trim() !== '') {
            state.bootContext = boot.additionalContext;
          }
          pushPendingNote(sessionID, boot?.afterCompact);
        }
        const prompt = extractLatestUserPrompt(payload?.messages);
        const promptKey = prompt ? latestUserPromptKey(payload.messages, prompt) : null;
        if (promptKey && promptKey !== state.lastPromptKey) {
          state.lastPromptKey = promptKey;
          const promptRes = await runMnemaHook('user-prompt-submit', { sessionID, prompt, hook_event_name: 'user-prompt-submit' }, cwd);
          // Sent once by the hook, which expects it to stay in the conversation, as in the other apps.
          if (typeof promptRes?.additionalContext === 'string' && promptRes.additionalContext !== '') {
            state.promptContext = [...state.promptContext, promptRes.additionalContext].slice(-12);
          }
          // Once per session: take the branch thread's title when this session
          // picks up other sessions' work. Fail-open: the prompt never waits on it.
          if (typeof promptRes?.sessionTitle === 'string' && promptRes.sessionTitle !== '' && !state.titleSynced
            && sessionID !== 'default' && typeof ctx?.session?.update === 'function') {
            state.titleSynced = true;
            Promise.resolve()
              .then(() => ctx.session.update({ sessionID, title: promptRes.sessionTitle }))
              // An OpenCode without this endpoint, or a busy session: the session
              // keeps its own title. Kept on the session state for debugging.
              .catch((error) => { state.titleSyncError = String(error?.message ?? error); });
          }
        }
        // OpenCode builds the system text anew for every model step, so what must last is added each time.
        if (Array.isArray(payload?.system)) {
          const texts = [state.bootContext, ...state.rules, ...state.promptContext, ...state.pendingNotes.splice(0)];
          for (const text of texts) if (text) payload.system.push({ type: 'text', text });
        }
      });

      ctx.session.hook('compaction', async (payload) => {
        const sessionID = payload?.sessionID ?? payload?.sessionId ?? payload?.session_id ?? 'default';
        const hintCwd = payload?.location?.directory ?? payload?.directory ?? payload?.cwd;
        const cwd = await resolveCwd(sessionID, hintCwd);
        const state = getSessionState(sessionID);
        state.booted = false;
        state.bootContext = '';
        state.rules = [];
        state.promptContext = [];
        state.compacted = true;
        const res = await runMnemaHook('pre-compact', { sessionID, hook_event_name: 'pre-compact' }, cwd);
        if (res?.compactInstructions && Array.isArray(payload?.system)) {
          payload.system.push({ type: 'text', text: res.compactInstructions });
        }
      });
    }

    if (typeof ctx?.tool?.hook === 'function') {
      ctx.tool.hook('execute.before', async (toolCtx) => {
        const sessionID = toolCtx?.sessionID ?? toolCtx?.sessionId ?? toolCtx?.session_id ?? 'default';
        const hintCwd = toolCtx?.location?.directory ?? toolCtx?.cwd;
        const cwd = await resolveCwd(sessionID, hintCwd);
        const res = await runMnemaHook('pre-tool-use', {
          sessionID,
          callID: toolCtx?.callID,
          tool: toolCtx?.tool,
          input: toolCtx?.input,
          hook_event_name: 'pre-tool-use',
        }, cwd);
        if (res?.decision === 'deny' || res?.decision === 'ask') {
          throw new Error(res.reason || 'Blocked by memory guard');
        }
        keepToolNotes(sessionID, res);
        if (BASH_TOOLS.has(toolCtx?.tool) && typeof toolCtx?.input?.command === 'string') {
          if (isRtkEnabled()) {
            const rewritten = await rewriteWithRtk(toolCtx.input.command);
            if (rewritten) {
              toolCtx.input = { ...toolCtx.input, command: rewritten };
            }
          }
          lastCheckedShell = { cmd: toolCtx.input.command, cwd, ts: Date.now() };
        }
      });
    }

    if (typeof ctx?.shell?.hook === 'function') {
      ctx.shell.hook('create.before', async (shellCtx) => {
        const sessionID = shellCtx?.sessionID ?? shellCtx?.sessionId ?? shellCtx?.session_id ?? 'default';
        const cwd = await resolveCwd(sessionID, shellCtx?.cwd);
        const cmd = shellCtx?.command;
        if (
          typeof cmd === 'string'
          && lastCheckedShell
          && lastCheckedShell.cmd === cmd
          && lastCheckedShell.cwd === cwd
          && (Date.now() - lastCheckedShell.ts) < 2000
        ) {
          lastCheckedShell = null;
          return;
        }
        const res = await runMnemaHook('pre-tool-use', {
          sessionID,
          tool: 'Bash',
          input: { command: cmd },
          hook_event_name: 'pre-tool-use',
        }, cwd);
        if (res?.decision === 'deny' || res?.decision === 'ask') {
          throw new Error(res.reason || 'Blocked by memory guard');
        }
        keepToolNotes(sessionID, res);
        if (isRtkEnabled() && typeof cmd === 'string') {
          const rewritten = await rewriteWithRtk(cmd);
          if (rewritten) {
            shellCtx.command = rewritten;
          }
        }
      });
    }

    if (typeof ctx?.event?.subscribe === 'function') {
      void (async () => {
        try {
          // OpenCode 2.5 ends a turn with session.execution.succeeded/failed;
          // session.idle is the older name.
          const sub = await ctx.event.subscribe({ types: ['session.idle', 'session.execution.succeeded', 'session.execution.failed'], signal: abort.signal });
          const stream = sub?.[Symbol.asyncIterator] ? sub : sub?.stream;
          if (!stream?.[Symbol.asyncIterator]) return;
          for await (const ev of stream) {
            if (abort.signal.aborted) break;
            const sessionID = ev?.properties?.sessionID ?? ev?.sessionID ?? ev?.payload?.sessionID ?? ev?.data?.sessionID ?? 'default';
            const hintCwd = ev?.location?.directory ?? ev?.properties?.location?.directory ?? ev?.cwd;
            const cwd = await resolveCwd(sessionID, hintCwd);
            startMnemaHookDetached('stop', { sessionID, hook_event_name: 'stop' }, cwd);
          }
        } catch {
          // Fail open on subscription or abort error.
        }
      })();
    }

    return () => {
      abort.abort();
    };
  },
});
`;
}

export async function inspectOpenCodePlugin(pluginDir, { user = null } = {}) {
  const pkgPath = join(pluginDir, 'package.json');
  const idxPath = join(pluginDir, 'index.mjs');
  const pkg = await readJsonObject(pkgPath);
  let idxText = null;
  let idxInvalid = null;
  try {
    idxText = await readFile(idxPath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') idxInvalid = error.message;
  }

  const exists = pkg.exists || idxText !== null;
  if (!exists) {
    return {
      exists: false,
      installed: false,
      events: [],
      missing: OPENCODE_ENTRIES.map(([name]) => name),
      bins: [],
      nodeBin: null,
      cliBin: null,
      markerFound: false,
      packageValid: false,
      indexValid: false,
      rtkConfig: null,
    };
  }

  let detail = null;
  const packageValid = pkg.exists && !pkg.invalid
    && pkg.value.type === 'module'
    && pkg.value.exports?.['.'] === './index.mjs'
    && pkg.value.exports?.['./server'] === './index.mjs';
  if (!pkg.exists) detail = 'missing package.json';
  else if (pkg.invalid) detail = `package.json: ${pkg.invalid}`;
  else if (!packageValid) detail = 'package.json missing type/exports for ./index.mjs';

  const userMarkers = ['MNEMA_OPENCODE_USER_MEMORY_HOOK', 'AW_OPENCODE_USER_MEMORY_HOOK'];
  const projectMarkers = ['MNEMA_OPENCODE_PROJECT_MEMORY_HOOK', 'AW_OPENCODE_PROJECT_MEMORY_HOOK'];
  const expectedMarkers = user === null
    ? [...userMarkers, ...projectMarkers]
    : (user === false ? projectMarkers : userMarkers);
  const markerFound = typeof idxText === 'string' && expectedMarkers.some((marker) => idxText.includes(marker));
  const hasPluginId = typeof idxText === 'string'
    && /define\(\s*\{\s*id\s*:/.test(idxText);
  const hasHooks = typeof idxText === 'string'
    && idxText.includes("ctx?.session?.hook")
    && idxText.includes("ctx?.tool?.hook")
    && idxText.includes("ctx?.shell?.hook")
    && idxText.includes("ctx?.event?.subscribe");
  const indexValid = idxText !== null && !idxInvalid && markerFound && hasPluginId && hasHooks;
  if (!detail && idxText === null) detail = idxInvalid ? `index.mjs: ${idxInvalid}` : 'missing index.mjs';
  else if (!detail && !markerFound) detail = 'index.mjs missing mnema plugin marker';
  else if (!detail && !hasPluginId) detail = 'index.mjs missing plugin id in define({...})';
  else if (!detail && !hasHooks) detail = 'index.mjs missing required OpenCode plugin hooks';

  let nodeBin = null;
  let cliBin = null;
  if (typeof idxText === 'string') {
    const nodeMatch = idxText.match(/const\s+NODE_BIN\s*=\s*("(?:[^"\\]|\\.)*")/);
    const cliMatch = idxText.match(/const\s+CLI_BIN\s*=\s*("(?:[^"\\]|\\.)*")/);
    if (nodeMatch) {
      try { nodeBin = JSON.parse(nodeMatch[1]) || null; } catch {}
    }
    if (cliMatch) {
      try { cliBin = JSON.parse(cliMatch[1]) || null; } catch {}
    }
  }

  const events = indexValid
    ? OPENCODE_ENTRIES.filter(([, , hookEvent]) => idxText.includes(`'${hookEvent}'`)).map(([name]) => name)
    : [];
  const missing = OPENCODE_ENTRIES.map(([name]) => name).filter((name) => !events.includes(name));
  const installed = packageValid && indexValid && missing.length === 0;

  let rtkConfig = null;
  const rtkJson = await readJsonObject(join(pluginDir, 'rtk.json'));
  if (rtkJson.exists) {
    rtkConfig = rtkJson.invalid ? { exists: true, valid: false, error: rtkJson.invalid } : { exists: true, valid: true, enabled: rtkJson.value.enabled === true };
  }

  return {
    exists: true,
    installed,
    events,
    missing,
    bins: cliBin ? [cliBin] : [],
    nodeBin,
    cliBin,
    markerFound,
    packageValid,
    indexValid,
    rtkConfig,
    ...(detail ? { detail } : {}),
  };
}

async function applyOpenCodePluginFiles(pluginDir, { action, bin, user, dryRun, platform = process.platform, env = process.env, reportedPath = pluginDir } = {}) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const pkgPath = join(pluginDir, 'package.json');
  const idxPath = join(pluginDir, 'index.mjs');
  const pkgCurrent = await readIfFile(pkgPath);
  const idxCurrent = await readIfFile(idxPath);
  const existed = pkgCurrent !== null || idxCurrent !== null;

  if (action === 'uninstall') {
    if (!existed) return { result: 'unchanged', path: reportedPath, reason: 'not installed' };
    if (!dryRun) {
      await rm(pkgPath, { force: true });
      await rm(idxPath, { force: true });
      try {
        const remaining = await readdir(pluginDir);
        if (remaining.length === 0) await rmdir(pluginDir);
      } catch {
        // Ignore if already removed or non-empty.
      }
    }
    return { result: 'removed', path: reportedPath, reason: `${brand.cli} OpenCode plugin removed; opencode.jsonc untouched` };
  }

  const pkgWanted = renderOpenCodePluginPackageJson(env);
  const idxWanted = renderOpenCodePluginIndex({ bin, user, platform, env });
  if (pkgCurrent === pkgWanted && idxCurrent === idxWanted) {
    return { result: 'unchanged', path: reportedPath, reason: 'hooks already installed' };
  }
  const backups = [];
  if (!dryRun) {
    if (user && existed) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const pluginsParent = dirname(pluginDir);
      const pluginDirName = basename(pluginDir);
      await mkdir(pluginsParent, { recursive: true });
      if (pkgCurrent !== null && pkgCurrent !== pkgWanted) {
        const pkgBackup = join(pluginsParent, `${pluginDirName}-package.json${brand.hookBackupSuffix}-${stamp}`);
        await copyFile(pkgPath, pkgBackup);
        backups.push(pkgBackup);
      }
      if (idxCurrent !== null && idxCurrent !== idxWanted) {
        const idxBackup = join(pluginsParent, `${pluginDirName}-index.mjs${brand.hookBackupSuffix}-${stamp}`);
        await copyFile(idxPath, idxBackup);
        backups.push(idxBackup);
      }
    }
    await mkdir(pluginDir, { recursive: true });
    await writeFile(pkgPath, pkgWanted, 'utf8');
    await writeFile(idxPath, idxWanted, 'utf8');
  }
  return {
    result: existed ? 'updated' : 'created',
    path: reportedPath,
    ...(backups.length > 0 ? { backup: backups[0], backups } : {}),
    reason: `${brand.cli} OpenCode plugin for session-start, user-prompt-submit, pre-tool-use, pre-compact, stop; opencode.jsonc untouched`,
  };
}

async function applyOpencodeTarget(root, { action, dryRun, env = process.env }) {
  const hooksPath = resolveBrandForEnv(env, MODULE_BRAND).opencodeHooksPath;
  const pluginDir = join(root, hooksPath);
  const change = await applyOpenCodePluginFiles(pluginDir, { action, user: false, dryRun, env, reportedPath: hooksPath });
  return { target: 'opencode', ...change };
}

async function opencodeTargetStatus(root, env = process.env) {
  const hooksPath = resolveBrandForEnv(env, MODULE_BRAND).opencodeHooksPath;
  const inspected = await inspectOpenCodePlugin(join(root, hooksPath), { user: false });
  return {
    target: 'opencode',
    path: hooksPath,
    installed: inspected.installed,
    events: inspected.events,
    missing: inspected.missing,
    bins: inspected.bins,
    ...(inspected.detail ? { detail: inspected.detail } : {}),
  };
}

function cursorRuleContent(brand = BRAND) {
  if (brand.isAw) {
    return [
      '---',
      'description: Use AW project memory before reading docs; record experiments, traps, decisions, stage, and handoff.',
      'alwaysApply: true',
      '---',
      '',
      '## Project Memory (AW Memory)',
      '',
      '- Check project memory first (`aw-memory search "<topic>"`, CLI first; the `aw-memory` MCP tools too when connected) and verify cited files in code. Code beats memory and docs.',
      '- Read project docs only when the user asks or when editing them.',
      '- Record tested ideas the same turn with `aw-memory attempt "<idea>" --thread <name> --verdict confirmed|disproved|running|inconclusive --result "<numbers>"`.',
      '- Update `aw-memory stage "..."` when the project stage changes and `aw-memory handoff --stdin` before ending unfinished work.',
      '',
    ].join('\n');
  }
  return [
    '---',
    'description: Use Mnema project memory before reading docs; record experiments, traps, decisions, stage, and handoff.',
    'alwaysApply: true',
    '---',
    '',
    '## Project Memory (Mnema)',
    '',
    '- Check project memory first (`mnema search "<topic>"`, CLI first; the `mnema` MCP tools too when connected) and verify cited files in code. Code beats memory and docs.',
    '- Read project docs only when the user asks or when editing them.',
    '- Record tested ideas the same turn with `mnema attempt "<idea>" --thread <name> --verdict confirmed|disproved|running|inconclusive --result "<numbers>"`.',
    '- Update `mnema stage "..."` when the project stage changes and `mnema handoff --stdin` before ending unfinished work.',
    '',
  ].join('\n');
}

const CURSOR_RULE_CONTENT = cursorRuleContent(BRAND);

// The `{ command, args }` an MCP client runs to start the mnema MCP server.
// An npx cache copy is launched through `npx`, a globally installed package
// through its `mnema-mcp` shim, and a dev checkout through this node binary.
// `--root <project>` is appended unless scope is 'user' (a user-level file
// shared by every project) or no root is given.
// The node a dev-checkout MCP entry runs. process.execPath is the resolved
// binary, which for Homebrew is a versioned Cellar path that `brew upgrade`
// and `brew cleanup` delete. When a `node` on PATH is the same binary, its
// stable link (e.g. /opt/homebrew/bin/node) is used instead; anything else
// keeps process.execPath. Windows entries pick their node elsewhere.
export function stableNodePath({ env = process.env, platform = process.platform, execPath = process.execPath } = {}) {
  if (platform === 'win32') return execPath;
  let target;
  try {
    target = realpathSync(execPath);
  } catch {
    return execPath;
  }
  for (const dir of String(env.PATH ?? '').split(':')) {
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, 'node');
    try {
      accessSync(candidate, fsConstants.X_OK);
      if (realpathSync(candidate) === target) return candidate;
    } catch {
      // Not there, not executable, or a broken link: try the next PATH entry.
    }
  }
  return execPath;
}

export function mcpLaunchCommand({ mcpBin = DEFAULT_MCP_BIN, root, scope = 'project', platform = process.platform, env = process.env, nodePath = stableNodePath({ env, platform }) } = {}) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const resolvedMcp = resolveFor(platform, mcpBin);
  const rootArgs = scope === 'user' || !root ? [] : ['--root', resolveFor(platform, root)];
  const onWindows = platform === 'win32';
  // Windows never goes through a shell (cmd would re-read `&` and `%` in the
  // project path): node.exe runs the script directly, and npx is npm's own
  // npx-cli.js next to node.
  if (resolvedMcp.includes('_npx')) {
    const npxArgs = ['-y', `--package=${brand.mcpNpxPackage}`, brand.mcpNpxBin, ...rootArgs];
    if (!onWindows) return { command: 'npx', args: npxArgs };
    return { command: nodePath, args: [win32.join(win32.dirname(nodePath), 'node_modules', 'npm', 'bin', 'npx-cli.js'), ...npxArgs] };
  }
  // npm's global prefix keeps packages under lib/node_modules (Windows: npm/node_modules).
  const pkgPattern = new RegExp(`[\\\\/](lib|npm)[\\\\/]node_modules[\\\\/]${brand.mcpNpxPackage}[\\\\/]`);
  if (!onWindows && (pkgPattern.test(resolvedMcp) || /[\\/](lib|npm)[\\/]node_modules[\\/]mnema[\\/]/.test(resolvedMcp))) {
    return { command: brand.mcpNpxBin, args: rootArgs };
  }
  return { command: nodePath, args: [resolvedMcp, ...rootArgs] };
}

async function backupOnce(path, backupSuffix) {
  try {
    await copyFile(path, `${path}${backupSuffix}`, fsConstants.COPYFILE_EXCL);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

// `mcp` and `rules` pick which half to touch (both by default).
export async function applyCursorExtras(root, { action = 'install', user = false, mcp = true, rules = true, mcpBin = DEFAULT_MCP_BIN, dryRun = false, env = process.env } = {}) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const serverKey = brand.mcpServerKey;
  const cursorRulePath = brand.cursorRulePath;
  const ruleContent = cursorRuleContent(brand);
  const ruleHeading = brand.isAw ? '## Project Memory (AW Memory)' : '## Project Memory (Mnema)';
  const projectRoot = resolve(root);
  const home = resolveHarnessHome(env);
  const mcpPath = user ? join(home, '.cursor', 'mcp.json') : join(projectRoot, CURSOR_MCP_PATH);
  const mcpShown = user ? mcpPath : CURSOR_MCP_PATH;
  const changes = [];

  const currentMcp = mcp ? await readJsonObject(mcpPath) : { exists: false, value: {} };
  if (!mcp) {
    // MCP is opt-in for Cursor; leave its config alone.
  } else if (currentMcp.invalid) {
    changes.push({ target: 'cursor-mcp', path: mcpShown, result: 'skipped', reason: `${currentMcp.invalid}; fix it by hand` });
  } else if (action === 'uninstall') {
    if (!currentMcp.exists) {
      changes.push({ target: 'cursor-mcp', path: mcpShown, result: 'unchanged', reason: 'not installed' });
    } else {
      const nextMcp = structuredClone(currentMcp.value);
      if (nextMcp.mcpServers && typeof nextMcp.mcpServers === 'object' && Object.hasOwn(nextMcp.mcpServers, serverKey)) {
        delete nextMcp.mcpServers[serverKey];
        if (Object.keys(nextMcp.mcpServers).length === 0) delete nextMcp.mcpServers;
      }
      if (JSON.stringify(nextMcp) === JSON.stringify(currentMcp.value)) {
        changes.push({ target: 'cursor-mcp', path: mcpShown, result: 'unchanged', reason: `no ${serverKey} MCP entry` });
      } else {
        if (!dryRun) {
          if (user && currentMcp.exists) await backupOnce(mcpPath, brand.backupSuffix);
          // A project file that held only our entry goes away with it.
          if (!user && Object.keys(nextMcp).length === 0) await rm(mcpPath, { force: true });
          else await writeFile(mcpPath, renderJson(nextMcp), 'utf8');
        }
        changes.push({ target: 'cursor-mcp', path: mcpShown, result: 'removed', reason: `removed ${serverKey} MCP server` });
      }
    }
  } else {
    const nextMcp = structuredClone(currentMcp.value);
    if (!nextMcp.mcpServers || typeof nextMcp.mcpServers !== 'object' || Array.isArray(nextMcp.mcpServers)) nextMcp.mcpServers = {};
    const launch = mcpLaunchCommand({ mcpBin, root: projectRoot, scope: user ? 'user' : 'project', env });
    // Cursor expands ${workspaceFolder} in mcp.json, so the user-level entry follows the open folder.
    nextMcp.mcpServers[serverKey] = user ? { ...launch, args: [...launch.args, '--root', '${workspaceFolder}'] } : launch;
    if (JSON.stringify(nextMcp) === JSON.stringify(currentMcp.value)) {
      changes.push({ target: 'cursor-mcp', path: mcpShown, result: 'unchanged', reason: `${serverKey} MCP server already configured` });
    } else {
      if (!dryRun) {
        await mkdir(dirname(mcpPath), { recursive: true });
        if (user && currentMcp.exists) await backupOnce(mcpPath, brand.backupSuffix);
        await writeFile(mcpPath, renderJson(nextMcp), 'utf8');
      }
      changes.push({ target: 'cursor-mcp', path: mcpShown, result: currentMcp.exists ? 'updated' : 'created', reason: `configured ${serverKey} MCP server` });
    }
  }

  if (!user && rules) {
    const rulePath = join(projectRoot, cursorRulePath);
    const existingRule = await readIfFile(rulePath);
    if (action === 'uninstall') {
      if (existingRule === null || (!existingRule.includes(ruleHeading) && !existingRule.includes('## Project Memory (Mnema)') && !existingRule.includes('## Project Memory (AW Memory)'))) {
        changes.push({ target: 'cursor-rule', path: cursorRulePath, result: 'unchanged', reason: `no ${brand.cli} rule` });
      } else {
        if (!dryRun) await rm(rulePath, { force: true });
        changes.push({ target: 'cursor-rule', path: cursorRulePath, result: 'removed', reason: `removed ${brand.cli} Cursor rule` });
      }
    } else if (existingRule === ruleContent) {
      changes.push({ target: 'cursor-rule', path: cursorRulePath, result: 'unchanged', reason: `${brand.cli} Cursor rule already installed` });
    } else {
      if (!dryRun) {
        await mkdir(dirname(rulePath), { recursive: true });
        await writeFile(rulePath, ruleContent, 'utf8');
      }
      changes.push({ target: 'cursor-rule', path: cursorRulePath, result: existingRule === null ? 'created' : 'updated', reason: 'installed alwaysApply memory rule' });
    }
  }

  return changes;
}

// Installs or removes the gated hooks in a user-level harness settings file.
// A timestamped backup is taken before any change; an unchanged file is not
// touched. Returns { ok, action, dry_run, bin, changes }.
export async function applyUserHooks({ action = 'install', target = 'claude', settingsPath, bin = DEFAULT_MEMORY_BIN, dryRun = false, platform = process.platform, env = process.env, home } = {}) {
  if (target === 'opencode') {
    const pluginDir = resolve(settingsPath ?? opencodeUserPluginDir(env, home));
    const change = await applyOpenCodePluginFiles(pluginDir, { action, bin, user: true, dryRun, platform, env, reportedPath: pluginDir });
    return { ok: true, action, dry_run: dryRun, bin, changes: [{ target, ...change }] };
  }
  const codex = target === 'codex';
  const cursor = target === 'cursor';
  const copilot = target === 'copilot';
  const antigravity = target === 'antigravity';
  let defaultPath = userSettingsPath(env, home);
  if (codex) defaultPath = codexUserSettingsPath(env, home);
  else if (cursor) defaultPath = cursorUserSettingsPath(env, home);
  else if (copilot) defaultPath = copilotUserSettingsPath(env, home);
  else if (antigravity) defaultPath = antigravityUserSettingsPath(env, home);
  const path = resolve(settingsPath ?? defaultPath);
  const base = { target, path };
  const done = (change) => ({ ok: true, action, dry_run: dryRun, bin, changes: [{ ...base, ...change }] });
  const current = await readJsonObject(path);
  const repair = codex || antigravity || cursor || copilot ? 'correct the configuration before reinstalling' : 'fix it or add the hooks by hand';
  if (current.invalid) return done({ result: 'skipped', reason: `${current.invalid}; ${repair}` });
  if (action === 'uninstall' && !current.exists) return done({ result: 'unchanged', reason: 'not installed' });
  let next;
  try {
    if (antigravity) {
      next = action === 'install'
        ? mergeAntigravitySettings(current.value, (event, timeout) => antigravityUserHookEntry(event, timeout, bin, { platform, env }), { env })
        : removeAntigravitySettings(current.value, { env });
    } else if (cursor) {
      next = action === 'install'
        ? mergeCursorSettings(current.value, (event, timeout) => cursorUserHookEntry(event, timeout, bin, { platform, env }))
        : removeCursorSettings(current.value);
    } else if (copilot) {
      next = action === 'install'
        ? mergeCopilotSettings(current.value, (event, timeout) => copilotUserHookEntry(event, timeout, bin, { platform, env }))
        : removeCopilotSettings(current.value);
    } else {
      const entries = codex ? CODEX_USER_ENTRIES : CLAUDE_ENTRIES;
      const ownsCommand = codex ? isCodexUserHookCommand : isMnemaHookCommand;
      const buildEntry = codex
        ? (event, timeout, entryBin) => codexUserHookEntry(event, timeout, entryBin, { platform, env })
        : hookEntry;
      next = action === 'install'
        ? mergeHookSettings(current.value, entries, codex ? resolve(bin) : bin, { gate: true, ownsCommand, buildEntry, env })
        : removeHookSettings(current.value, ownsCommand);
    }
  } catch (error) {
    return done({ result: 'skipped', reason: `${error.message}; ${repair}` });
  }
  if (JSON.stringify(next) === JSON.stringify(current.value)) {
    return done({ result: 'unchanged', reason: action === 'install' ? 'hooks already installed' : 'no mnema hooks' });
  }
  let backup;
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  if (!dryRun) {
    if (current.exists) {
      backup = `${path}${brand.hookBackupSuffix}-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      await copyFile(path, backup);
    }
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, renderJson(next), 'utf8');
  }
  const result = action === 'install' ? (current.exists ? 'updated' : 'created') : 'removed';
  let reason = action === 'install' ? `gated ${brand.cli} hooks for every project; other settings and hooks kept` : `${brand.cli} hooks removed; other settings and hooks kept`;
  if (codex && action === 'install') reason += '; Codex reviews new or changed definitions in /hooks';
  return done({ result, ...(backup ? { backup } : {}), reason });
}

function inspectJsonHookGroups(value, entries, ownsCommand = isMnemaHookCommand) {
  const groups = value?.hooks && typeof value.hooks === 'object' ? value.hooks : {};
  const events = [];
  const bins = new Set();
  for (const [eventName, , event] of entries) {
    const hooks = (Array.isArray(groups[eventName]) ? groups[eventName] : []).flatMap((group) => (Array.isArray(group?.hooks) ? group.hooks : []));
    const ours = hooks.find((hook) => ownsCommand(hook?.command) && hook.command.includes(`hook ${event}`));
    if (ours) {
      events.push(eventName);
      bins.add(hookCommandBin(ours.command));
    }
  }
  return {
    installed: events.length === entries.length,
    events,
    missing: entries.map(([eventName]) => eventName).filter((name) => !events.includes(name)),
    bins: [...bins].filter(Boolean),
  };
}

async function jsonTargetStatus(root, target, relativePath, entries) {
  const current = await readJsonObject(join(root, relativePath));
  if (current.invalid) return { target, path: relativePath, installed: false, detail: current.invalid, bins: [] };
  return {
    target,
    path: relativePath,
    ...inspectJsonHookGroups(current.value, entries, isMnemaHookCommand),
  };
}

const USER_HOOK_TARGET_SPECS = Object.freeze({
  claude: { pathFn: userSettingsPath, entries: CLAUDE_ENTRIES, inspect: (value) => inspectJsonHookGroups(value, CLAUDE_ENTRIES, isMnemaHookCommand) },
  codex: { pathFn: codexUserSettingsPath, entries: CODEX_USER_ENTRIES, inspect: (value) => inspectJsonHookGroups(value, CODEX_USER_ENTRIES, isCodexUserHookCommand) },
  cursor: { pathFn: cursorUserSettingsPath, entries: CURSOR_ENTRIES, inspect: (value) => inspectCursorHooks(value) },
  copilot: { pathFn: copilotUserSettingsPath, entries: COPILOT_ENTRIES, inspect: (value) => inspectCopilotHooks(value) },
  antigravity: {
    pathFn: antigravityUserSettingsPath,
    entries: ANTIGRAVITY_ENTRIES,
    inspect: (value) => inspectAntigravityHooks(value, (cmd) => isMnemaHookCommand(cmd) || isAntigravityUserHookCommand(cmd)),
  },
  opencode: {
    pathFn: opencodeUserPluginDir,
    entries: OPENCODE_ENTRIES,
    isPluginDir: true,
  },
});

async function userTargetStatus(target, { env, home }) {
  const spec = USER_HOOK_TARGET_SPECS[target];
  const path = spec.pathFn(env, home);
  if (spec.isPluginDir) {
    const inspected = await inspectOpenCodePlugin(path, { user: true });
    return {
      path,
      installed: inspected.installed,
      events: inspected.events,
      missing: inspected.missing,
      bins: inspected.bins,
      ...(inspected.detail ? { detail: inspected.detail } : {}),
    };
  }
  const current = await readJsonObject(path);
  if (current.invalid) {
    return {
      installed: false,
      path,
      events: [],
      missing: spec.entries.map(([name]) => name),
      bins: [],
      detail: current.invalid,
    };
  }
  return { path, ...spec.inspect(current.value) };
}

// ---------------------------------------------------------------------------
// Git hooks

// Absolute hooks directory (honours core.hooksPath and worktrees), or null
// when the root is not a git work tree or git is missing.
export async function gitHooksDir(root) {
  try {
    const { stdout } = await execFile('git', ['rev-parse', '--git-path', 'hooks'], { cwd: root });
    const path = stdout.trim();
    return isAbsolute(path) ? path : resolve(root, path);
  } catch (error) {
    if (error.code === 'ENOENT' || typeof error.code === 'number') return null;
    throw error;
  }
}

// Marks a clone whose git hooks the user removed (or never wanted), so nightly
// upkeep does not put them back. It lies in the common git directory: never
// committed, and shared by the clone's linked worktrees.
const GIT_HOOKS_OFF_FILENAME = 'mnema-git-hooks-off';

async function gitHooksOffPath(root) {
  try {
    const { stdout } = await execFile('git', ['rev-parse', '--git-common-dir'], { cwd: root });
    return resolve(root, stdout.trim(), GIT_HOOKS_OFF_FILENAME);
  } catch (error) {
    if (error.code === 'ENOENT' || typeof error.code === 'number') return null;
    throw error;
  }
}

export async function setGitHooksOff(root, off) {
  const path = await gitHooksOffPath(root);
  if (path === null) return;
  if (off) await writeFile(path, 'Git hooks were removed here; `hooks install --hooks git` turns them on again.\n', 'utf8');
  else await rm(path, { force: true });
}

async function gitHooksAreOff(root) {
  const path = await gitHooksOffPath(root);
  return path !== null && await fileKind(path) !== null;
}

async function realpathOrNull(path) {
  try {
    return await realpath(path);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

function insideDir(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

// True when `hooksDir` is a git-tracked directory of the work tree (typically
// core.hooksPath=.githooks): writing a hook there would dirty the worktree
// with an untracked file, so installers must skip it. The default hooks dir
// (inside the git dir/common dir) and directories outside the work tree are
// never "tracked". Resolves symlinks so /tmp vs /private/tmp compare equal.
export async function isTrackedHooksDir(root, hooksDir) {
  if (!hooksDir) return false;
  const realRoot = await realpathOrNull(resolve(root));
  if (realRoot === null) return false;
  // The dir may not exist yet: resolve its nearest existing ancestor.
  let probe = resolve(hooksDir);
  const tail = [];
  let realHooks = await realpathOrNull(probe);
  while (realHooks === null && dirname(probe) !== probe) {
    tail.unshift(basename(probe));
    probe = dirname(probe);
    realHooks = await realpathOrNull(probe);
  }
  if (realHooks === null) return false;
  realHooks = join(realHooks, ...tail);
  if (!insideDir(realRoot, realHooks)) return false;
  const common = await gitCommonDir(resolve(root));
  const gitDirs = [join(resolve(root), '.git'), common].filter(Boolean);
  for (const dir of gitDirs) {
    const realGit = await realpathOrNull(dir);
    if (realGit !== null && insideDir(realGit, realHooks)) return false;
  }
  const rel = relative(realRoot, realHooks).split(/[\\/]/).join('/');
  if (rel === '') return false;
  try {
    const { stdout } = await execFile('git', ['ls-files', '--', rel], { cwd: realRoot });
    return stdout.trim().length > 0;
  } catch (error) {
    if (error.code === 'ENOENT' || typeof error.code === 'number') return false;
    throw error;
  }
}

// The git hook script. It runs a chained pre-existing hook first and keeps
// its exit status, then resolves the CLI via the portable chain and runs it;
// a missing node or CLI fails open.
export function renderGitHook(name, bin = DEFAULT_MEMORY_BIN, env = process.env) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const blocking = name === 'pre-commit';
  const fallback = bin ? `elif b="${escapeInQuotes(bin)}"; [ -f "$b" ]; then set -- node "$b"` : null;
  return [
    '#!/bin/sh',
    `${brand.gitHookMarker} (${name}). Installed by \`${brand.cli} hooks install\`; remove with \`${brand.cli} hooks uninstall\`.`,
    `# A hook that existed before is kept as ${name}${brand.chainedSuffix} and runs first.`,
    'hook_dir=$(dirname "$0")',
    'status=0',
    `if [ -x "$hook_dir/${name}${brand.chainedSuffix}" ]; then`,
    `  "$hook_dir/${name}${brand.chainedSuffix}" "$@" || status=$?`,
    'fi',
    ...(blocking ? ['[ "$status" -eq 0 ] || exit "$status"'] : []),
    gitDirLookup('$PWD'),
    resolveChain({ fallback, missing: 'set --', brand }),
    'if [ $# -gt 0 ] && { [ "$1" != node ] || command -v node >/dev/null 2>&1; }; then',
    blocking
      ? `  "$@" hook ${name} </dev/null || exit $?`
      : `  "$@" hook ${name} </dev/null >/dev/null 2>&1 || true`,
    'fi',
    'exit "$status"',
    '',
  ].join('\n');
}

async function fileKind(path) {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) return 'symlink';
    return info.isFile() ? 'file' : 'other';
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function readIfFile(path) {
  return (await fileKind(path)) === 'file' ? readFile(path, 'utf8') : null;
}

function displayPath(root, path) {
  const inside = relative(root, path).replace(/\\/g, '/');
  return inside.startsWith('../') || isAbsolute(inside) ? path : inside;
}

async function writeExecutable(path, contents) {
  await writeFile(path, contents, 'utf8');
  await chmod(path, 0o755);
}

const MANAGED_GIT_HOOK_MARKERS = Object.freeze(['# mnema managed hook', '# aw-memory managed hook']);
const CHAINED_SUFFIXES = Object.freeze(['.mnema-chained', '.aw-chained']);

export function isManagedGitHook(text) {
  return typeof text === 'string' && MANAGED_GIT_HOOK_MARKERS.some((marker) => text.includes(marker));
}

async function existingChainedHookPath(path, preferredSuffix) {
  const suffixes = [preferredSuffix, ...CHAINED_SUFFIXES.filter((s) => s !== preferredSuffix)];
  for (const suffix of suffixes) {
    const candidate = `${path}${suffix}`;
    if (await fileKind(candidate) === 'file') return candidate;
  }
  return null;
}

async function installGitHook(root, dir, target, name, { bin, dryRun, env = process.env }) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const path = join(dir, name);
  const chained = `${path}${brand.chainedSuffix}`;
  const shown = displayPath(root, path);
  const wanted = renderGitHook(name, bin, env);
  if (await isTrackedHooksDir(root, dir)) {
    return { target, path: shown, result: 'skipped', reason: `${TRACKED_HOOKSPATH_REASON} (${displayPath(root, dir)}); add the ${name} hook by hand: run \`${brand.cli} hook ${name}\` from it` };
  }
  const kind = await fileKind(path);

  if (kind === null) {
    if (!dryRun) {
      await mkdir(dir, { recursive: true });
      await writeExecutable(path, wanted);
    }
    return { target, path: shown, result: 'created', reason: `${name} hook` };
  }
  if (kind !== 'file') {
    return { target, path: shown, result: 'skipped', reason: `existing ${name} is a ${kind}; chain ${brand.cli} into it by hand` };
  }
  const existing = await readFile(path, 'utf8');
  if (isManagedGitHook(existing)) {
    if (existing === wanted) return { target, path: shown, result: 'unchanged', reason: 'hook already installed' };
    if (!dryRun) await writeExecutable(path, wanted);
    return { target, path: shown, result: 'updated', reason: `${name} hook refreshed` };
  }
  if (await fileKind(chained) !== null) {
    return { target, path: shown, result: 'skipped', reason: `${name}${brand.chainedSuffix} already exists; resolve it by hand` };
  }
  if (!dryRun) {
    await rename(path, chained);
    await writeExecutable(path, wanted);
  }
  return { target, path: shown, result: 'chained', reason: `existing ${name} kept as ${name}${brand.chainedSuffix} and run first` };
}

async function uninstallGitHook(root, dir, target, name, { dryRun, env = process.env }) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const path = join(dir, name);
  const shown = displayPath(root, path);
  const existing = await readIfFile(path);
  if (existing === null || !isManagedGitHook(existing)) {
    return { target, path: shown, result: 'unchanged', reason: `no ${brand.cli} hook` };
  }
  const chained = await existingChainedHookPath(path, brand.chainedSuffix);
  if (!dryRun) {
    await rm(path);
    if (chained) await rename(chained, path);
  }
  return { target, path: shown, result: 'removed', reason: chained ? `original ${name} restored` : `${name} hook removed` };
}

async function gitHookStatus(root, dir, target, name, env = process.env) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const path = join(dir, name);
  const existing = await readIfFile(path);
  const installed = existing !== null && isManagedGitHook(existing);
  const bin = installed ? fallbackBin(existing) : null;
  return {
    target,
    path: displayPath(root, path),
    installed,
    chained: installed && (await existingChainedHookPath(path, brand.chainedSuffix)) !== null,
    bins: bin ? [bin] : [],
    detail: existing !== null && !installed ? `a ${name} hook that is not ${brand.cli}'s exists` : undefined,
  };
}

// ---------------------------------------------------------------------------
// Command shim

// The per-clone shim. Its install-time path comes first, so a project pinned
// to one checkout stays pinned; when that path is gone it falls back to the
// hook chain. `-ef` skips a CLI on PATH that is this shim itself.
export function renderShim(bin = DEFAULT_MEMORY_BIN, env = process.env) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const ignoreHint = brand.isAw ? '.aw/memory/.gitignore' : '.mnema/.gitignore';
  return [
    '#!/bin/sh',
    `${brand.shimMarker}. Installed by \`${brand.cli} hooks install\`; removed by \`${brand.cli} hooks uninstall\`.`,
    `# Per clone and ignored by ${ignoreHint}.`,
    `if [ -n "\${${brand.binEnvVar}:-}" ] && [ -f "$${brand.binEnvVar}" ]; then exec node "$${brand.binEnvVar}" "$@"; fi`,
    `b="${escapeInQuotes(bin)}"`,
    'if [ -f "$b" ]; then exec node "$b" "$@"; fi',
    `p=$(command -v ${brand.cli} 2>/dev/null)`,
    'if [ -n "$p" ] && ! [ "$p" -ef "$0" ]; then exec "$p" "$@"; fi',
    `if [ -x "$HOME/.agents/bin/${brand.cli}" ] && ! [ "$HOME/.agents/bin/${brand.cli}" -ef "$0" ]; then exec "$HOME/.agents/bin/${brand.cli}" "$@"; fi`,
    `echo "${brand.cli} is not installed on this machine ($b is gone and no ${brand.cli} is on PATH): see ${brand.installDocs}" >&2`,
    'exit 1',
    '',
  ].join('\n');
}

async function applyShim(root, { action, bin, dryRun, env = process.env }) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const explicitStore = nonEmpty(env?.MNEMA_STORE_DIR)
    ? env.MNEMA_STORE_DIR.trim()
    : (nonEmpty(env?.AW_MEMORY_STORE_DIR) ? env.AW_MEMORY_STORE_DIR.trim() : '');
  const shimRel = brand.isAw && !explicitStore
    ? brand.shimPath
    : resolveStoreLayout(root, {
      ...env,
      ...(explicitStore && !nonEmpty(env?.MNEMA_STORE_DIR) ? { MNEMA_STORE_DIR: explicitStore } : {}),
      ...(hasExplicitCli(env) ? {} : { MNEMA_CLI_NAME: brand.cli }),
    }).shimPath;
  const path = join(root, shimRel);
  const unsafeDir = await unsafeWriteTarget(dirname(path));
  if (unsafeDir) return { path: shimRel, result: 'skipped', reason: `${dirname(shimRel)} ${unsafeDir}, so ${brand.cli} does not write through it` };
  const unsafe = await unsafeWriteTarget(path);
  if (unsafe) return { path: shimRel, result: 'skipped', reason: `${shimRel} ${unsafe}, so ${brand.cli} does not write through it` };
  const existing = await readIfFile(path);
  if (action === 'uninstall') {
    if (existing === null || !existing.includes(brand.shimMarker)) return { path: shimRel, result: 'unchanged', reason: `no ${brand.cli} shim` };
    if (!dryRun) await rm(path);
    return { path: shimRel, result: 'removed', reason: 'command shim removed' };
  }
  const wanted = renderShim(bin, env);
  if (existing === wanted) return { path: shimRel, result: 'unchanged', reason: 'command shim already installed' };
  if (existing !== null && !existing.includes(brand.shimMarker)) return { path: shimRel, result: 'skipped', reason: `a file that is not ${brand.cli}'s shim exists there` };
  if (!dryRun) {
    await mkdir(dirname(path), { recursive: true });
    await writeExecutable(path, wanted);
  }
  return { path: shimRel, result: existing === null ? 'created' : 'updated', reason: `runs ${brand.cli} for this project without a PATH entry` };
}

// Writes the project shim when missing or stale; leaves a foreign file alone.
// store.mjs calls this from init on every write, which makes it the repair
// point for existing projects, so it also adds the committed team files.
// Store writes from Codex user hooks (recover: false) never reach it: they
// may run in a project the user has not trusted (store.mjs initMemoryProject).
// A file that cannot be written safely is skipped, never thrown, and
// SessionStart (hooks.mjs ensureTeamFilesQuietly) logs why.
export async function ensureShim(root, { bin = DEFAULT_MEMORY_BIN, env = process.env } = {}) {
  const projectRoot = resolve(root);
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  await applyPin(projectRoot, { action: 'install', bin, dryRun: false, overwrite: false, env });
  let shim = null;
  if (brand.isAw) {
    const explicitStore = nonEmpty(env?.MNEMA_STORE_DIR) ? env.MNEMA_STORE_DIR.trim() : '';
    const awMemExists = await fileKind(join(projectRoot, '.aw', 'memory')) !== null;
    if (awMemExists || explicitStore === '.aw/memory') {
      const shimEnv = awMemExists && !explicitStore ? { ...env, MNEMA_STORE_DIR: '.aw/memory' } : env;
      shim = await applyShim(projectRoot, { action: 'install', bin: await readPin(projectRoot, env) ?? bin, dryRun: false, env: shimEnv });
    }
  } else {
    // The shim (for people) names the same CLI as the pin.
    shim = await applyShim(projectRoot, { action: 'install', bin: await readPin(projectRoot, env) ?? bin, dryRun: false, env });
  }
  await ensureTeamFiles(projectRoot, { env });
  return shim;
}

// ---------------------------------------------------------------------------
// Committed team files

export const MEMORY_GITIGNORE_PATH = BRAND.isAw ? '.aw/memory/.gitignore' : '.mnema/.gitignore';
export const GITATTRIBUTES_PATH = '.gitattributes';
// Machine-local files under the memory store dir. Today they all live in cache/; the
// names are listed too so a file written beside the ledger by an older or
// future version is still never committed. `schemas.lock.json` is shared and
// does not match `*.lock`.
export const MEMORY_GITIGNORE_LINES = Object.freeze([
  'cache/', '*.lock', 'hook-state*', 'hook.log*', 'recovery.jsonl', 'schedule.log',
  'upkeep-last.json', 'upkeep-attempt.json', 'retention-last.json', 'freshness.jsonl', '.DS_Store',
]);
// JSONL ledgers merge by record id through `<cli> merge-driver`
// (ledger-merge.mjs), configured per clone in the repo-local git config.
// Where the driver is not configured git falls back to its text merge, a
// visible conflict; never a silent union (which duplicated edited records).
export const LEDGER_MERGE_DRIVER = BRAND.mergeDriver;
export const GITATTRIBUTES_LINE = BRAND.isAw ? `.aw/memory/*.jsonl merge=${LEDGER_MERGE_DRIVER}` : `.mnema/*.jsonl merge=${LEDGER_MERGE_DRIVER}`;
// What earlier versions wrote; replaced in place, never left beside the new line.
const OLD_UNION_LINE = BRAND.isAw ? '.aw/memory/*.jsonl merge=union' : '.mnema/*.jsonl merge=union';
const OLD_UNION_HEADER = `# ${BRAND.cli}: append-only ledgers merge by union`;
// The version in the name marks the driver command below; bump it when the
// command changes so existing clones are rewritten.
const DRIVER_NAME = `${BRAND.cli} ledger merge v2`;

// The git merge driver command, run by sh from the work tree with %O %A %B
// %P already quoted by git. Same chain as the hooks (never a working-tree
// file). When no CLI is found, or the driver fails (an older CLI without
// `merge-driver`, or input it cannot parse, in which case it leaves %A
// alone), `git merge-file` writes a normal conflict with markers; its exit
// status (the conflict count) tells git whether the file still conflicts.
export function mergeDriverCommand(env = process.env) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const missing = `set --; echo "${brand.cli} merge driver: ${brand.cli} is not installed on this machine, so this is a plain text merge (see ${brand.installDocs})" >&2`;
  return [
    'g=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)',
    resolveChain({ missing, brand }),
    'if [ $# -gt 0 ] && "$@" merge-driver %O %A %B %P; then exit 0; fi',
    'git merge-file -L ours -L base -L theirs %A %O %B',
  ].join('; ');
}

// Spacing-insensitive form of a line, for comparisons.
function normalizedLine(line) {
  return line.trim().split(/\s+/).join(' ');
}

// The new text of one team file, or null when nothing changes. Keeps the
// file's line ending (CRLF stays CRLF), replaces lines earlier mnema versions
// wrote, and appends the missing wanted lines under the header.
function updatedTeamText(current, { wanted, header, replaces }) {
  const eol = current?.includes('\r\n') ? '\r\n' : '\n';
  const lines = current === null || current === '' ? [] : current.split(/\r?\n/);
  if (lines.length > 0 && lines.at(-1) === '') lines.pop();
  const seen = new Set();
  const next = [];
  for (const line of lines) {
    const replacement = replaces[normalizedLine(line)];
    const kept = replacement ?? line;
    // A replaced line that is already present elsewhere is dropped.
    if (replacement !== undefined && seen.has(normalizedLine(replacement))) continue;
    seen.add(normalizedLine(kept));
    next.push(kept);
  }
  const missing = wanted.filter((line) => !seen.has(normalizedLine(line)));
  if (missing.length > 0) next.push(...(seen.has(normalizedLine(header)) ? [] : [header]), ...missing);
  const text = `${next.join(eol)}${eol}`;
  return text === current ? null : { text, missing };
}

// Why a file mnema would write must be left alone, or null when it is safe:
// a symlink or a hard-linked file could make the write land outside the
// project (a cloned repository controls both), so neither is ever written
// through. A missing file is safe (it is created).
async function unsafeWriteTarget(path) {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) return 'is a symlink';
    if (info.isFile() && info.nlink > 1) return 'is a hard-linked file';
    return null;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// Writes `text` to `path` atomically with the existing file's mode. The
// caller has checked unsafeWriteTarget; the rename replaces the file itself.
async function writeTeamFile(path, text) {
  let mode;
  try {
    mode = (await lstat(path)).mode & 0o777;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await atomicWriteFile(path, text, { mode, fsync: false });
}

async function ensureTeamFile(projectRoot, spec, dryRun) {
  const { path } = spec;
  const target = join(projectRoot, path);
  const unsafe = await unsafeWriteTarget(target);
  if (unsafe) return { path, result: 'skipped', reason: `${path} ${unsafe}, so mnema does not write through it; add ${spec.wanted.join(', ')} by hand` };
  let current = null;
  try {
    if (!(await stat(target)).isFile()) return { path, result: 'skipped', reason: `${path} is not a file; add ${spec.wanted.join(', ')} by hand` };
    current = await readFile(target, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const update = updatedTeamText(current, spec);
  if (update === null) return { path, result: 'unchanged', reason: 'already present' };
  if (!dryRun) await writeTeamFile(target, update.text);
  const reason = update.missing.length > 0 ? `adds ${update.missing.join(', ')}` : 'replaces lines an earlier mnema wrote';
  return { path, result: current === null ? 'created' : 'updated', reason };
}

// The git common dir for a project root, without starting git: `.git`, or
// for a linked worktree (`.git` is a file) the main repository's through
// `gitdir:` and `commondir`. Null outside git.
export async function gitCommonDir(projectRoot) {
  const dotGit = join(projectRoot, '.git');
  const kind = await fileKind(dotGit);
  if (kind === null || kind === 'symlink') return null;
  if (kind !== 'file') return dotGit;
  const pointer = (await readFile(dotGit, 'utf8')).match(/^gitdir:\s*(.+)$/m);
  if (!pointer) return null;
  const gitDir = resolve(projectRoot, pointer[1].trim());
  if (await fileKind(gitDir) === 'symlink') return null;
  const commondirPath = join(gitDir, 'commondir');
  if (await fileKind(commondirPath) === 'symlink') return null;
  try {
    const common = (await readFile(commondirPath, 'utf8')).trim();
    const resolvedCommon = resolve(gitDir, common);
    if (await fileKind(resolvedCommon) === 'symlink') return null;
    return resolvedCommon;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return gitDir;
  }
}

// The repo-local git config file (shared by linked worktrees), or null.
async function gitConfigPath(projectRoot) {
  const common = await gitCommonDir(projectRoot);
  return common === null ? null : join(common, 'config');
}

// The CLI path this clone is pinned to, or null (no pin, or not git).
export async function readPin(root, env = process.env) {
  const common = await gitCommonDir(resolve(root));
  if (common === null) return null;
  const pinFile = resolveBrandForEnv(env, MODULE_BRAND).pinFilename;
  const text = await readIfFile(join(common, pinFile));
  const path = text?.split(/\r?\n/)[0].trim();
  return path || null;
}

// Writes the pin. An explicit install (`overwrite`) pins this clone to the
// installing checkout; an implicit write (init on every store write) only
// fills a missing or dangling pin, so a pinned project stays on its pin even
// when another checkout's CLI writes to it.
export async function applyPin(root, { action, bin, dryRun, overwrite, env = process.env }) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const pinFile = brand.pinFilename;
  const common = await gitCommonDir(root);
  const path = `.git/${pinFile}`;
  if (common === null) return { path, result: 'skipped', reason: 'not a git work tree' };
  const target = join(common, pinFile);
  const current = await readPin(root, env);
  if (action === 'uninstall') {
    if (current === null) return { path, result: 'unchanged', reason: 'no pin' };
    if (!dryRun) await rm(target, { force: true });
    return { path, result: 'removed', reason: 'pin removed' };
  }
  if (current === bin) return { path, result: 'unchanged', reason: 'pinned to this checkout' };
  if (current !== null && !overwrite && await fileKind(current) === 'file') return { path, result: 'unchanged', reason: `kept the existing pin ${current}` };
  const unsafe = await unsafeWriteTarget(target);
  if (unsafe) return { path, result: 'skipped', reason: `${path} ${unsafe}, so ${brand.cli} does not write through it` };
  if (!dryRun) await atomicWriteFile(target, `${bin}\n`, { fsync: false });
  return { path, result: current === null ? 'created' : 'updated', reason: `hooks and the merge driver in this clone run ${bin}` };
}

// True when the config text already holds this version of the driver.
function driverConfigured(configText, brand = BRAND) {
  const driverName = `${brand.cli} ledger merge v2`;
  const start = configText.indexOf(`[merge "${brand.mergeDriver}"]`);
  if (start === -1) return false;
  const nextSection = configText.indexOf('\n[', start + 1);
  const section = configText.slice(start, nextSection === -1 ? undefined : nextSection);
  return section.includes(driverName) && section.includes('merge-driver %O %A %B %P');
}

async function ensureMergeDriver(projectRoot, dryRun, env = process.env) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const driver = brand.mergeDriver;
  const driverName = `${brand.cli} ledger merge v2`;
  const path = '.git/config';
  const config = await gitConfigPath(projectRoot);
  if (config === null) return { path, result: 'skipped', reason: 'not a git work tree' };
  let text = null;
  try {
    text = await readFile(config, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (text !== null && driverConfigured(text, brand)) return { path, result: 'unchanged', reason: `${driver} merge driver configured` };
  const unsafe = await unsafeWriteTarget(config);
  if (unsafe) return { path, result: 'skipped', reason: `${path} ${unsafe}, so ${brand.cli} does not write through it` };
  const existed = text !== null && text.includes(`[merge "${driver}"]`);
  if (!dryRun) {
    try {
      await execFile('git', ['config', '--file', config, `merge.${driver}.name`, driverName]);
      await execFile('git', ['config', '--file', config, `merge.${driver}.driver`, mergeDriverCommand(env)]);
    } catch (error) {
      // Without git the attribute stays and merges fall back to a visible
      // text conflict, so this is reported, not thrown.
      return { path, result: 'skipped', reason: `could not set the merge driver (${error.code === 'ENOENT' ? 'git is not installed' : error.message.split('\n')[0]})` };
    }
  }
  return { path, result: existed ? 'updated' : 'created', reason: `repo-local merge.${driver} driver (${brand.cli} merge-driver)` };
}

async function hasStoreMarkers(projectRoot, layout) {
  return (await fileKind(join(projectRoot, ...layout.events))) !== null
    || (await fileKind(join(projectRoot, ...layout.policy))) !== null
    || (await fileKind(join(projectRoot, ...layout.inbox))) !== null;
}

// Puts the team setup in place: the missing lines of `<storeDir>/.gitignore`
// and `.gitattributes` (created when absent; the user's own lines kept; an
// earlier `merge=union` line replaced) and the repo-local merge driver.
// Does nothing when the project has no memory store, so it never opts a
// project into memory.
export async function ensureTeamFiles(root, { dryRun = false, storeDir = null, env = process.env } = {}) {
  const projectRoot = resolve(root);
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const explicitStore = nonEmpty(storeDir)
    ? storeDir.trim()
    : (nonEmpty(env?.MNEMA_STORE_DIR)
      ? env.MNEMA_STORE_DIR.trim()
      : (nonEmpty(env?.AW_MEMORY_STORE_DIR) ? env.AW_MEMORY_STORE_DIR.trim() : null));
  const layoutEnv = hasExplicitCli(env) ? env : { ...env, MNEMA_CLI_NAME: brand.cli };
  let layout = null;
  if (explicitStore) {
    const candidate = resolveStoreLayout(projectRoot, { ...layoutEnv, MNEMA_STORE_DIR: explicitStore });
    if (await hasStoreMarkers(projectRoot, candidate)) layout = candidate;
  } else {
    const candidates = brand.isAw ? ['.aw/memory', '.mnema'] : ['.mnema', '.aw/memory'];
    for (const dir of candidates) {
      const candidate = resolveStoreLayout(projectRoot, { ...layoutEnv, MNEMA_STORE_DIR: dir });
      if (await hasStoreMarkers(projectRoot, candidate)) {
        layout = candidate;
        break;
      }
    }
  }
  if (!layout) return [];
  const unionLine = `${layout.dirPosix}/*.jsonl merge=union`;
  const unionHeader = `# ${brand.cli}: append-only ledgers merge by union`;
  const attrHeader = `# ${brand.cli}: ledgers merge by record id (${brand.cli} merge-driver, set per clone)`;
  const specs = [
    { path: layout.gitignorePath, wanted: MEMORY_GITIGNORE_LINES, header: `# ${brand.cli}: machine-local files; the ledgers, policy, and projections are shared`, replaces: {} },
    {
      path: GITATTRIBUTES_PATH,
      wanted: [layout.gitattributesLine],
      header: attrHeader,
      replaces: {
        [unionLine]: layout.gitattributesLine,
        [layout.gitattributesLine]: layout.gitattributesLine,
        // One ledger rule with the current brand's driver, whichever brand wrote the other line.
        [`${layout.dirPosix}/*.jsonl merge=aw-ledger`]: layout.gitattributesLine,
        [`${layout.dirPosix}/*.jsonl merge=mnema-ledger`]: layout.gitattributesLine,
        [unionHeader]: attrHeader,
        ...(brand.isAw ? { '# mnema: append-only ledgers merge by union': attrHeader } : {}),
      },
    },
  ];
  const changes = [];
  for (const spec of specs) changes.push(await ensureTeamFile(projectRoot, spec, dryRun));
  changes.push(await ensureMergeDriver(projectRoot, dryRun, env));
  return changes;
}

export async function memoryCommand(root, { bin = DEFAULT_MEMORY_BIN, preferShim = true, env = process.env } = {}) {
  if (!preferShim) {
    return process.platform === 'win32'
      ? `& ${psQuote(process.execPath)} ${psQuote(bin)}`
      : `${shQuote(process.execPath)} ${shQuote(bin)}`;
  }
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const explicitStore = nonEmpty(env?.MNEMA_STORE_DIR)
    ? env.MNEMA_STORE_DIR.trim()
    : (nonEmpty(env?.AW_MEMORY_STORE_DIR) ? env.AW_MEMORY_STORE_DIR.trim() : '');
  const shimRel = brand.isAw && !explicitStore
    ? brand.shimPath
    : resolveStoreLayout(root, {
      ...env,
      ...(explicitStore && !nonEmpty(env?.MNEMA_STORE_DIR) ? { MNEMA_STORE_DIR: explicitStore } : {}),
      ...(hasExplicitCli(env) ? {} : { MNEMA_CLI_NAME: brand.cli }),
    }).shimPath;
  const shim = join(resolve(root), shimRel);
  const pinned = await readPin(root, env);
  if (await readIfFile(shim) === renderShim(pinned ?? bin, env)) return /\s/.test(shim) ? `"${shim}"` : shim;
  const cli = pinned ?? bin;
  return `node ${/\s/.test(cli) ? `"${cli}"` : cli}`;
}

// ---------------------------------------------------------------------------
// Entry points

const JSON_TARGETS = Object.freeze({
  claude: [CLAUDE_SETTINGS_PATH, CLAUDE_ENTRIES],
  codex: [CODEX_HOOKS_PATH, CODEX_ENTRIES],
});

// Installs or removes hooks for `targets`. Returns { ok, changes } where each
// change is { target, path, result, reason } and result is created, updated,
// chained, removed, unchanged, or skipped. `dryRun` reports without writing.
export async function applyHooks(root, { action = 'install', targets = DEFAULT_HOOK_TARGETS, bin = DEFAULT_MEMORY_BIN, dryRun = false, env = process.env, userSettings = userSettingsPath(env) } = {}) {
  const projectRoot = resolve(root);
  const changes = [];
  let hooksDir;
  for (const target of targets) {
    if (target === 'antigravity') {
      changes.push(await applyAntigravityProjectTarget(projectRoot, { action, dryRun, env }));
      continue;
    }
    if (target === 'cursor') {
      changes.push(await applyCursorTarget(projectRoot, { action, dryRun, env }));
      continue;
    }
    if (target === 'copilot') {
      changes.push(await applyCopilotTarget(projectRoot, { action, dryRun, env }));
      continue;
    }
    if (target === 'opencode') {
      changes.push(await applyOpencodeTarget(projectRoot, { action, dryRun, env }));
      continue;
    }
    if (JSON_TARGETS[target]) {
      const [path, entries] = JSON_TARGETS[target];
      if (action === 'install' && target === 'claude' && await userHooksInstalled(userSettings)) {
        changes.push({ target, path, result: 'skipped', reason: 'user-level hooks cover this project' });
        continue;
      }
      changes.push(await applyJsonTarget(projectRoot, target, path, entries, { action, bin, dryRun, env, ...(target === 'codex' ? { buildEntry: codexProjectHookEntry } : {}) }));
      continue;
    }
    if (hooksDir === undefined) hooksDir = await gitHooksDir(projectRoot);
    for (const name of GIT_HOOK_SCRIPTS[target]) {
      if (hooksDir === null) {
        changes.push({ target, path: name, result: 'skipped', reason: 'not a git work tree (or git is not installed)' });
      } else if (action === 'install') {
        changes.push(await installGitHook(projectRoot, hooksDir, target, name, { bin, dryRun, env }));
      } else {
        changes.push(await uninstallGitHook(projectRoot, hooksDir, target, name, { dryRun, env }));
      }
    }
  }
  if (targets.includes('git') && !dryRun) await setGitHooksOff(projectRoot, action === 'uninstall');
  // The shim comes with any install, and goes when the harness hooks that
  // name it (claude, codex, cursor, antigravity) are removed.
  let shim = null;
  let pin = null;
  if (action === 'install' && targets.length > 0) {
    shim = await applyShim(projectRoot, { action, bin, dryRun, env });
    pin = await applyPin(projectRoot, { action, bin, dryRun, overwrite: true, env });
  }
  // Other hook targets that stay installed still run the shim and read the
  // pin, so they are removed only with the last one.
  const hooksRemain = action === 'uninstall' && (await hookStatus(projectRoot, { env })).targets.some((entry) => entry.installed && !targets.includes(entry.target));
  if (action === 'uninstall' && !hooksRemain && targets.some((target) => JSON_TARGETS[target] || target === 'antigravity' || target === 'cursor' || target === 'copilot' || target === 'opencode')) {
    shim = await applyShim(projectRoot, { action, bin, dryRun, env });
    pin = await applyPin(projectRoot, { action, bin, dryRun, overwrite: true, env });
  }
  // Committed team files are repaired on every install and kept on
  // uninstall (teammates may still rely on them).
  const team = action === 'install' ? await ensureTeamFiles(projectRoot, { dryRun, env }) : [];
  return { ok: true, action, dry_run: dryRun, bin, changes, ...(shim ? { shim } : {}), ...(pin ? { pin } : {}), team };
}

/**
 * Repairs machine-local project plumbing idempotently during scheduled upkeep:
 * missing/dangling CLI pin (`overwrite: false`), team files + merge driver, and
 * the git hooks when inside a git work tree, unless they were turned off here.
 */
export async function ensureProjectSetup(root, { bin = DEFAULT_MEMORY_BIN, dryRun = false, storeDir = null, env = process.env } = {}) {
  const projectRoot = resolve(root);
  const existingPin = await readPin(projectRoot, env);
  const effectiveBin = existingPin && await binExists(existingPin) ? existingPin : bin;
  const pin = await applyPin(projectRoot, { action: 'install', bin: effectiveBin, dryRun, overwrite: false, env });
  const team = await ensureTeamFiles(projectRoot, { dryRun, storeDir, env });
  const hooksDir = await gitHooksDir(projectRoot);
  const hooksOff = hooksDir !== null && await gitHooksAreOff(projectRoot);
  const gitHooks = [];
  for (const name of GIT_HOOK_SCRIPTS.git) {
    if (hooksOff) gitHooks.push({ target: 'git', path: name, result: 'skipped', reason: 'git hooks were removed in this clone' });
    else gitHooks.push(hooksDir === null
      ? { target: 'git', path: name, result: 'skipped', reason: 'not a git work tree (or git is not installed)' }
      : await installGitHook(projectRoot, hooksDir, 'git', name, { bin: effectiveBin, dryRun, env }));
  }
  // `git_hook` stays the post-commit result for existing callers.
  return { ok: true, pin, team, git_hook: gitHooks[0], git_hooks: gitHooks };
}

async function binExists(path) {
  return path !== null && await fileKind(path) === 'file';
}

// What steps 2 to 4 of a hook command's chain find: the pin (when its file
// exists), `<cli>` on PATH, then ~/.agents/bin/<cli>; null when none.
async function chainedCli(pin, env, home) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const dirs = String(env.PATH ?? '').split(delimiter).filter(Boolean);
  const resolvedHome = resolveHarnessHome(env, home);
  const candidates = [
    ...(pin ? [pin] : []),
    ...dirs.map((dir) => join(dir, brand.cli)),
    join(resolvedHome, '.agents', 'bin', brand.cli),
  ];
  for (const candidate of candidates) {
    if (await binExists(candidate)) return candidate;
  }
  return null;
}

// Reports every target (installed or not), the CLI path each one calls, and
// whether that path exists. Read-only.
export async function hookStatus(root, { env = process.env, home, userOnly = false } = {}) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const projectRoot = resolve(root);
  const targets = [];
  for (const target of HOOK_TARGETS) {
    if (userOnly) {
      if (target === 'antigravity') {
        targets.push({ target, path: ANTIGRAVITY_HOOKS_PATH, installed: false, events: [], missing: ANTIGRAVITY_ENTRIES.map(([name]) => name), bins: [] });
      } else if (target === 'cursor') {
        targets.push({ target, path: CURSOR_HOOKS_PATH, installed: false, events: [], missing: CURSOR_ENTRIES.map(([name]) => name), bins: [] });
      } else if (target === 'copilot') {
        targets.push({ target, path: COPILOT_HOOKS_PATH, installed: false, events: [], missing: COPILOT_ENTRIES.map(([name]) => name), bins: [] });
      } else if (target === 'opencode') {
        targets.push({ target, path: brand.opencodeHooksPath, installed: false, events: [], missing: OPENCODE_ENTRIES.map(([name]) => name), bins: [] });
      } else if (JSON_TARGETS[target]) {
        const [path, entries] = JSON_TARGETS[target];
        targets.push({ target, path, installed: false, events: [], missing: entries.map(([name]) => name), bins: [] });
      } else {
        targets.push({ target, path: GIT_HOOKS[target], installed: false, bins: [] });
      }
      continue;
    }
    if (target === 'antigravity') {
      targets.push(await antigravityTargetStatus(projectRoot));
      continue;
    }
    if (target === 'cursor') {
      targets.push(await cursorTargetStatus(projectRoot));
      continue;
    }
    if (target === 'copilot') {
      targets.push(await copilotTargetStatus(projectRoot));
      continue;
    }
    if (target === 'opencode') {
      targets.push(await opencodeTargetStatus(projectRoot, env));
      continue;
    }
    if (JSON_TARGETS[target]) {
      const [path, entries] = JSON_TARGETS[target];
      targets.push(await jsonTargetStatus(projectRoot, target, path, entries));
      continue;
    }
    const dir = await gitHooksDir(projectRoot);
    targets.push(dir === null
      ? { target, path: GIT_HOOKS[target], installed: false, detail: 'not a git work tree', bins: [] }
      : await gitHookStatus(projectRoot, dir, target, GIT_HOOKS[target], env));
  }
  const override = env[brand.binEnvVar] || null;
  const pin = userOnly ? null : await readPin(projectRoot, env);
  const chained = await chainedCli(pin, env, home);
  const overrideBin = override && await binExists(override) ? override : null;
  for (const entry of targets) {
    // Harness hooks and git hooks resolve by the chain (with git hooks falling back to baked path).
    let effective = override ?? entry.bins[0] ?? null;
    if (JSON_TARGETS[entry.target] || entry.target === 'antigravity' || entry.target === 'cursor' || entry.target === 'copilot' || entry.target === 'opencode' || GIT_HOOKS[entry.target]) {
      effective = overrideBin ?? chained ?? entry.bins[0] ?? null;
    }
    entry.bin = effective;
    entry.bin_exists = effective === null ? null : await binExists(effective);
    if (USER_HOOK_TARGET_SPECS[entry.target]) {
      const userStatus = await userTargetStatus(entry.target, { env, home });
      const hasUserHooks = userStatus.installed || userStatus.events.length > 0;
      const userBin = hasUserHooks
        ? (entry.target === 'claude' ? (overrideBin ?? chained ?? userStatus.bins[0] ?? null) : (userStatus.bins[0] ?? null))
        : null;
      entry.user_installed = userStatus.installed;
      entry.user_path = userStatus.path;
      entry.user_events = userStatus.events;
      entry.user_missing = userStatus.missing;
      entry.user_bins = userStatus.bins;
      entry.user_bin = userBin;
      entry.user_bin_exists = userBin === null ? null : await binExists(userBin);
      if (userStatus.detail) entry.user_detail = userStatus.detail;
      entry.scope = entry.installed ? 'project' : (userStatus.installed ? 'user' : null);
    } else {
      entry.scope = entry.installed ? 'project' : null;
    }
  }
  return { ok: true, override, pin, pin_exists: pin === null ? null : await binExists(pin), default_bin: DEFAULT_MEMORY_BIN, targets };
}

// ---------------------------------------------------------------------------
// Rendering

export function renderHookChanges(result, { heading = '## Harness Hooks', codexUser = false, antigravityUser = false, cursorUser = false, copilotUser = false, opencodeUser = false } = {}) {
  const lines = [heading, ''];
  if (result.changes.length === 0) lines.push('- none requested (--hooks none)');
  for (const change of result.changes) {
    const verb = result.dry_run && !['unchanged', 'skipped'].includes(change.result) ? `would be ${change.result}` : change.result;
    lines.push(`- ${change.target}: \`${change.path}\` ${verb}: ${change.reason}`);
  }
  if (result.shim) {
    const verb = result.dry_run && !['unchanged', 'skipped'].includes(result.shim.result) ? `would be ${result.shim.result}` : result.shim.result;
    lines.push(`- shim: \`${result.shim.path}\` ${verb}: ${result.shim.reason}`);
  }
  if (result.changes.some((change) => change.result !== 'skipped' && change.result !== 'removed') && result.action === 'install') {
    let runtimeNote = `Hooks run ${BRAND.binEnvVar} when set, else the pin in .git/${PIN_FILENAME}, else \`${BRAND.cli}\` on PATH, else ~/.agents/bin/${BRAND.cli}.`;
    if (codexUser) runtimeNote = `Codex user hooks use the installed Node runtime and \`${result.bin}\`.`;
    else if (antigravityUser) runtimeNote = `Antigravity user hooks use the installed Node runtime and \`${result.bin}\`.`;
    else if (cursorUser) runtimeNote = `Cursor user hooks use the installed Node runtime and \`${result.bin}\`.`;
    else if (copilotUser) runtimeNote = `Copilot user hooks use the installed Node runtime and \`${result.bin}\`.`;
    else if (opencodeUser) runtimeNote = `OpenCode user hooks use the installed Node runtime and \`${result.bin}\`.`;
    lines.push('', runtimeNote);
  }
  for (const change of result.team ?? []) {
    if (change.result === 'unchanged') continue;
    const verb = result.dry_run && change.result !== 'skipped' ? `would be ${change.result}` : change.result;
    lines.push(`- team: \`${change.path}\` ${verb}: ${change.reason}`);
  }
  lines.push('');
  return lines.join('\n');
}

export function renderHookStatus(status) {
  const lines = ['# Project Memory Hooks', ''];
  for (const entry of status.targets) {
    const projectPartly = !entry.installed && entry.events?.length > 0;
    const useUser = !entry.installed && !projectPartly && (entry.user_installed || entry.user_events?.length > 0);
    const displayPath = useUser ? entry.user_path : entry.path;
    let state = entry.installed ? 'installed' : 'not installed';
    if (projectPartly) state = `partly installed (missing ${entry.missing.join(', ')})`;
    else if (useUser) {
      state = entry.user_installed
        ? 'installed (user-level)'
        : `partly installed (user-level; missing ${entry.user_missing.join(', ')})`;
    }
    if (!useUser && entry.chained) state += ', chained to the previous hook';
    const activeBin = useUser ? entry.user_bin : entry.bin;
    const activeBinExists = useUser ? entry.user_bin_exists : entry.bin_exists;
    const bin = entry.installed || projectPartly || useUser
      ? `; CLI ${activeBin}${activeBinExists ? '' : ` (MISSING: hooks do nothing until ${BRAND.binEnvVar} or a reinstall fixes it)`}`
      : '';
    const detail = useUser ? entry.user_detail : (entry.detail || (!entry.installed && entry.user_detail ? `user-level: ${entry.user_detail}` : null));
    lines.push(`- ${entry.target}: \`${displayPath}\` ${state}${bin}${detail ? `; ${detail}` : ''}`);
  }
  if (status.pin !== undefined) {
    lines.push('', status.pin ? `- pin: \`.git/${PIN_FILENAME}\` -> ${status.pin}${status.pin_exists ? '' : ' (MISSING: the chain skips it)'}` : `- pin: none (\`.git/${PIN_FILENAME}\` is written by init and hooks install)`);
  }
  lines.push('', status.override ? `${BRAND.binEnvVar} is set: ${status.override}.` : `${BRAND.binEnvVar} is not set; hooks and the merge driver use the pin, then \`${BRAND.cli}\` on PATH, then ~/.agents/bin/${BRAND.cli}.`, '');
  return lines.join('\n');
}
