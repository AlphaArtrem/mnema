// Coding-agent CLIs as AI reviewers: Claude Code (`claude -p`), Codex
// (`codex exec`), and Antigravity (`agy -p`), run headless with the owner's existing login, so no API key
// is needed.
//
// Discovery, per tool (cached for a minute per environment):
// 1. MNEMA_CLAUDE_BIN / MNEMA_CODEX_BIN: an absolute path to use, or
//    `none` to disable that CLI. An unusable path is reported, not searched
//    past, so a typo is visible in `mnema ai status`.
// 2. With discovery on (MNEMA_DISCOVERY is not off): PATH, then a few
//    install locations a launchd job cannot see on its minimal PATH
//    (~/.local/bin, ~/.claude/local, /opt/homebrew/bin, /usr/local/bin).
// 3. macOS, Claude only: the newest Claude Code build bundled with the
//    desktop app, ~/Library/Application Support/Claude/claude-code/<version>/
//    <build-hash>/claude.app/Contents/MacOS/claude (highest semver; within a
//    version, a hash directory holding a `.verified` file first, then the
//    newest binary; the older <version>/claude.app/... layout is a fallback;
//    `claude-code-vm` and anything that is not a version directory are ignored).
//    For Claude, when multiple candidates exist (across PATH/install locations
//    or alongside a desktop bundle), `--version` is probed and the highest
//    semver wins (PATH order breaks ties).
//
// Every headless call:
// - runs in a fresh temporary directory (removed afterwards), so the reviewer
//   cannot read or change the project;
// - gets no tools: Claude with `--tools ""`, a deny list, `--permission-mode
//   dontAsk`, no MCP servers, no slash commands, user settings only with all
//   hooks disabled, and no session persistence; Codex with `--sandbox read-only`;
// - gets a minimal environment (no API keys; MNEMA_HOOKS_DISABLED=1 so a
//   project hook can never fire recursively inside the reviewer);
// - sends the prompt on stdin (Claude, Codex), capped in size, with the project
//   data inside the <review_data> block built by ai-reviewer.mjs. Antigravity
//   documents no stdin, so its prompt goes after `-p` (or in review-request.md;
//   see agyReviewArgs), and it is used only when named, never by `auto`, since
//   it cannot be run without tools;
// - has a hard timeout and an output cap; stderr is read (up to 8 KiB) only so
//   ai-health.mjs can tell a usage limit from a crash, and is never logged or
//   returned verbatim;
// - is parsed strictly: anything but the verdict JSON is an error, which
//   auto-review turns into an escalation.
import { spawn } from 'node:child_process';
import { access, constants, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { posix, win32, join } from 'node:path';
import { discoveryEnabled } from './ai-config.mjs';
import { HEADLESS_REVIEWER_ENV } from './headless-guard.mjs';

export const CLI_TOOLS = Object.freeze({
  claude: { env: 'MNEMA_CLAUDE_BIN', binary: 'claude', provider: 'claude-cli', label: 'Claude Code CLI' },
  codex: { env: 'MNEMA_CODEX_BIN', binary: 'codex', provider: 'codex-cli', label: 'Codex CLI' },
  agy: { env: 'MNEMA_AGY_BIN', binary: 'agy', provider: 'agy-cli', label: 'Antigravity CLI' },
});

export const HOOKS_DISABLED_ENV = 'MNEMA_HOOKS_DISABLED';
export const CLI_LIMITS = Object.freeze({
  maxPromptChars: 200000,
  maxOutputBytes: 1024 * 1024,
  discoveryCacheMs: 60000,
  // How much of a CLI's stderr is kept for classifying a failure.
  maxStderrBytes: 8 * 1024,
});

// Built-in Claude Code tools denied on top of `--tools ""`, in case a version
// ignores the empty tool list.
const CLAUDE_DENIED_TOOLS = Object.freeze([
  'Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Read', 'Glob', 'Grep', 'LS',
  'WebFetch', 'WebSearch', 'Task', 'Agent', 'TodoWrite', 'KillShell', 'BashOutput', 'SlashCommand', 'Skill',
]);

// Environment variables passed to a headless CLI. Everything else, including
// every API key, is left out.
const CHILD_ENV_ALLOWLIST = Object.freeze([
  'HOME', 'USER', 'LOGNAME', 'PATH', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
  'CLAUDE_CONFIG_DIR', 'CODEX_HOME',
  // Windows: where the CLI finds its login and settings, its temp folder, and how it launches .cmd shims.
  'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'TEMP', 'TMP', 'PATHEXT', 'ComSpec',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE',
]);

// ---------------------------------------------------------------------------
// Discovery

let discoveryCache = new Map();

export function clearCliDiscoveryCache() {
  discoveryCache = new Map();
}

async function isExecutableFile(path) {
  try {
    const info = await stat(path);
    if (!info.isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Parses `2.1.271` (optionally with a pre-release tail). Returns null for
// anything else.
export function parseVersion(name) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/.exec(name);
  return match ? match.slice(1, 4).map(Number) : null;
}

export function compareVersions(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

export function desktopClaudeRoot(home) {
  return join(home, 'Library', 'Application Support', 'Claude', 'claude-code');
}

const DESKTOP_BINARY = ['claude.app', 'Contents', 'MacOS', 'claude'];

// The executable binaries of one version directory, best first: each build-hash
// directory (verified before unverified, then newest binary), then the older
// one-level <version>/claude.app layout as a fallback.
async function desktopVersionCandidates(versionDir) {
  let entries;
  try {
    entries = await readdir(versionDir, { withFileTypes: true });
  } catch {
    return []; // unreadable or vanished: this version has no candidates
  }
  const hashed = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'claude.app') continue;
    const path = join(versionDir, entry.name, ...DESKTOP_BINARY);
    if (!(await isExecutableFile(path))) continue;
    const verified = await pathExists(join(versionDir, entry.name, '.verified'));
    hashed.push({ path, verified, mtimeMs: (await stat(path)).mtimeMs });
  }
  hashed.sort((left, right) => Number(right.verified) - Number(left.verified) || right.mtimeMs - left.mtimeMs);
  const legacy = join(versionDir, ...DESKTOP_BINARY);
  return [...hashed.map((item) => item.path), ...(await isExecutableFile(legacy) ? [legacy] : [])];
}

async function pathExists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false; // missing or unreadable: not there as far as discovery goes
  }
}

