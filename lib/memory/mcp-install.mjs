// Writes the mnema MCP server entry into AI client configuration files.
//
// JSON clients (Claude Code, Claude Desktop, Antigravity, VS Code)
// get one `mnema` entry; sibling keys are kept and invalid JSON is refused.
// Codex uses TOML, where mnema owns one marked block. User-level files get a
// `.mnema-backup` copy before the first change. Cursor stays in
// hook-install.mjs (applyCursorExtras).
import { constants, existsSync } from 'node:fs';
import { access, copyFile, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { atomicWriteFile } from './atomic-file.mjs';
import { DEFAULT_MCP_BIN, mcpLaunchCommand, opencodeUserConfigDir } from './hook-install.mjs';
import { resolveBrand, resolveBrandForEnv, resolveHarnessHome } from './layout.mjs';
import { isInside, joinFor, pathFor, resolveFor, samePath } from './platform-path.mjs';

export const MCP_CLIENTS = Object.freeze(['claude-code', 'claude-desktop', 'codex', 'antigravity', 'vscode']);
// Written only when named (`setup --mcp-clients`); never part of the default set.
export const OPT_IN_MCP_CLIENTS = Object.freeze(['cursor', 'opencode', 'copilot-cli']);
export const ALL_MCP_CLIENTS = Object.freeze([...MCP_CLIENTS, ...OPT_IN_MCP_CLIENTS]);
const OPT_IN_SET = new Set(OPT_IN_MCP_CLIENTS);

// Validates a comma list from `--mcp-clients`; returns unique names in order.
export function parseMcpClientList(value) {
  const names = [...new Set(String(value ?? '').split(',').map((item) => item.trim()).filter(Boolean))];
  if (names.length === 0) throw new Error('--mcp-clients needs at least one client, like cursor,opencode');
  for (const name of names) {
    if (name === 'gemini-cli') throw new Error('gemini-cli has been retired and is no longer supported; use antigravity for Antigravity');
    if (!ALL_MCP_CLIENTS.includes(name)) throw new Error(`unknown MCP client "${name}". Choose from: ${ALL_MCP_CLIENTS.join(', ')}`);
  }
  return names;
}

const MODULE_BRAND = resolveBrand(process.env);
const BRAND = MODULE_BRAND;
const TOML_BEGIN = `# >>> ${BRAND.cli} mcp (managed by ${BRAND.cli} setup)`;
const TOML_END = `# <<< ${BRAND.cli} mcp`;
const COPILOT_BEGIN = `<!-- >>> ${BRAND.cli} (managed by ${BRAND.cli} setup) -->`;
const COPILOT_END = `<!-- <<< ${BRAND.cli} -->`;
const BACKUP_SUFFIX = BRAND.backupSuffix;

function brandMarkers(env) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  return {
    brand,
    tomlBegin: `# >>> ${brand.cli} mcp (managed by ${brand.cli} setup)`,
    tomlEnd: `# <<< ${brand.cli} mcp`,
    copilotBegin: `<!-- >>> ${brand.cli} (managed by ${brand.cli} setup) -->`,
    copilotEnd: `<!-- <<< ${brand.cli} -->`,
  };
}

const LABELS = Object.freeze({
  'claude-code': 'Claude Code', 'claude-desktop': 'Claude Desktop', codex: 'Codex',
  antigravity: 'Antigravity', vscode: 'VS Code', cursor: 'Cursor', opencode: 'OpenCode', 'copilot-cli': 'Copilot CLI',
});

// ---------------------------------------------------------------------------
// Paths

function userHome(env, home) {
  return resolveHarnessHome(env, home);
}

// VS Code's user profile folder (its user-level mcp.json lives there).
function vscodeUserPath(platform, env, home) {
  if (platform === 'darwin') return joinFor(platform, home, 'Library', 'Application Support', 'Code', 'User', 'mcp.json');
  if (platform === 'win32') return joinFor(platform, env.APPDATA || joinFor(platform, home, 'AppData', 'Roaming'), 'Code', 'User', 'mcp.json');
  return joinFor(platform, env.XDG_CONFIG_HOME || joinFor(platform, home, '.config'), 'Code', 'User', 'mcp.json');
}

