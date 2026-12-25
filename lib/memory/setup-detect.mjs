// Finds what is installed on this machine so `mnema setup` can offer sensible
// choices: AI apps (CLI and desktop), local model servers, which API keys are
// set (names only), and what mnema already configured for this project.
//
// Every probe is best effort. A failure means "not found", never an error.
// User-environment access goes through the arguments so tests can inject a
// temp home, a fake PATH, fake app folders, and a fake fetch.
import { constants } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { discoverCli } from './ai-cli.mjs';
import { WELL_KNOWN_KEYS, discoveryEnabled, machineContext } from './ai-config.mjs';
import { hookStatus } from './hook-install.mjs';
import { resolveBrand, resolveBrandForEnv, resolveHarnessHome, resolveStoreLayout } from './layout.mjs';
import { MCP_CLIENTS, applyMcp } from './mcp-install.mjs';
import { ollamaBaseUrl } from './retrieval-adapters/embedding-providers.mjs';

const MODULE_BRAND = resolveBrand(process.env);

export const APP_IDS = Object.freeze(['claude-code', 'claude-desktop', 'codex', 'chatgpt-desktop', 'antigravity', 'cursor', 'copilot', 'vscode', 'opencode']);

// Per app: the CLI binary and the desktop app names to look for on each OS.
// Cursor's macOS app ships as "Grok Build.app" in newer releases (the Homebrew
// `cursor` cask installs it, with the same `cursor` command).
const APPS = Object.freeze({
  'claude-code': { label: 'Claude Code', cli: 'claude', desktop: null },
  'claude-desktop': { label: 'Claude Desktop', cli: null, desktop: { darwin: ['Claude.app'], win32: ['Claude'], linux: ['claude-desktop.desktop', 'claude.desktop'] } },
  codex: { label: 'Codex', cli: 'codex', desktop: { darwin: ['Codex.app'], win32: ['Codex'], linux: ['codex.desktop'] } },
  'chatgpt-desktop': { label: 'ChatGPT desktop', cli: null, desktop: { darwin: ['ChatGPT.app'], win32: ['ChatGPT'], linux: ['chatgpt.desktop'] } },
  antigravity: { label: 'Antigravity', cli: 'agy', desktop: { darwin: ['Antigravity.app'], win32: ['Antigravity'], linux: ['antigravity.desktop'] } },
  cursor: { label: 'Cursor', cli: ['cursor', 'cursor-agent', 'grok-build'], desktop: { darwin: ['Cursor.app', 'Grok Build.app'], win32: ['cursor', 'Cursor'], linux: ['cursor.desktop'] } },
  copilot: { label: 'GitHub Copilot CLI', cli: 'copilot', desktop: null },
  vscode: { label: 'VS Code', cli: 'code', desktop: { darwin: ['Visual Studio Code.app'], win32: ['Microsoft VS Code'], linux: ['code.desktop'] } },
  opencode: { label: 'OpenCode', cli: 'opencode', desktop: { darwin: ['OpenCode.app'], win32: ['OpenCode'], linux: ['opencode.desktop'] } },
});

const AI_CLI_TOOLS = Object.freeze(['claude', 'codex', 'agy']);
const REVIEWER_CLI_OF_APP = Object.freeze({ 'claude-code': 'claude', codex: 'codex', antigravity: 'agy' });
const EXTRA_KEY_NAMES = Object.freeze(['GEMINI_API_KEY', 'GOOGLE_API_KEY']);
const LMSTUDIO_BASE = 'http://127.0.0.1:1234/v1';
const NOT_FOUND = Object.freeze({ found: false, path: null });

// ---------------------------------------------------------------------------
// Files

async function isExecutableFile(path) {
  try {
    if (!(await stat(path)).isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false; // missing or unreadable: not a usable binary
  }
}

async function pathExists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false; // missing or unreadable: not installed as far as we can tell
  }
}

// ---------------------------------------------------------------------------
// CLIs and desktop apps

function cliSearchDirs({ env, home, platform, systemDirs }) {
  const pathDirs = String(env.PATH ?? env.Path ?? '').split(delimiter).filter((dir) => dir !== '' && isAbsolute(dir));
  const extra = platform === 'win32' ? [] : [join(home, '.local', 'bin')];
  return [...new Set([...pathDirs, ...extra, ...systemDirs])];
}