// The desktop app's bundled Claude Code builds, newest version first:
// [{ version, path }], one per version directory, with the best executable
// binary of that version (see desktopVersionCandidates).
export async function desktopClaudeBuilds(home) {
  let entries;
  try {
    entries = await readdir(desktopClaudeRoot(home), { withFileTypes: true });
  } catch {
    return [];
  }
  const builds = [];
  for (const entry of entries) {
    const version = entry.isDirectory() ? parseVersion(entry.name) : null;
    if (!version) continue;
    const [path] = await desktopVersionCandidates(join(desktopClaudeRoot(home), entry.name));
    if (path) builds.push({ version: entry.name, parsed: version, path });
  }
  return builds.sort((left, right) => compareVersions(right.parsed, left.parsed)).map(({ version, path }) => ({ version, path }));
}

// Path rules of the platform being asked about, so a Windows context works
// the same way when tests inject it on another host.
function pathRules(platform) {
  return platform === 'win32' ? { delimiter: ';', isAbsolute: win32.isAbsolute } : { delimiter: ':', isAbsolute: posix.isAbsolute };
}

// File names to try for `binary`: on Windows the PATHEXT extensions
// (default .exe, .cmd, .bat), elsewhere the bare name.
export function binaryNames(binary, { platform, env }) {
  if (platform !== 'win32') return [binary];
  const fromEnv = String(env.PATHEXT ?? '').split(';').map((ext) => ext.trim().toLowerCase()).filter((ext) => /^\.[a-z0-9]+$/.test(ext));
  const exts = ['.exe', '.cmd', '.bat'].filter((ext) => fromEnv.length === 0 || fromEnv.includes(ext));
  return exts.map((ext) => `${binary}${ext}`);
}