function claudeDesktopPath(platform, env, home) {
  if (platform === 'darwin') return joinFor(platform, home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  if (platform === 'win32') return joinFor(platform, env.APPDATA || joinFor(platform, home, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
  return joinFor(platform, home, '.config', 'Claude', 'claude_desktop_config.json');
}

function antigravityConfigPath(platform, env, inHome) {
  const custom = typeof env.GEMINI_CONFIG_DIR === 'string' && env.GEMINI_CONFIG_DIR.trim() !== '' ? env.GEMINI_CONFIG_DIR : null;
  return custom ? joinFor(platform, resolveFor(platform, custom), 'mcp_config.json') : inHome('.gemini', 'config', 'mcp_config.json');
}

// Where a client keeps its MCP servers. `path` is null when mnema cannot edit
// the file (the reason is in `note`).
export function mcpConfigPath(client, { root, scope = 'project', env = process.env, platform = process.platform, home } = {}) {
  const homeDir = userHome(env, home);
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const project = scope === 'project';
  const projectRoot = project ? resolveFor(platform, root) : null;
  const inProject = (...parts) => joinFor(platform, projectRoot, ...parts);
  const inHome = (...parts) => joinFor(platform, homeDir, ...parts);
  switch (client) {
    case 'claude-code':
      return project
        ? { path: inProject('.mcp.json'), format: 'json', key: 'mcpServers' }
        : { path: null, format: 'json', key: 'mcpServers', note: `Claude Code keeps user-level servers in ~/.claude.json, which ${brand.cli} does not edit` };
    case 'claude-desktop':
      return { path: claudeDesktopPath(platform, env, homeDir), format: 'json', key: 'mcpServers', ...(project ? { note: 'Claude Desktop has one config file for every project' } : {}) };
    case 'codex': {
      if (project) return { path: inProject('.codex', 'config.toml'), format: 'toml', key: 'mcp_servers' };
      const codexHome = typeof env.CODEX_HOME === 'string' && env.CODEX_HOME.trim() !== '' ? env.CODEX_HOME : inHome('.codex');
      return { path: joinFor(platform, codexHome, 'config.toml'), format: 'toml', key: 'mcp_servers' };
    }
    case 'antigravity':
      // Antigravity 2.x (app and agy CLI) reads ~/.gemini/config/mcp_config.json;
      // ~/.gemini/antigravity/mcp_config.json is the legacy path it migrates from.
      // GEMINI_CONFIG_DIR (the same override the hooks honour) is made absolute here.
      return { path: antigravityConfigPath(platform, env, inHome), format: 'json', key: 'mcpServers', ...(project ? { note: 'Antigravity has one config file for every project' } : {}) };
    case 'vscode':
      return project
        ? { path: inProject('.vscode', 'mcp.json'), format: 'json', key: 'servers' }
        : { path: vscodeUserPath(platform, env, homeDir), format: 'json', key: 'servers' };
    case 'cursor':
      return { path: project ? inProject('.cursor', 'mcp.json') : inHome('.cursor', 'mcp.json'), format: 'json', key: 'mcpServers' };
    case 'opencode': {
      const dir = project ? projectRoot : opencodeUserConfigDir(env, homeDir);
      const plain = joinFor(platform, dir, 'opencode.json');
      const jsonc = joinFor(platform, dir, 'opencode.jsonc');
      // opencode.jsonc may hold comments that a JSON rewrite would drop.
      if (!existsSync(plain) && existsSync(jsonc)) {
        return { path: null, format: 'json', key: 'mcp', note: `OpenCode uses ${jsonc}, which may hold comments; add the ${brand.mcpServerKey} server there by hand` };
      }
      return { path: plain, format: 'json', key: 'mcp' };
    }
    case 'copilot-cli':
      return project
        ? { path: null, format: 'json', key: 'mcpServers', note: 'Copilot CLI keeps MCP servers in ~/.copilot/mcp-config.json only' }
        : { path: inHome('.copilot', 'mcp-config.json'), format: 'json', key: 'mcpServers' };
    default:
      if (client === 'gemini-cli') {
        throw new Error('gemini-cli has been retired and is no longer supported; use antigravity for Antigravity');
      }
      throw new Error(`unknown MCP client: ${client}`);
  }
}

// ---------------------------------------------------------------------------
// Entries

// Desktop apps keep one config file for every project and start servers with
// a minimal PATH, so they get an absolute launch.
const DESKTOP_CLIENTS = new Set(['claude-desktop', 'antigravity']);
// CLI clients whose user-level file is shared by every project: the server
// takes the project from its working folder, so no --root is written.
const USER_CLI_CLIENTS = new Set(['codex']);
// A user-level file read by every window of an editor that expands this
// variable in server args (VS Code does), so the entry follows the open folder.
const WORKSPACE_FOLDER_ARG = '${workspaceFolder}';

async function isFile(path) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false; // missing or unreadable: not a usable binary
  }
}

// The first `name` on PATH, as written (symlinks are not resolved, so a
// Homebrew upgrade keeps working). Null when none.
async function findOnPath(name, env, platform) {
  const pathMod = pathFor(platform);
  const sep = platform === 'win32' ? ';' : ':';
  const names = platform === 'win32' ? [`${name}.exe`] : [name];
  for (const dir of String(env.PATH ?? env.Path ?? '').split(sep).filter(Boolean)) {
    for (const file of names) {
      const candidate = pathMod.join(dir, file);
      if (!(await isFile(candidate))) continue;
      if (platform !== 'win32') {
        try {
          await access(candidate, constants.X_OK);
        } catch {
          continue; // present but not executable
        }
      }
      return candidate;
    }
  }
  return null;
}

// An absolute launch that works from a GUI app, whose PATH usually lacks
// Homebrew or nvm. `withRoot: false` leaves the project to the app's cwd.
async function desktopLaunch({ mcpBin, root, env, platform, withRoot = true }) {
  const pathMod = pathFor(platform);
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const nodePath = await findOnPath('node', env, platform) ?? process.execPath;
  if (platform === 'win32') return mcpLaunchCommand({ mcpBin, root, scope: withRoot ? 'project' : 'user', platform, env, nodePath });
  const nodeDir = pathMod.dirname(nodePath);
  const rootArgs = withRoot ? ['--root', resolveFor(platform, root)] : [];
  const kind = mcpLaunchCommand({ mcpBin, root, platform, env }); // classify only
  if (kind.command !== 'npx') return { command: nodePath, args: [resolveFor(platform, mcpBin), ...rootArgs] };
  const npxArgs = ['-y', `--package=${brand.mcpNpxPackage}`, brand.mcpNpxBin, ...rootArgs];
  return { command: pathMod.join(nodeDir, 'npx'), args: npxArgs, env: { PATH: [nodeDir, '/usr/local/bin', '/usr/bin', '/bin'].join(':') } };
}

// Opt-in clients: the CLIs spawn the server from the open project, so their
// user-level entry has no --root; Cursor gets ${workspaceFolder}. Each app has its own entry shape.
async function optInEntry(client, { mcpBin, root, scope, env, platform }) {
  const user = scope === 'user';
  if (client === 'cursor') {
    // Cursor expands ${workspaceFolder} in mcp.json, so a user-level entry follows the open folder.
    const launch = mcpLaunchCommand({ mcpBin, root, scope: user ? 'user' : 'project', platform, env });
    return user ? { ...launch, args: [...launch.args, '--root', WORKSPACE_FOLDER_ARG] } : launch;
  }
  const nodePath = platform === 'win32' ? await findOnPath('node', env, platform) ?? process.execPath : undefined;
  const launch = mcpLaunchCommand({ mcpBin, root, scope: user ? 'user' : 'project', platform, env, ...(nodePath ? { nodePath } : {}) });
  if (client === 'opencode') return { type: 'local', command: [launch.command, ...launch.args], enabled: true };
  return { type: 'local', command: launch.command, args: launch.args, tools: ['*'] }; // copilot-cli
}

async function serverEntry(client, { mcpBin, root, scope, env, platform }) {
  if (OPT_IN_SET.has(client)) return optInEntry(client, { mcpBin, root, scope, env, platform });
  if (DESKTOP_CLIENTS.has(client)) return desktopLaunch({ mcpBin, root, env, platform });
  const userShared = scope === 'user' && (USER_CLI_CLIENTS.has(client) || client === 'vscode');
  // ~/.codex/config.toml is also read by the Codex/ChatGPT desktop app, so it
  // needs the GUI-safe absolute launch, without --root (each CLI run uses its cwd).
  if (userShared && client === 'codex') return desktopLaunch({ mcpBin, root, env, platform, withRoot: false });
  const nodePath = platform === 'win32' ? await findOnPath('node', env, platform) ?? process.execPath : undefined;
  const launch = mcpLaunchCommand({ mcpBin, root, scope: userShared ? 'user' : 'project', platform, env, ...(nodePath ? { nodePath } : {}) });
  if (client === 'vscode') {
    const global = scope === 'user';
    return { type: 'stdio', ...launch, ...(global ? { args: [...launch.args, '--root', WORKSPACE_FOLDER_ARG] } : {}) };
  }
  return launch;
}

// The --root a server entry points at, or null.
function entryRoot(entry) {
  const args = Array.isArray(entry?.args) ? entry.args : [];
  const at = args.indexOf('--root');
  return at === -1 || typeof args[at + 1] !== 'string' ? null : args[at + 1];
}

function shellWord(word) {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

export function genericMcpSnippet({ root, mcpBin = DEFAULT_MCP_BIN, env = process.env } = {}) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  return `${JSON.stringify({ mcpServers: { [brand.mcpServerKey]: mcpLaunchCommand({ mcpBin, root, scope: 'project', env }) } }, null, 2)}\n`;
}

// ---------------------------------------------------------------------------
// File helpers

async function readText(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function parseJsonObject(text) {
  if (text === null) return { exists: false, value: {} };
  // Apps create some config files empty (Antigravity's mcp_config.json): that
  // holds no servers, so it is treated as {} rather than as broken JSON.
  if (text.trim() === '') return { exists: true, value: {} };
  try {
    const value = JSON.parse(text);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return { exists: true, invalid: 'not a JSON object' };
    return { exists: true, value };
  } catch (error) {
    return { exists: true, invalid: `invalid JSON (${error.message})` };
  }
}

async function pathExists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

// Copies a user-level file aside once, before mnema/aw-memory first changes it.
async function backupOnce(path, backupSuffix = BACKUP_SUFFIX) {
  const backup = `${path}${backupSuffix}`;
  if (!(await pathExists(path)) || await pathExists(backup)) return;
  await copyFile(path, backup);
}

async function writeConfig(path, text, { userLevel, backupSuffix = BACKUP_SUFFIX }) {
  await mkdir(dirname(path), { recursive: true });
  if (userLevel) await backupOnce(path, backupSuffix);
  await atomicWriteFile(path, text);
}

const renderJson = (value) => `${JSON.stringify(value, null, 2)}\n`;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// ---------------------------------------------------------------------------
// JSON clients

// Returns { result, reason } for one JSON config file. `userLevel` files are
// backed up; a project file that ends up empty after uninstall is deleted.
async function applyJson(file, key, entry, { action, dryRun, userLevel, guardRoot = null, repoint = false, platform = process.platform, brand = BRAND }) {
  const serverKey = brand.mcpServerKey;
  const cli = brand.cli;
  const text = await readText(file);
  const current = parseJsonObject(text);
  if (current.invalid) return { result: 'skipped', reason: `${current.invalid}; fix it by hand, ${cli} left it alone`, warn: true };
  const servers = isObject(current.value[key]) ? current.value[key] : null;
  const present = servers !== null && Object.hasOwn(servers, serverKey);

  const pointsAt = present ? entryRoot(servers[serverKey]) : null;
  if (action === 'status') return { result: present ? 'present' : 'absent', reason: present ? `${serverKey} is configured` : `${serverKey} is not configured`, points_at: pointsAt };

  if (action === 'uninstall') {
    if (!present) return { result: 'unchanged', reason: `no ${serverKey} entry` };
    const next = structuredClone(current.value);
    delete next[key][serverKey];
    if (Object.keys(next[key]).length === 0) delete next[key];
    if (!dryRun) {
      if (!userLevel && Object.keys(next).length === 0) await rm(file, { force: true });
      else await writeConfig(file, renderJson(next), { userLevel, backupSuffix: brand.backupSuffix });
    }
    return { result: 'removed', reason: `removed the ${serverKey} entry` };
  }

  if (present && JSON.stringify(servers[serverKey]) === JSON.stringify(entry)) return { result: 'unchanged', reason: `${serverKey} is already configured` };
  // A desktop app has one entry for every project: another project's entry is
  // kept unless the person asked to repoint it.
  const elsewhere = guardRoot !== null && pointsAt !== null && !samePath(pointsAt, guardRoot, platform);
  if (elsewhere && !repoint) return { result: 'skipped', reason: `points at ${pointsAt}; run setup there or pick it to repoint` };
  const next = structuredClone(current.value);
  if (!isObject(next[key])) next[key] = {};
  next[key][serverKey] = entry;
  if (!dryRun) await writeConfig(file, renderJson(next), { userLevel, backupSuffix: brand.backupSuffix });
  return { result: current.exists ? 'updated' : 'created', reason: elsewhere ? `repointed from ${pointsAt}` : `configured the ${serverKey} server` };
}

// ---------------------------------------------------------------------------
// Codex TOML

function tomlString(value) {
  return JSON.stringify(value); // JSON string escapes are valid TOML basic-string escapes
}

function tomlBlock(entry, { brand = BRAND, tomlBegin = TOML_BEGIN, tomlEnd = TOML_END } = {}) {
  return [
    tomlBegin,
    `[mcp_servers.${brand.mcpServerKey}]`,
    `command = ${tomlString(entry.command)}`,
    `args = [${entry.args.map(tomlString).join(', ')}]`,
    tomlEnd,
  ].join('\n');
}

function findBlock(text, tomlBegin = TOML_BEGIN, tomlEnd = TOML_END) {
  const start = text.indexOf(tomlBegin);
  if (start === -1) return null;
  const endMarker = text.indexOf(tomlEnd, start);
  if (endMarker === -1) return null;
  let end = endMarker + tomlEnd.length;
  if (text[end] === '\r') end += 1;
  if (text[end] === '\n') end += 1;
  return { start, end };
}

// True when a mnema/aw-memory server exists outside the managed block, however it is
// written: a [mcp_servers.<key>] table (or a sub-table), dotted keys, an inline
// table, or a `<key>` inside a [mcp_servers] table.
function hasUnmanagedTable(text, { brand = BRAND, tomlBegin = TOML_BEGIN, tomlEnd = TOML_END } = {}) {
  const serverKey = brand.mcpServerKey;
  const escapedKey = serverKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const block = findBlock(text, tomlBegin, tomlEnd);
  const rest = block ? text.slice(0, block.start) + text.slice(block.end) : text;
  let table = '';
  for (const raw of rest.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const header = /^\[\[?\s*([^\]]*?)\s*\]\]?$/.exec(line);
    if (header) {
      table = header[1].replace(/\s*\.\s*/g, '.').replaceAll('"', '').replaceAll("'", '');
      if (table === `mcp_servers.${serverKey}` || table.startsWith(`mcp_servers.${serverKey}.`)) return true;
      continue;
    }
    if (new RegExp(`^mcp_servers\\s*\\.\\s*["']?${escapedKey}["']?\\s*[.=]`).test(line)) return true;
    if (new RegExp(`^mcp_servers\\s*=\\s*\\{.*\\b${escapedKey}\\b\\s*[.=]`).test(line)) return true;
    if (table === 'mcp_servers' && new RegExp(`^["']?${escapedKey}["']?\\s*[.=]`).test(line)) return true;
  }
  return false;
}

function removeBlock(text, tomlBegin = TOML_BEGIN, tomlEnd = TOML_END) {
  const block = findBlock(text, tomlBegin, tomlEnd);
  let before = text.slice(0, block.start);
  const after = text.slice(block.end);
  // Drop the blank separator line that install added before the block.
  if (before.endsWith('\n\n')) before = before.slice(0, -1);
  return before + after;
}

async function applyToml(file, entry, { action, dryRun, userLevel, brand = BRAND, tomlBegin = TOML_BEGIN, tomlEnd = TOML_END }) {
  const serverKey = brand.mcpServerKey;
  const cli = brand.cli;
  const text = await readText(file);
  const block = text === null ? null : findBlock(text, tomlBegin, tomlEnd);
  const unmanaged = text !== null && hasUnmanagedTable(text, { brand, tomlBegin, tomlEnd });

  if (action === 'status') {
    if (block) return { result: 'present', reason: `${serverKey} is configured` };
    return unmanaged
      ? { result: 'present', reason: `a ${serverKey} server is configured by hand` }
      : { result: 'absent', reason: `${serverKey} is not configured` };
  }
  if (action === 'uninstall') {
    if (!block) return { result: 'unchanged', reason: unmanaged ? `the ${serverKey} entry was added by hand; ${cli} left it alone` : `no ${serverKey} entry` };
    const next = removeBlock(text, tomlBegin, tomlEnd);
    if (!dryRun) {
      if (!userLevel && next.trim() === '') await rm(file, { force: true });
      else await writeConfig(file, next, { userLevel, backupSuffix: brand.backupSuffix });
    }
    return { result: 'removed', reason: `removed the ${serverKey} block` };
  }

  if (unmanaged) return { result: 'skipped', reason: `a [mcp_servers.${serverKey}] table already exists and was not added by ${cli}; remove or rename it, then run setup again`, warn: true };
  const wanted = tomlBlock(entry, { brand, tomlBegin, tomlEnd });
  let next;
  if (block) {
    next = text.slice(0, block.start) + wanted + '\n' + text.slice(block.end);
  } else if (text === null || text.trim() === '') {
    next = `${wanted}\n`;
  } else {
    const gap = text.endsWith('\n\n') ? '' : (text.endsWith('\n') ? '\n' : '\n\n');
    next = `${text}${gap}${wanted}\n`;
  }
  if (next === text) return { result: 'unchanged', reason: `${serverKey} is already configured` };
  if (!dryRun) await writeConfig(file, next, { userLevel, backupSuffix: brand.backupSuffix });
  return { result: text === null ? 'created' : 'updated', reason: `configured the ${serverKey} server` };
}

// ---------------------------------------------------------------------------
// Public API

// ---------------------------------------------------------------------------
// Record of the clients mnema wrote (so the doctor can tell managed entries
// from ones somebody else added): <home>/.mnema/mcp-clients.json.

export function mcpClientsRecordPath({ env = process.env, home } = {}) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  return join(userHome(env, home), brand.userConfigDir, 'mcp-clients.json');
}