async function findBinary(nameOrNames, ctx) {
  const names = Array.isArray(nameOrNames) ? nameOrNames : [nameOrNames];
  const suffixes = ctx.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  const dirs = cliSearchDirs(ctx);
  for (const name of names) {
    for (const dir of dirs) {
      for (const suffix of suffixes) {
        const candidate = join(dir, `${name}${suffix}`);
        if (await isExecutableFile(candidate)) return { found: true, path: candidate };
      }
    }
  }
  return { ...NOT_FOUND };
}

function desktopSearchDirs({ env, home, platform, systemAppDirs }) {
  if (platform === 'darwin') return [...systemAppDirs, join(home, 'Applications')];
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    return [
      join(local, 'Programs'),
      ...[env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean),
      ...systemAppDirs,
    ];
  }
  return [...systemAppDirs, join(home, '.local', 'share', 'applications')];
}

async function findDesktop(names, ctx) {
  if (!names) return { ...NOT_FOUND };
  for (const dir of desktopSearchDirs(ctx)) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (await pathExists(candidate)) return { found: true, path: candidate };
    }
  }
  return { ...NOT_FOUND };
}

// The reviewer's own search also knows MNEMA_*_BIN and ~/.claude/local, so an app counts as
// installed when either search finds it. The build inside the Claude desktop app is no
// command-line install.
function reviewerCli(aiClis, id) {
  const found = aiClis[REVIEWER_CLI_OF_APP[id]];
  return found?.found && found.source !== 'desktop' ? { found: true, path: found.path } : null;
}

async function detectApps(ctx, aiClis) {
  const apps = {};
  for (const id of APP_IDS) {
    const spec = APPS[id];
    let cli = spec.cli ? await findBinary(spec.cli, ctx) : { ...NOT_FOUND };
    if (!cli.found) cli = reviewerCli(aiClis, id) ?? cli;
    const desktop = await findDesktop(spec.desktop?.[ctx.platform === 'darwin' || ctx.platform === 'win32' ? ctx.platform : 'linux'], ctx);
    apps[id] = { label: spec.label, cli, desktop, detected: cli.found || desktop.found };
  }
  return apps;
}

// ---------------------------------------------------------------------------
// Local model servers