function searchDirs(context) {
  const rules = pathRules(context.platform);
  const pathDirs = String(context.env.PATH ?? context.env.Path ?? '').split(rules.delimiter).filter((dir) => dir !== '' && rules.isAbsolute(dir));
  const extra = [join(context.home, '.local', 'bin'), join(context.home, '.claude', 'local'), ...context.systemDirs];
  return [...new Set([...pathDirs, ...extra])];
}

// Finds one CLI. Returns { found, path, source, reason }: `source` is `env`,
// `path`, `desktop`, or null.
export async function discoverCli(tool, context) {
  const spec = CLI_TOOLS[tool];
  const explicit = typeof context.env[spec.env] === 'string' ? context.env[spec.env].trim() : '';
  const cacheKey = JSON.stringify([tool, explicit, context.env.PATH ?? context.env.Path ?? '', context.env.PATHEXT ?? '', context.home, context.platform, discoveryEnabled(context.env), context.systemDirs]);
  const cached = discoveryCache.get(cacheKey);
  if (cached && context.now() - cached.at < CLI_LIMITS.discoveryCacheMs) return cached.result;

  const result = await findCli(tool, spec, explicit, context);
  discoveryCache.set(cacheKey, { at: context.now(), result });
  return result;
}

const VERSION_PROBE_TIMEOUT_MS = 2000;
const VERSION_PROBE_MAX_BYTES = 16 * 1024;
const SEMVER_IN_OUTPUT = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/;

function probeClaudeVersion(bin, context) {
  return new Promise((resolvePromise) => {
    const env = headlessEnv(context.env);
    let child;
    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(value);
    };
    try {
      const launch = launchSpec(bin, ['--version'], { platform: context.platform, env });
      child = spawn(launch.command, launch.args, {
        cwd: tmpdir(),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        ...launch.options,
      });
    } catch {
      finish({ version: null, parsed: null });
      return;
    }
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const collect = (chunks, getBytes, setBytes) => (chunk) => {
      const current = getBytes();
      if (current >= VERSION_PROBE_MAX_BYTES) return;
      const kept = chunk.subarray(0, VERSION_PROBE_MAX_BYTES - current);
      setBytes(current + kept.length);
      chunks.push(kept);
    };
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ version: null, parsed: null });
    }, VERSION_PROBE_TIMEOUT_MS);
    child.stdout.on('data', collect(stdoutChunks, () => stdoutBytes, (n) => { stdoutBytes = n; }));
    child.stderr.on('data', collect(stderrChunks, () => stderrBytes, (n) => { stderrBytes = n; }));
    child.on('error', () => finish({ version: null, parsed: null }));
    child.on('close', (code) => {
      if (code !== 0) {
        finish({ version: null, parsed: null });
        return;
      }
      const output = `${Buffer.concat(stdoutChunks).toString('utf8')}\n${Buffer.concat(stderrChunks).toString('utf8')}`;
      const match = SEMVER_IN_OUTPUT.exec(output);
      const parsed = match ? parseVersion(match[1]) : null;
      finish({ version: parsed ? match[1] : null, parsed });
    });
  });
}