// Returns { clients, invalid? }; a missing file is an empty record.
export async function readMcpClientsRecord({ env = process.env, home } = {}) {
  const text = await readText(mcpClientsRecordPath({ env, home }));
  if (text === null || text.trim() === '') return { clients: {} };
  try {
    const value = JSON.parse(text);
    if (isObject(value) && isObject(value.clients)) return { clients: value.clients };
    return { clients: {}, invalid: 'not a record object' };
  } catch (error) {
    return { clients: {}, invalid: error.message };
  }
}

export function isRecordedMcpFile(record, client, file) {
  const scopes = record?.clients?.[client];
  if (!isObject(scopes)) return false;
  return Object.values(scopes).some((item) => typeof item?.path === 'string' && samePath(item.path, file, process.platform));
}

// For installers outside applyMcp (Cursor goes through applyCursorExtras): record or drop
// one client's entry so doctor does not report mnema's own entry as unmanaged.
export async function recordMcpClientChange({ client, scope, path, action, dryRun = false, env = process.env, home }) {
  if (dryRun || typeof path !== 'string' || !path) return null;
  return updateRecord([{ client, scope, path, result: 'changed' }], { action, env, home });
}

async function updateRecord(changes, { action, env, home, now = new Date() }) {
  const path = mcpClientsRecordPath({ env, home });
  const current = await readMcpClientsRecord({ env, home });
  if (current.invalid) return `could not update ${path} (${current.invalid}); fix or delete it`;
  const clients = structuredClone(current.clients);
  let touched = false;
  for (const change of changes) {
    if (change.path === null || change.result === 'skipped') continue;
    if (action === 'install') {
      const scopes = isObject(clients[change.client]) ? clients[change.client] : {};
      // Idempotent: an entry already recorded for this path keeps its timestamp and is not rewritten.
      if (scopes[change.scope]?.path === change.path) continue;
      clients[change.client] = { ...scopes, [change.scope]: { path: change.path, installed_at: now.toISOString() } };
      touched = true;
    } else if (isObject(clients[change.client]) && clients[change.client][change.scope]) {
      delete clients[change.client][change.scope];
      if (Object.keys(clients[change.client]).length === 0) delete clients[change.client];
      touched = true;
    }
  }
  if (!touched) return null;
  await mkdir(dirname(path), { recursive: true });
  await atomicWriteFile(path, renderJson({ version: 1, clients }));
  return null;
}