// Resolves with the parsed JSON body, or rejects on error or timeout. Raced
// against a timer so a fetch that ignores the abort signal cannot hang setup.
async function fetchJson(fetchImpl, url, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error('timed out')); }, timeoutMs);
  });
  try {
    const request = (async () => {
      const response = await fetchImpl(url, { signal: controller.signal });
      if (!response?.ok) throw new Error(`HTTP ${response?.status ?? 'error'}`);
      return await response.json();
    })();
    request.catch(() => {}); // a late failure after the timeout is already handled
    return await Promise.race([request, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function probeServer({ base_url, path, pick }, { probe, fetchImpl, timeoutMs }) {
  const result = { reachable: false, base_url, models: [] };
  if (!probe) return result;
  try {
    const body = await fetchJson(fetchImpl, `${base_url}${path}`, timeoutMs);
    result.reachable = true;
    result.models = pick(body).filter((name) => typeof name === 'string');
  } catch {
    // unreachable or not that server: leave reachable false
  }
  return result;
}

async function detectLocalModels({ env, probeNetwork, fetchImpl, timeoutMs }) {
  const probe = probeNetwork && discoveryEnabled(env) && typeof fetchImpl === 'function';
  const options = { probe, fetchImpl, timeoutMs };
  const [lmstudio, ollama] = await Promise.all([
    probeServer({ base_url: LMSTUDIO_BASE, path: '/models', pick: (body) => (body?.data ?? []).map((item) => item?.id) }, options),
    probeServer({ base_url: ollamaBaseUrl(env), path: '/api/tags', pick: (body) => (body?.models ?? []).map((item) => item?.name) }, options),
  ]);
  return { lmstudio, ollama };
}

// ---------------------------------------------------------------------------
// Keys and existing setup

// Which key variables are set. Names and yes/no only; values are never read
// into the result.
function detectApiKeys(env) {
  const names = [...new Set([...Object.values(WELL_KNOWN_KEYS), ...EXTRA_KEY_NAMES])];
  return Object.fromEntries(names.map((name) => [name, typeof env[name] === 'string' && env[name].trim() !== '']));
}

async function detectAiClis(ctx) {
  const entries = [];
  for (const tool of AI_CLI_TOOLS) {
    let info = NOT_FOUND;
    try {
      const found = await discoverCli(tool, ctx);
      info = { found: Boolean(found.found), path: found.path ?? null, ...(found.found ? { source: found.source } : {}) };
    } catch {
      // unknown tool (not added yet) or a discovery failure: report not found
    }
    entries.push([tool, { ...info }]);
  }
  return Object.fromEntries(entries);
}

async function detectCursorMcp(root, { home, env = process.env }) {
  const serverKey = resolveBrandForEnv(env, MODULE_BRAND).mcpServerKey;
  const has = async (file) => {
    try {
      return Boolean(JSON.parse(await readFile(file, 'utf8'))?.mcpServers?.[serverKey]);
    } catch {
      return false; // missing or unreadable config: nothing configured
    }
  };
  return { project: root ? await has(join(root, '.cursor', 'mcp.json')) : false, user: await has(join(home, '.cursor', 'mcp.json')) };
}

async function detectStore(root, env) {
  if (!root) return false;
  const explicit = typeof env?.MNEMA_STORE_DIR === 'string' ? env.MNEMA_STORE_DIR.trim() : '';
  if (explicit) {
    return pathExists(join(root, ...resolveStoreLayout(root, env).events));
  }
  if (resolveBrandForEnv(env, MODULE_BRAND).isAw) {
    return (await pathExists(join(root, '.aw', 'memory', 'events.jsonl')))
      || (await pathExists(join(root, '.mnema', 'events.jsonl')));
  }
  return pathExists(join(root, '.mnema', 'events.jsonl'));
}

async function detectExisting(root, ctx) {
  const store = await detectStore(root, ctx.env);
  let hooks = null;
  try {
    const status = await hookStatus(root ?? ctx.home, { env: ctx.env, home: ctx.home, userOnly: !root });
    hooks = {
      targets: status.targets.map(({ target, installed, user_installed, scope }) => ({
        target,
        installed: Boolean(installed),
        ...(user_installed !== undefined ? { user_installed: Boolean(user_installed) } : {}),
        ...(scope !== undefined ? { scope } : {}),
      })),
    };
  } catch {
    hooks = null; // an unreadable project: report no hook info
  }
  const mcp = {};
  for (const client of MCP_CLIENTS) {
    mcp[client] = { project: false, user: false, points_at: null };
    for (const scope of ['project', 'user']) {
      if (scope === 'project' && !root) continue;
      try {
        const { changes } = await applyMcp(root ?? ctx.home, { action: 'status', clients: [client], scope, env: ctx.env, platform: ctx.platform, home: ctx.home });
        mcp[client][scope] = changes[0]?.result === 'present';
        // Which project a desktop app's single entry points at.
        if (mcp[client][scope] && changes[0].points_at) mcp[client].points_at = changes[0].points_at;
      } catch {
        // unreadable config: treat as not configured
      }
    }
  }
  mcp.cursor = await detectCursorMcp(root, ctx);
  return { store, hooks, mcp };
}

// ---------------------------------------------------------------------------

export async function detectEnvironment({
  root, env = process.env, platform = process.platform, home, probeNetwork = true,
  fetchImpl = globalThis.fetch, timeoutMs = 400, systemDirs, systemAppDirs,
} = {}) {
  const resolvedHome = resolveHarnessHome(env, home);
  const machine = machineContext({ env, platform, home, fetchImpl, systemDirs });
  const projectRoot = root ? resolve(root) : null;
  const ctx = {
    env, platform, home: resolvedHome,
    systemDirs: machine.systemDirs,
    systemAppDirs: systemAppDirs ?? (platform === 'darwin' ? ['/Applications'] : platform === 'linux' ? ['/usr/share/applications', '/usr/local/share/applications'] : []),
  };
  const aiClis = await detectAiClis(machine);
  const [apps, localModels, existing] = await Promise.all([
    detectApps(ctx, aiClis),
    detectLocalModels({ env, probeNetwork, fetchImpl, timeoutMs }),
    detectExisting(projectRoot, { env, platform, home: resolvedHome }),
  ]);
  return { platform, apps, localModels, apiKeys: detectApiKeys(env), aiClis, existing };
}