async function findClaudeCli(spec, context) {
  const pathCandidates = [];
  for (const dir of searchDirs(context)) {
    for (const name of binaryNames(spec.binary, context)) {
      const candidate = join(dir, name);
      if (await isExecutableFile(candidate)) pathCandidates.push(candidate);
    }
  }
  const desktopBuilds = context.platform === 'darwin' ? await desktopClaudeBuilds(context.home) : [];

  if (desktopBuilds.length === 0 && pathCandidates.length === 0) {
    return { found: false, path: null, source: null, reason: `${spec.binary} not found on PATH, in the usual install locations, or in the Claude desktop app` };
  }
  // Skip spawning `--version` when there is only one PATH candidate and no desktop build.
  if (desktopBuilds.length === 0 && pathCandidates.length <= 1) {
    return { found: true, path: pathCandidates[0], source: 'path', reason: `found at ${pathCandidates[0]}` };
  }
  if (pathCandidates.length === 0) {
    const [newest] = desktopBuilds;
    return { found: true, path: newest.path, source: 'desktop', reason: `bundled with the Claude desktop app (${newest.version})` };
  }

  const probed = await Promise.all(
    pathCandidates.map(async (path) => ({ source: 'path', path, ...(await probeClaudeVersion(path, context)) })),
  );
  const candidates = [
    ...probed,
    ...(desktopBuilds.length > 0
      ? [{ source: 'desktop', path: desktopBuilds[0].path, version: desktopBuilds[0].version, parsed: parseVersion(desktopBuilds[0].version) }]
      : []),
  ];
  let best = candidates[0];
  for (const candidate of candidates.slice(1)) {
    if (candidate.parsed && (!best.parsed || compareVersions(candidate.parsed, best.parsed) > 0)) {
      best = candidate;
    }
  }
  if (best.source === 'desktop') {
    return { found: true, path: best.path, source: 'desktop', reason: `bundled with the Claude desktop app (${best.version})` };
  }
  return {
    found: true,
    path: best.path,
    source: 'path',
    reason: best.version ? `found at ${best.path} (${best.version})` : `found at ${best.path}`,
  };
}

async function findCli(tool, spec, explicit, context) {
  if (explicit.toLowerCase() === 'none') return { found: false, path: null, source: null, reason: `disabled by ${spec.env}=none` };
  if (explicit !== '') {
    if (!pathRules(context.platform).isAbsolute(explicit)) return { found: false, path: null, source: null, reason: `${spec.env} must be an absolute path or none` };
    return await isExecutableFile(explicit)
      ? { found: true, path: explicit, source: 'env', reason: `${spec.env}` }
      : { found: false, path: null, source: null, reason: `${spec.env} is not an executable file` };
  }
  if (!discoveryEnabled(context.env)) return { found: false, path: null, source: null, reason: 'discovery is off (MNEMA_DISCOVERY=off)' };
  if (tool === 'claude') return findClaudeCli(spec, context);
  for (const dir of searchDirs(context)) {
    for (const name of binaryNames(spec.binary, context)) {
      const candidate = join(dir, name);
      if (await isExecutableFile(candidate)) return { found: true, path: candidate, source: 'path', reason: `found at ${candidate}` };
    }
  }
  return { found: false, path: null, source: null, reason: `${spec.binary} not found on PATH or in the usual install locations` };
}

// ---------------------------------------------------------------------------
// Headless runs

// The environment a headless CLI runs with: allowlisted variables only, no
// API keys, the recursion guard for mnema hooks, and the marker that makes
// mnema refuse writes from this process (headless-guard.mjs).
export function headlessEnv(env) {
  const child = {};
  for (const name of CHILD_ENV_ALLOWLIST) {
    if (typeof env[name] === 'string') child[name] = env[name];
  }
  child[HOOKS_DISABLED_ENV] = '1';
  child[HEADLESS_REVIEWER_ENV] = '1';
  return child;
}

// Arguments for one Claude Code review. The prompt goes on stdin.
export function claudeReviewArgs({ model, instructions, schema }) {
  return [
    '-p',
    '--output-format', 'json',
    '--model', model,
    '--system-prompt', instructions,
    '--json-schema', JSON.stringify(schema),
    '--tools', '',
    '--disallowedTools', CLAUDE_DENIED_TOOLS.join(','),
    '--permission-mode', 'dontAsk',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--setting-sources', 'user',
    '--settings', JSON.stringify({ disableAllHooks: true }),
    '--no-session-persistence',
  ];
}

// Arguments for one Codex review in `cwd`; the last message is written to
// `outputFile` and the prompt is read from stdin (`-`).
//
// Unlike Claude's `--strict-mcp-config`, Codex has no flag that turns off the
// MCP servers in the user's config: `-c mcp_servers={}` is merged into the
// config rather than replacing it (checked with `codex mcp list`), and a
// per-server `-c mcp_servers.<name>.enabled=false` needs the server's name.
// So a user-configured mnema MCP server stays reachable here; the
// MNEMA_HEADLESS_REVIEWER marker in headlessEnv makes mnema refuse its
// writes (headless-guard.mjs), provided Codex passes its environment on.
export function codexReviewArgs({ model, cwd, outputFile }) {
  return [
    'exec',
    '--sandbox', 'read-only',
    '--skip-git-repo-check',
    '--cd', cwd,
    '--color', 'never',
    '--output-last-message', outputFile,
    ...(model ? ['--model', model] : []),
    '-',
  ];
}