function skippedUserScope(client, { root, mcpBin, env }, note) {
  if (client !== 'claude-code') return note;
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  // User-level means every project: no --root, the server follows the app's working folder.
  const launch = mcpLaunchCommand({ mcpBin, root, scope: 'user', env });
  return `${note}. To add it yourself, run: claude mcp add --scope user ${brand.mcpServerKey} -- ${[launch.command, ...launch.args].map(shellWord).join(' ')}`;
}

// Installs, removes, or reports the mnema MCP server for each client.
export async function applyMcp(root, {
  action = 'install', clients = MCP_CLIENTS, scope = 'project', dryRun = false, repoint = false,
  env = process.env, platform = process.platform, home, mcpBin = DEFAULT_MCP_BIN,
} = {}) {
  const { brand, tomlBegin, tomlEnd } = brandMarkers(env);
  const projectRoot = resolveFor(platform, root);
  const homeDir = userHome(env, home);
  const changes = [];
  const warnings = [];
  for (const client of clients) {
    const where = mcpConfigPath(client, { root: projectRoot, scope, env, platform, home: homeDir });
    const base = { client, scope, path: where.path };
    if (where.path === null) {
      changes.push({ ...base, result: 'skipped', reason: skippedUserScope(client, { root: projectRoot, mcpBin, env }, where.note) });
      continue;
    }
    const entry = await serverEntry(client, { mcpBin, root: projectRoot, scope, env, platform });
    const userLevel = isUserLevelFile(client, where.path, { root: projectRoot, env, platform, home: homeDir });
    const options = { action, dryRun, userLevel, brand };
    let outcome;
    try {
      outcome = where.format === 'toml'
        ? await applyToml(where.path, entry, { ...options, tomlBegin, tomlEnd })
        : await applyJson(where.path, where.key, entry, { ...options, repoint, platform, guardRoot: DESKTOP_CLIENTS.has(client) ? projectRoot : null });
    } catch (error) {
      outcome = { result: 'skipped', reason: `could not update ${LABELS[client]} (${error.message})`, warn: true };
    }
    const { warn, reason, result, points_at: pointsAt } = outcome;
    changes.push({
      ...base,
      result,
      reason: where.note && !['skipped'].includes(result) ? `${reason} (${where.note})` : reason,
      ...(pointsAt !== undefined ? { points_at: pointsAt } : {}),
    });
    if (warn) warnings.push(`${LABELS[client]}: ${reason}`);
  }
  if (!dryRun && (action === 'install' || action === 'uninstall')) {
    try {
      const problem = await updateRecord(changes, { action, env, home: homeDir });
      if (problem) warnings.push(problem);
    } catch (error) {
      warnings.push(`could not update ${mcpClientsRecordPath({ env, home: homeDir })} (${error.message})`);
    }
  }
  return { changes, warnings };
}