// Antigravity's headless mode (`agy -p`) cannot be run without tools, so it is
// used only when the owner names it, never by `auto`. Its documented flags take
// the prompt as an argument (plain-text stdin is not documented), so:
// - on POSIX, when the whole prompt fits (AGY_INLINE_MAX_CHARS), it goes
//   inline after `-p`;
// - otherwise (a longer prompt, or Windows, where command lines are short and
//   quoting is unreliable) the full request is written to ./review-request.md
//   in the temporary working folder and this fixed instruction points at it.
export const AGY_REVIEW_PROMPT = 'Read ./review-request.md in the current folder and answer exactly as it asks. Output only the requested JSON.';
export const AGY_INLINE_MAX_CHARS = 100000;
// Seconds the agy timeout stays below the outer one, so agy answers (or says
// it timed out) before mnema kills it.
export const AGY_TIMEOUT_MARGIN_S = 5;

// True when the prompt can go inline on this platform.
export function agyUsesInlinePrompt(prompt, platform = process.platform) {
  return platform !== 'win32' && prompt.length <= AGY_INLINE_MAX_CHARS;
}

// Arguments for one Antigravity review: headless print mode, JSON output, plan
// mode (no edits), and --print-timeout in whole seconds, max(1, outer - 5s).
// `prompt` is the inline prompt, or omitted for the file route.
export function agyReviewArgs({ model, timeoutMs, prompt = AGY_REVIEW_PROMPT }) {
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000) - AGY_TIMEOUT_MARGIN_S);
  return [
    '-p', prompt,
    '--output-format', 'json',
    '--mode', 'plan',
    '--print-timeout', `${seconds}s`,
    ...(model ? ['--model', model] : []),
  ];
}

// Reads `agy --output-format json` output: { conversation_id, status,
// response, error? }. Returns { ok, text } or { ok: false, error, failureText? }.
export function parseAgyOutput(stdout) {
  let message;
  try {
    message = JSON.parse(String(stdout).trim());
  } catch {
    return { ok: false, error: 'Antigravity CLI output is not valid JSON' };
  }
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return { ok: false, error: 'Antigravity CLI output is not a JSON object' };
  if (message.status !== 'SUCCESS') {
    const detail = typeof message.error === 'string' ? message.error.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
    return {
      ok: false,
      error: `Antigravity CLI returned an error${detail ? `: ${detail}` : ''}`,
      ...(detail ? { failureText: detail } : {}),
    };
  }
  if (typeof message.response === 'string' && message.response.trim() !== '') return { ok: true, text: message.response };
  return { ok: false, error: 'Antigravity CLI returned no answer' };
}

// How to start `bin` with `args`. Normally the binary itself. On Windows a
// .cmd or .bat shim cannot be spawned directly, so it runs through
// `cmd.exe /d /s /c "<quoted command line>"` with every argument quoted here;
// an argument cmd.exe cannot carry safely (a newline, %, or !) is refused with
// a clear message instead of being passed on (point the MNEMA_*_BIN variable
// at the real .exe in that case).
export function launchSpec(bin, args, { platform = process.platform, env = {} } = {}) {
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(bin)) return { command: bin, args, options: {} };
  const quote = (value) => {
    const text = String(value);
    if (/[\r\n%!]/.test(text)) throw Object.assign(new Error('an argument cannot be passed through a .cmd shim'), { code: 'UNSAFE_ARG' });
    return `"${text.replace(/"/g, '""')}"`;
  };
  const line = [bin, ...args].map(quote).join(' ');
  return { command: env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], options: { windowsVerbatimArguments: true } };
}

// Kills `child` and everything it spawned. POSIX: SIGKILL the process group
// (the child is its group leader because runHeadless spawns detached), falling
// back to the child alone when the group is gone or not signalable. win32:
// `taskkill /T /F`. Failures other than "already gone" are ignored on purpose:
// this runs on the failure path and must not mask the original error.
export function killProcessTree(child, platform = process.platform) {
  if (!child || !Number.isInteger(child.pid)) return;
  if (platform === 'win32') {
    try {
      spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { shell: false, stdio: 'ignore', windowsHide: true })
        .on('error', () => child.kill('SIGKILL'));
    } catch {
      child.kill('SIGKILL');
    }
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // ESRCH/EPERM or any other group-kill failure: fall back to the child.
    try {
      child.kill('SIGKILL');
    } catch {
      // Child already exited; nothing left to kill.
    }
  }
}

// Spawns `bin` without a shell in `cwd`, writes `input` to stdin, and
// collects stdout up to `maxBytes`. Resolves { code, signal, stdout, stderr } or
// rejects with a fixed-text error (never the input). `stderr` (the first
// CLI_LIMITS.maxStderrBytes) is on the result, and on a rejection as
// `error.stderr`, for failure classification only (ai-health.mjs): callers
// never log it or return it verbatim.
export function runHeadless(bin, args, { input, cwd, env, timeoutMs, maxBytes = CLI_LIMITS.maxOutputBytes, label, platform = process.platform }) {
  return new Promise((resolvePromise, reject) => {
    let settled = false;
    let timer = null;
    const errorChunks = [];
    let errorBytes = 0;
    const stderrText = () => Buffer.concat(errorChunks).toString('utf8');
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(Object.assign(error, { stderr: stderrText() }));
      else resolvePromise({ ...value, stderr: stderrText() });
    };
    let child;
    // POSIX children lead their own process group so a timeout can kill
    // grandchildren too; win32 uses taskkill /T instead.
    const posix = platform !== 'win32';
    const killTree = () => killProcessTree(child, platform);
    try {
      const launch = launchSpec(bin, args, { platform, env });
      child = spawn(launch.command, launch.args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], shell: false, detached: posix, windowsHide: !posix, ...launch.options });
    } catch (error) {
      finish(new Error(`${label} could not start (${error.code ?? 'error'})`));
      return;
    }
    const chunks = [];
    let bytes = 0;
    timer = setTimeout(() => {
      killTree();
      finish(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        killTree();
        finish(new Error(`${label} wrote more than ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    // Always drained, so a chatty CLI can never block on a full pipe; only the
    // first maxStderrBytes are kept.
    child.stderr.on('data', (chunk) => {
      if (errorBytes >= CLI_LIMITS.maxStderrBytes) return;
      const kept = chunk.subarray(0, CLI_LIMITS.maxStderrBytes - errorBytes);
      errorBytes += kept.length;
      errorChunks.push(kept);
    });
    child.on('error', (error) => {
      killTree();
      finish(new Error(`${label} could not run (${error.code ?? 'error'})`));
    });
    child.on('close', (code, signal) => finish(null, { code, signal, stdout: Buffer.concat(chunks).toString('utf8') }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

// ---------------------------------------------------------------------------
// Login status: a CLI that is installed but not signed in cannot review, so
// `auto` skips it instead of escalating every candidate. Checked with
// `claude auth status --json` and `codex login status` (no model call, a few
// hundred milliseconds), cached for a minute per binary. Anything that cannot
// be read as a clear answer is `unknown` and the CLI is still used.

export const LOGIN_HINT = Object.freeze({
  claude: 'run `claude auth login`, or `claude setup-token` for a long-lived token',
  codex: 'run `codex login`',
  agy: 'sign in by running `agy` once interactively',
});
const LOGIN_TIMEOUT_MS = 10000;
let loginCache = new Map();

export function clearCliLoginCache() {
  loginCache = new Map();
}

function loginArgs(tool) {
  return tool === 'claude' ? ['auth', 'status', '--json'] : ['login', 'status'];
}

// Reads one login answer. Returns { state: 'logged-in' | 'logged-out' |
// 'unknown', detail }.
export function parseLoginStatus(tool, { code, stdout }) {
  if (tool === 'claude') {
    try {
      const status = JSON.parse(String(stdout).trim());
      if (status?.loggedIn === true) return { state: 'logged-in', detail: `signed in (${typeof status.authMethod === 'string' && /^[A-Za-z_.-]{1,40}$/.test(status.authMethod) ? status.authMethod : 'unknown method'})` };
      if (status?.loggedIn === false) return { state: 'logged-out', detail: `not logged in; ${LOGIN_HINT.claude}` };
    } catch {
      // Older versions without `auth status`: unknown.
    }
    return { state: 'unknown', detail: 'login status unknown' };
  }
  if (/not logged in/i.test(stdout)) return { state: 'logged-out', detail: `not logged in; ${LOGIN_HINT.codex}` };
  if (code === 0 && /logged in/i.test(stdout)) return { state: 'logged-in', detail: 'signed in' };
  return { state: 'unknown', detail: 'login status unknown' };
}

export async function cliLoginStatus(tool, bin, { env, now = () => Date.now(), platform = process.platform }) {
  // Antigravity documents no login-status command: always unknown, never skipped.
  if (tool === 'agy') return { state: 'unknown', detail: 'login status unknown' };
  const cached = loginCache.get(bin);
  if (cached && now() - cached.at < CLI_LIMITS.discoveryCacheMs) return cached.result;
  let result;
  try {
    result = await withTempDir(async (dir) => {
      const run = await runHeadless(bin, loginArgs(tool), { input: '', cwd: dir, env: headlessEnv(env), timeoutMs: LOGIN_TIMEOUT_MS, maxBytes: 64 * 1024, label: CLI_TOOLS[tool].label, platform });
      return parseLoginStatus(tool, run);
    });
  } catch {
    result = { state: 'unknown', detail: 'login status unknown' };
  }
  loginCache.set(bin, { at: now(), result });
  return result;
}

// Runs `task(dir)` in a fresh temporary directory that is always removed.
// mkdtemp makes the name unique, so reviews running at once (Phase 36.8) never
// share a directory, and each removes only its own. The discovery and login
// caches above are read when a provider is resolved, not per review, and a
// concurrent writer stores the same answer, so they need no lock.
export async function withTempDir(task) {
  // realpath: on macOS the temp directory is behind the /var symlink.
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'mnema-review-')));
  try {
    return await task(dir);
  } finally {
    try {
      // Retries ride out a short Windows lock on a just-closed folder.
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      // A leftover temp folder must not fail the review that already ran.
      process.stderr.write(`mnema: could not remove the temporary review folder (${error.code ?? 'error'})\n`);
    }
  }
}

// Extracts the model's answer from `claude -p --output-format json` output:
// the `structured_output` object when `--json-schema` produced one, else the
// `result` text. Returns { ok, value } (an object) or { ok, text } or
// { ok: false, error }. An error result also carries `failureText` (the
// result message, capped), read only to classify the failure (ai-health.mjs).
export function parseClaudeOutput(stdout) {
  let message;
  try {
    message = JSON.parse(String(stdout).trim());
  } catch {
    return { ok: false, error: 'Claude Code output is not valid JSON' };
  }
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return { ok: false, error: 'Claude Code output is not a JSON object' };
  if (message.type !== 'result') return { ok: false, error: 'Claude Code output is not a result message' };
  if (message.is_error === true || message.subtype !== 'success') {
    // The result text is untrusted; only a recognised login failure is named.
    if (typeof message.result === 'string' && /not logged in|\/login/i.test(message.result)) {
      return { ok: false, error: `AI reviewer unavailable: Claude Code is not logged in (${LOGIN_HINT.claude})` };
    }
    const subtype = typeof message.subtype === 'string' && /^[a-z_]{1,64}$/.test(message.subtype) ? message.subtype : 'unknown';
    return {
      ok: false,
      error: `Claude Code returned an error (${subtype})`,
      ...(message.is_error === true && typeof message.result === 'string' ? { failureText: message.result.slice(0, CLI_LIMITS.maxStderrBytes) } : {}),
    };
  }
  if (message.structured_output !== undefined && message.structured_output !== null) {
    return { ok: true, value: message.structured_output };
  }
  if (typeof message.result === 'string' && message.result.trim() !== '') return { ok: true, text: message.result };
  return { ok: false, error: 'Claude Code returned no answer' };
}

// One review through a CLI. `tool` is claude, codex, or agy. Returns
// { ok: true, text | value } or { ok: false, error, failure? }; never throws.
// `failure` ({ exitCode, stderr }) is what ai-health.mjs classifies a failed
// call from: the CLI's stderr and, for Claude, an error result's message. It
// is for classification only and never reaches a log or a report.
export async function runCliReview(tool, { bin, model, instructions, userText, schema, timeoutMs, env, platform = process.platform }) {
  const label = CLI_TOOLS[tool].label;
  const prompt = tool === 'claude' ? userText : `${instructions}\n\n${userText}`;
  if (prompt.length > CLI_LIMITS.maxPromptChars) return { ok: false, error: `review prompt is longer than ${CLI_LIMITS.maxPromptChars} characters` };
  try {
    return await withTempDir(async (dir) => {
      const childEnv = headlessEnv(env);
      if (tool === 'claude') {
        const run = await runHeadless(bin, claudeReviewArgs({ model, instructions, schema }), { input: prompt, cwd: dir, env: childEnv, timeoutMs, label, platform });
        const parsed = parseClaudeOutput(run.stdout);
        // A failed run still prints a result message that says why.
        if (run.code !== 0) {
          const error = parsed.ok || parsed.error.startsWith('Claude Code output') ? `${label} exited with status ${run.code ?? run.signal}` : parsed.error;
          return { ok: false, error, failure: { exitCode: run.code ?? -1, stderr: [parsed.failureText, run.stderr].filter(Boolean).join('\n') } };
        }
        if (!parsed.ok && parsed.failureText) return { ...parsed, failure: { exitCode: 0, stderr: parsed.failureText } };
        return parsed;
      }
      if (tool === 'agy') {
        const inline = agyUsesInlinePrompt(prompt, platform);
        if (!inline) await writeFile(join(dir, 'review-request.md'), prompt, 'utf8');
        const run = await runHeadless(bin, agyReviewArgs({ model, timeoutMs, ...(inline ? { prompt } : {}) }), { input: '', cwd: dir, env: childEnv, timeoutMs, label, platform });
        const parsed = parseAgyOutput(run.stdout);
        if (run.code !== 0) {
          const error = parsed.ok || parsed.error.startsWith('Antigravity CLI output') ? `${label} exited with status ${run.code ?? run.signal}` : parsed.error;
          return { ok: false, error, failure: { exitCode: run.code ?? -1, stderr: [parsed.failureText, run.stderr].filter(Boolean).join('\n') } };
        }
        // Soft-denied tool notices on stderr are not failures.
        return parsed.ok ? parsed : { ...parsed, failure: { exitCode: 0, stderr: parsed.failureText ?? '' } };
      }
      const outputFile = join(dir, 'last-message.txt');
      const run = await runHeadless(bin, codexReviewArgs({ model, cwd: dir, outputFile }), { input: prompt, cwd: dir, env: childEnv, timeoutMs, label, platform });
      if (run.code !== 0) return { ok: false, error: `${label} exited with status ${run.code ?? run.signal}`, failure: { exitCode: run.code ?? -1, stderr: run.stderr } };
      let text;
      try {
        text = await readFile(outputFile, 'utf8');
      } catch {
        return { ok: false, error: `${label} wrote no final message` };
      }
      if (Buffer.byteLength(text) > CLI_LIMITS.maxOutputBytes) return { ok: false, error: `${label} final message is too large` };
      return { ok: true, text };
    });
  } catch (error) {
    return { ok: false, error: String(error.message).slice(0, 200), failure: { exitCode: null, stderr: error.stderr ?? '' } };
  }
}