// A file is the person's own (backed up before the first change) when it is
// outside the project, or is the client's known user-level file, even when
// the project folder is the home folder.
function isUserLevelFile(client, path, { root, env, platform, home }) {
  if (!isInside(root, path, platform)) return true;
  const known = mcpConfigPath(client, { root, scope: 'user', env, platform, home }).path;
  return known !== null && samePath(known, path, platform);
}

// ---------------------------------------------------------------------------
// GitHub Copilot instructions

const COPILOT_PATH = join('.github', 'copilot-instructions.md');

function copilotBlock({ brand = BRAND, copilotBegin = COPILOT_BEGIN, copilotEnd = COPILOT_END } = {}) {
  if (brand.isAw) {
    return [
      copilotBegin,
      '## Project Memory (AW Memory)',
      '',
      '- Read `AGENTS.md` first; it explains how this project uses AW project memory.',
      '- Before reading docs, run `aw-memory boot` and `aw-memory search "<topic>"`, then check the files they name. Code beats memory and docs.',
      '- Record tested ideas, stage changes, and handoffs with the `aw-memory` commands described in `AGENTS.md`.',
      copilotEnd,
    ].join('\n');
  }
  return [
    copilotBegin,
    '## Project memory (Mnema)',
    '',
    '- Read `AGENTS.md` first; it explains how this project uses Mnema memory.',
    '- Before reading docs, run `mnema boot` and `mnema search "<topic>"`, then check the files they name. Code beats memory and docs.',
    '- Record tested ideas, stage changes, and handoffs with the `mnema` commands described in `AGENTS.md`.',
    copilotEnd,
  ].join('\n');
}

// Adds or removes a marked block in .github/copilot-instructions.md.
export async function applyCopilotInstructions(root, { action = 'install', dryRun = false, env = process.env } = {}) {
  const { brand, copilotBegin, copilotEnd } = brandMarkers(env);
  const file = join(resolve(root), COPILOT_PATH);
  const base = { client: 'copilot', scope: 'project', path: file };
  const text = await readText(file);
  const start = text === null ? -1 : text.indexOf(copilotBegin);
  const endMarker = start === -1 ? -1 : text.indexOf(copilotEnd, start);
  const block = endMarker === -1 ? null : { start, end: endMarker + copilotEnd.length + (text[endMarker + copilotEnd.length] === '\n' ? 1 : 0) };
  const done = (result, reason) => ({ changes: [{ ...base, result, reason }], warnings: [] });

  if (action === 'status') return done(block ? 'present' : 'absent', block ? 'instructions are installed' : 'instructions are not installed');
  if (action === 'uninstall') {
    if (!block) return done('unchanged', `no ${brand.cli} instructions`);
    let before = text.slice(0, block.start);
    if (before.endsWith('\n\n')) before = before.slice(0, -1);
    const next = before + text.slice(block.end);
    if (!dryRun) {
      if (next.trim() === '') await rm(file, { force: true });
      else await atomicWriteFile(file, next);
    }
    return done('removed', `removed the ${brand.cli} instructions`);
  }

  const wanted = copilotBlock({ brand, copilotBegin, copilotEnd });
  let next;
  if (block) next = `${text.slice(0, block.start)}${wanted}\n${text.slice(block.end)}`;
  else if (text === null || text.trim() === '') next = `${wanted}\n`;
  else next = `${text}${text.endsWith('\n\n') ? '' : (text.endsWith('\n') ? '\n' : '\n\n')}${wanted}\n`;
  if (next === text) return done('unchanged', 'instructions are already installed');
  if (!dryRun) {
    await mkdir(dirname(file), { recursive: true });
    await atomicWriteFile(file, next);
  }
  return done(text === null ? 'created' : 'updated', `pointed Copilot at AGENTS.md and ${brand.cli}`);
}
