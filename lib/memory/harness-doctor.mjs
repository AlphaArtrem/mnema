// Harness-level health checks: `mnema doctor --harness <name> [--json]`.
//
// Read-only diagnostic across user-level harness configuration, scheduler
// state, unmigrated auto-memory notes, global instruction/agent/rule files,
// and recent hook failures. Never reads off-limits paths or prints note/prompt text.
import { access, constants, lstat, open, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, relative, resolve, sep } from 'node:path';
import { antigravityUserSettingsPath, codexUserSettingsPath, copilotUserSettingsPath, cursorUserSettingsPath, gitHooksDir, hookStatus, inspectOpenCodePlugin, isMnemaHookCommand, opencodeUserConfigDir, userSettingsPath } from './hook-install.mjs';
import { importClaudeAuto, isOffLimitsPath, isOffLimitsSlug } from './importers/claude-auto.mjs';
import { cliName, resolveBrand, resolveBrandForEnv, resolveStoreLayout, withStoreEnv } from './layout.mjs';
import { describeCodexHookObservations, listNativeCodexHooks, readCodexHookObservations } from './codex-hook-observations.mjs';

const MODULE_BRAND = resolveBrand(process.env);
import { isRecordedMcpFile, mcpClientsRecordPath, readMcpClientsRecord } from './mcp-install.mjs';
import { loadPolicy } from './policy.mjs';
import { isNonEmptyStore } from './projects.mjs';
import { scheduleStatus } from './schedule.mjs';
import { normalizeUpkeepConfig } from './upkeep-config.mjs';
import { readUpkeepRecord, upkeepIsDue } from './upkeep.mjs';

export const SUPPORTED_HARNESSES = Object.freeze(['claude', 'codex', 'cursor', 'copilot', 'antigravity', 'opencode']);

const DEFAULT_MAX_TRANSCRIPT_FILES = 20;
const DEFAULT_MAX_TRANSCRIPT_BYTES = 256 * 1024;
const DEFAULT_LOG_DAYS = 7;
const MAX_ERROR_CHARS = 200;

const ALLOWED_AGENT_NAMES = new Set(['advisor.md', 'implementer.md', 'runner.md', 'scout.md']);
const COPILOT_AGENT_ROLES = Object.freeze(['advisor', 'implementer', 'runner', 'scout']);
const ALLOWED_COPILOT_AGENT_NAMES = new Set([
  ...ALLOWED_AGENT_NAMES,
  ...COPILOT_AGENT_ROLES.map((role) => `${role}.agent.md`),
]);
const REQUIRED_CODEX_TOML_AGENTS = Object.freeze(['advisor.toml', 'implementer.toml', 'runner.toml', 'scout.toml']);
const REQUIRED_ANTIGRAVITY_MD_AGENTS = Object.freeze(['advisor.md', 'implementer.md', 'runner.md', 'scout.md']);
const AW_RULE_NAME_PATTERN = /^aw-.*\.md$/;
const JS_SCRIPT_PATTERN = /\.(?:mjs|js|cjs)$/i;
const CELLAR_NODE_TEST_PATTERN = /[/\\]Cellar[/\\]node(?:@[^/\\]+)?[/\\]/;
const CELLAR_NODE_PATH_PATTERN = /(?:^|[\s"'`(=;])([^\s"'`();&|]*[/\\]Cellar[/\\]node(?:@[^/\\]+)?[/\\][^\s"'`();&|]*)/g;
const RTK_HOOK_PATTERN = /\brtk(?:\.exe)?['"]?\s+hook\b/;
const RTK_GUARD_PATTERN = /\b(?:command\s+-v|which|where(?:\.exe)?|Get-Command)\s+rtk(?:\.exe)?\b/i;
const MANAGED_GIT_HOOK_MARKERS = Object.freeze(['# mnema managed hook', '# aw-memory managed hook']);
const STALE_WORKTREE_PATH_PATTERN = /(?:^|[^A-Za-z0-9_-])aw-stable(?:[^A-Za-z0-9_-]|$)|\/\.cache\/aw-worktrees\/|\/\.gemini\/antigravity\/worktrees\/|\/\.claude\/worktrees\//;
const GIT_HOOK_BAKED_PATTERN = /\bb="((?:[^"\\]|\\.)*)"/;
const GIT_HOOK_ENV_BAKED_PATTERN = /\$\{(?:MNEMA_BIN|AW_MEMORY_BIN):-((?:[^}"\\]|\\.)*)\}/;

const CODEX_ANTIGRAVITY_CHECK_ORDER = Object.freeze([
  'hooks',
  'rtk',
  'scheduler',
  'global_files',
  'hook_errors',
]);

const BENIGN_HOME_TOOL_DIRS = new Set([
  '.agents',
  '.claude',
  '.codex',
  '.mnema',
  '.aw-memory',
  '.gemini',
  '.cursor',
  '.copilot',
  '.opencode',
  '.config',
]);

const CHECK_ORDER = Object.freeze([
  'hooks',
  'auto_memory',
  'auto_compact_window',
  'scheduler',
  'unmigrated_notes',
  'global_files',
  'hook_errors',
]);

function truncate(text, limit = MAX_ERROR_CHARS) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > limit ? `${value.slice(0, limit - 3)}...` : value;
}

function toPosix(pathValue) {
  return String(pathValue ?? '').replace(/\\/g, '/');
}

function isJsScript(filePath) {
  return JS_SCRIPT_PATTERN.test(filePath);
}

function isSkippableIoError(error) {
  return ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'EISDIR'].includes(error?.code);
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function statOrNull(targetPath) {
  try {
    return await stat(targetPath);
  } catch (error) {
    if (isSkippableIoError(error)) return null;
    throw error;
  }
}

async function lstatOrNull(targetPath) {
  try {
    return await lstat(targetPath);
  } catch (error) {
    if (isSkippableIoError(error)) return null;
    throw error;
  }
}

async function realpathOrResolved(targetPath) {
  try {
    return await realpath(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

async function hasStoreMarkers(projRoot, storeDir) {
  if (typeof storeDir !== 'string' || storeDir.trim() === '') return false;
  const base = join(projRoot, ...storeDir.split(/[\\/]+/).filter(Boolean));
  for (const rel of ['events.jsonl', 'inbox.jsonl', 'policy.yaml', join('cache', 'hook.log')]) {
    if (await statOrNull(join(base, rel))) return true;
  }
  return false;
}

// Resolves the project-specific MNEMA_STORE_DIR so mixed `.aw/memory` and
// `.mnema` repositories in a single projects.json registry are both supported.
async function resolveProjectStoreEnv(projRoot, baseEnv = process.env) {
  const configured = typeof baseEnv?.MNEMA_STORE_DIR === 'string' && baseEnv.MNEMA_STORE_DIR.trim() !== ''
    ? baseEnv.MNEMA_STORE_DIR.trim()
    : null;
  let storeDir = null;
  if (configured && await hasStoreMarkers(projRoot, configured)) {
    storeDir = configured;
  } else if (await hasStoreMarkers(projRoot, '.aw/memory')) {
    storeDir = '.aw/memory';
  } else if (await hasStoreMarkers(projRoot, '.mnema')) {
    storeDir = '.mnema';
  } else {
    storeDir = configured ?? '.mnema';
  }
  return { ...baseEnv, MNEMA_STORE_DIR: storeDir };
}

async function checkFileAccess(targetPath, { requireExecutable = false } = {}) {
  const info = await statOrNull(targetPath);
  if (!info || !info.isFile()) {
    return { ok: false, reason: 'missing' };
  }
  const mode = requireExecutable && process.platform !== 'win32' ? constants.X_OK : constants.R_OK;
  try {
    await access(targetPath, mode);
    return { ok: true, reason: null };
  } catch {
    return { ok: false, reason: requireExecutable && process.platform !== 'win32' ? 'not executable' : 'not readable' };
  }
}

async function readSettingsFile(settingsPath) {
  let text;
  try {
    text = await readFile(settingsPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return { exists: false, settings: {}, error: null };
    }
    return { exists: true, settings: {}, error: error.message };
  }
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, settings: {}, error: 'settings.json is not a JSON object' };
    }
    return { exists: true, settings: parsed, error: null };
  } catch (error) {
    return { exists: true, settings: {}, error: `invalid JSON (${error.message})` };
  }
}

function expandHomeToken(rawPath, home) {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('~/')) return join(home, trimmed.slice(2));
  if (trimmed.startsWith('$HOME/')) return join(home, trimmed.slice(6));
  if (trimmed.startsWith('${HOME}/')) return join(home, trimmed.slice(8));
  if (/^(?:[A-Za-z]:)?[\\/]/.test(trimmed)) return trimmed;
  return null;
}

// Extracts literal script/binary paths from configured hook commands while
// ignoring shell builtins and env-var-gated expressions (e.g. $MNEMA_BIN).
function extractHookScriptTargets(command, home) {
  if (typeof command !== 'string' || command.trim() === '') return [];
  const targets = new Map();
  const addTarget = (raw, requireExecutable) => {
    if (!raw || raw.includes('$') && !/^\$\{?HOME\}?\//.test(raw)) return;
    if (/<[^>]+>/.test(raw)) return;
    const expanded = expandHomeToken(raw, home);
    if (!expanded) return;
    const execFlag = requireExecutable && !isJsScript(expanded);
    const prev = targets.get(expanded);
    targets.set(expanded, { path: expanded, requireExecutable: (prev?.requireExecutable ?? false) || execFlag });
  };

  for (const match of command.matchAll(/\bb="((?:[^"\\]|\\.)*)"/g)) {
    addTarget(match[1].replace(/\\(.)/g, '$1'), true);
  }
  for (const match of command.matchAll(/\bf="\$\{[A-Za-z0-9_]+:-((?:[^}"\\]|\\.)+)\}"/g)) {
    addTarget(match[1].replace(/\\(.)/g, '$1'), true);
  }
  for (const match of command.matchAll(/\[\s+-[fx]\s+(?:'((?:[^']|'"'"')*)'|"([^"$]+)")\s+\]/g)) {
    const value = match[1] !== undefined ? match[1].replaceAll(`'"'"'`, "'") : match[2];
    addTarget(value, false);
  }
  for (const match of command.matchAll(/(?:^|[\s;|&"'])(?:[^\s;|&"']*[/\\])?node(?:\.exe)?['"]?\s+(?:"([^"$]+)"|'([^']+)'|([^\s;|&"']+))/g)) {
    const value = match[1] ?? match[2] ?? match[3];
    addTarget(value, false);
  }
  const leading = command.match(/^\s*(?:"([^"$]+)"|'([^']+)'|((?:\/|~\/|\$HOME\/|\$\{HOME\}\/)[A-Za-z0-9._\\/@:-]+))(?:\s|$)/);
  if (leading) {
    addTarget(leading[1] ?? leading[2] ?? leading[3], true);
  }

  return [...targets.values()];
}

function hookCommandText(item) {
  const raw = process.platform === 'win32'
    ? (item?.powershell || item?.commandWindows || item?.bash || item?.command)
    : (item?.bash || item?.powershell || item?.command);
  return typeof raw === 'string' && raw.trim() !== '' ? raw : null;
}

function hookCommandVariants(item) {
  const fields = process.platform === 'win32'
    ? [item?.powershell, item?.commandWindows, item?.bash, item?.command]
    : [item?.bash, item?.powershell, item?.command];
  return fields.filter((raw) => typeof raw === 'string' && raw.trim() !== '');
}

function collectConfiguredHookEntries(settings) {
  const entries = [];
  const hooks = settings?.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return entries;
  for (const [eventName, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      const groupCmd = hookCommandText(group);
      if (groupCmd) {
        entries.push({ event: eventName, command: groupCmd });
      }
      if (!Array.isArray(group?.hooks)) continue;
      for (const hook of group.hooks) {
        const hookCmd = hookCommandText(hook);
        if (hookCmd) {
          entries.push({ event: eventName, command: hookCmd });
        }
      }
    }
  }
  return entries;
}

function collectAntigravityHookEntries(settings) {
  const entries = [];
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return entries;
  for (const [bundleName, bundle] of Object.entries(settings)) {
    if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) continue;
    for (const [eventName, list] of Object.entries(bundle)) {
      if (!Array.isArray(list)) continue;
      const qualifiedEvent = `${bundleName}.${eventName}`;
      for (const item of list) {
        if (typeof item?.command === 'string' && item.command.trim() !== '') {
          entries.push({ event: qualifiedEvent, command: item.command });
        }
        if (!Array.isArray(item?.hooks)) continue;
        for (const hook of item.hooks) {
          if (typeof hook?.command === 'string' && hook.command.trim() !== '') {
            entries.push({ event: qualifiedEvent, command: hook.command });
          }
        }
      }
    }
  }
  return entries;
}

function collectCellarNodePaths(entries) {
  const found = [];
  const seen = new Set();
  for (const { event, command } of entries) {
    if (typeof command !== 'string' || !CELLAR_NODE_TEST_PATTERN.test(command)) continue;
    let matchedAny = false;
    for (const match of command.matchAll(CELLAR_NODE_PATH_PATTERN)) {
      const candidate = match[1];
      if (!candidate || !CELLAR_NODE_TEST_PATTERN.test(candidate)) continue;
      matchedAny = true;
      const key = `${event}\0${candidate}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ event, path: candidate });
    }
    if (!matchedAny) {
      const match = command.match(CELLAR_NODE_TEST_PATTERN);
      const fallback = match?.[0] ?? command;
      const key = `${event}\0${fallback}`;
      if (!seen.has(key)) {
        seen.add(key);
        found.push({ event, path: fallback });
      }
    }
  }
  return found;
}

async function checkGitHooks({ root, cmdName, env }) {
  const dir = await gitHooksDir(root);
  if (!dir) {
    return { checked: false, dir: null, inspected: [], stale: [], problems: [] };
  }
  const inspected = [];
  const stale = [];
  for (const name of ['post-commit', 'post-merge', 'pre-commit']) {
    const hookPath = join(dir, name);
    const info = await statOrNull(hookPath);
    if (!info?.isFile()) continue;
    let text;
    try {
      text = await readFile(hookPath, 'utf8');
    } catch (error) {
      if (isSkippableIoError(error)) continue;
      throw error;
    }
    if (!MANAGED_GIT_HOOK_MARKERS.some((marker) => text.includes(marker))) continue;
    const reasons = [];
    if (!text.includes('rev-parse')) {
      reasons.push('uses legacy baked checkout path without portable chain');
    }
    if (STALE_WORKTREE_PATH_PATTERN.test(text)) {
      reasons.push('references a stale worktree path');
    }
    const bakedMatch = text.match(GIT_HOOK_BAKED_PATTERN) ?? text.match(GIT_HOOK_ENV_BAKED_PATTERN);
    const bakedPath = bakedMatch?.[1] ? bakedMatch[1].replace(/\\(.)/g, '$1') : null;
    if (bakedPath) {
      const bakedInfo = await statOrNull(bakedPath);
      if (!bakedInfo?.isFile()) {
        reasons.push(`fallback CLI path is missing: ${bakedPath}`);
      }
    }
    const entry = { name, path: hookPath, stale: reasons.length > 0, reasons };
    inspected.push(entry);
    if (entry.stale) stale.push(entry);
  }
  const resolvedCmd = cmdName ?? resolveBrand(env).cli;
  const problems = stale.length > 0
    ? [`Stale git hook(s) (${stale.map((item) => `${item.name}: ${item.reasons.join(', ')}`).join('; ')}); run \`${resolvedCmd} hooks install --hooks git\`.`]
    : [];
  return { checked: true, dir, inspected, stale, problems };
}

async function checkUserTargetHooks({ harness, targetLabel, root, env, explicitHome, home, settingsPath, settingsState, hookStatusFn, cmdName }) {
  const problems = [];
  const notices = [];
  let hookEnv;
  if (harness === 'codex') {
    hookEnv = {
      ...env,
      MNEMA_CODEX_USER_SETTINGS: settingsPath,
      AW_CODEX_USER_SETTINGS: settingsPath,
      ...(basename(settingsPath) === 'hooks.json' ? { CODEX_HOME: dirname(settingsPath) } : {}),
    };
  } else if (harness === 'cursor') {
    hookEnv = {
      ...env,
      MNEMA_CURSOR_USER_SETTINGS: settingsPath,
      AW_CURSOR_USER_SETTINGS: settingsPath,
      CURSOR_HOOKS_PATH: settingsPath,
    };
  } else if (harness === 'copilot') {
    hookEnv = {
      ...env,
      MNEMA_COPILOT_USER_SETTINGS: settingsPath,
      AW_COPILOT_USER_SETTINGS: settingsPath,
      COPILOT_HOOKS_PATH: settingsPath,
    };
  } else {
    hookEnv = {
      ...env,
      MNEMA_ANTIGRAVITY_USER_SETTINGS: settingsPath,
      AW_ANTIGRAVITY_USER_SETTINGS: settingsPath,
      ...(basename(settingsPath) === 'hooks.json' ? { GEMINI_CONFIG_DIR: dirname(settingsPath) } : {}),
    };
  }
  const status = await hookStatusFn(root, {
    env: hookEnv,
    ...(explicitHome !== undefined ? { home: explicitHome } : {}),
    userOnly: true,
  });
  const targetEntry = status?.targets?.find((item) => item.target === harness) ?? null;

  if (!targetEntry) {
    problems.push(`${targetLabel} hook status unavailable; run \`${cmdName} hooks install --user --targets ${harness}\`.`);
  } else {
    if (targetEntry.user_detail) {
      problems.push(`${targetLabel} settings error (${targetEntry.user_path ?? targetEntry.path ?? settingsPath}): ${targetEntry.user_detail}`);
    }
    const anyUserHook = Boolean(targetEntry.user_installed) || (targetEntry.user_events ?? []).length > 0;
    if (!anyUserHook && !targetEntry.user_detail && await projectHooksSuffice({ hookStatusFn, root, env: hookEnv, explicitHome, target: harness })) {
      notices.push(projectHooksNotice(targetLabel, `${cmdName} hooks install --user --targets ${harness}`));
    } else if (!targetEntry.user_installed) {
      const missing = (targetEntry.user_missing ?? []).join(', ');
      problems.push(
        missing
          ? `Missing user-level ${targetLabel} hooks (${missing}); run \`${cmdName} hooks install --user --targets ${harness}\`.`
          : `User-level ${targetLabel} hooks are not installed; run \`${cmdName} hooks install --user --targets ${harness}\`.`,
      );
    }
    if (anyUserHook && (!targetEntry.user_bin || targetEntry.user_bin_exists === false)) {
      problems.push(`Hook CLI target is missing (${targetEntry.user_bin ?? 'unset'}); reinstall user hooks.`);
    }
  }

  if (settingsState.error && !targetEntry?.user_detail) {
    problems.push(`${targetLabel} settings error (${settingsPath}): ${settingsState.error}`);
  }

  let binExecutable = null;
  if (targetEntry?.user_bin && targetEntry.user_bin_exists !== false) {
    const accessCheck = await checkFileAccess(targetEntry.user_bin, {
      requireExecutable: !isJsScript(targetEntry.user_bin),
    });
    binExecutable = accessCheck.ok;
    if (!accessCheck.ok) {
      problems.push(`Hook CLI target is ${accessCheck.reason}: ${targetEntry.user_bin}`);
    }
  }

  const configuredEntries = settingsState.error
    ? []
    : (harness === 'antigravity'
      ? collectAntigravityHookEntries(settingsState.settings)
      : collectConfiguredHookEntries(settingsState.settings));

  const brokenTargets = [];
  const seen = new Set();
  for (const { event, command } of configuredEntries) {
    for (const target of extractHookScriptTargets(command, home)) {
      const key = `${event}\0${target.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const res = await checkFileAccess(target.path, { requireExecutable: target.requireExecutable });
      if (!res.ok) {
        brokenTargets.push({ event, path: target.path, reason: res.reason });
      }
    }
  }
  if (brokenTargets.length > 0) {
    problems.push(
      `Broken hook script target(s): ${brokenTargets.map((item) => `${item.event}: ${item.path} (${item.reason})`).join('; ')}`,
    );
  }

  const cellarNodePaths = collectCellarNodePaths(configuredEntries);
  if (cellarNodePaths.length > 0) {
    problems.push(
      `Homebrew Cellar Node path(s) in hook command(s): ${cellarNodePaths.map((item) => `${item.event}: ${item.path}`).join('; ')}. Re-run the installer or \`${cmdName} hooks install --user --targets ${harness}\` to resolve stableNodePath.`,
    );
  }

  if (harness === 'cursor') {
    const legacyBeforeShell = configuredEntries.filter(({ event, command }) => (
      event === 'beforeShellExecution'
      && (isMnemaHookCommand(command) || command.includes('MNEMA_CURSOR_USER_HOOK') || command.includes('AW_CURSOR_USER_MEMORY_HOOK'))
    ));
    if (legacyBeforeShell.length > 0) {
      problems.push(
        `Legacy Cursor beforeShellExecution hook(s) present; run \`${cmdName} hooks install --user --targets cursor\` to migrate to preToolUse.`,
      );
    }
  }

  const gitHooks = await checkGitHooks({ root, cmdName, env });
  problems.push(...gitHooks.problems);

  return {
    ok: problems.length === 0,
    installed: Boolean(targetEntry?.user_installed),
    path: targetEntry?.user_path ?? settingsPath,
    events: targetEntry?.user_events ?? [],
    missing: targetEntry?.user_missing ?? [],
    bin: targetEntry?.user_bin ?? null,
    bin_exists: targetEntry?.user_bin_exists ?? null,
    bin_executable: binExecutable,
    broken_targets: brokenTargets,
    cellar_node_paths: cellarNodePaths,
    git_hooks: gitHooks,
    ...(targetEntry?.user_detail ? { detail: targetEntry.user_detail } : {}),
    ...(notices.length > 0 ? { notices } : {}),
    problems,
  };
}

async function findExecutableOnPath(names, env) {
  const dirs = String(env?.PATH ?? '').split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      const res = await checkFileAccess(candidate, { requireExecutable: true });
      if (res.ok) return candidate;
    }
  }
  return null;
}

function isRtkHookCommand(command) {
  return typeof command === 'string' && (RTK_HOOK_PATTERN.test(command) || command.includes('AW_RTK_HOOK'));
}

async function checkRtk({ harness, env, home, settingsPath, settingsState }) {
  const names = process.platform === 'win32' ? ['rtk.exe', 'rtk'] : ['rtk'];
  const rtkPath = await findExecutableOnPath(names, env);
  const rtkAvailable = Boolean(rtkPath);

  const configuredEntries = settingsState.error
    ? []
    : (harness === 'antigravity'
      ? collectAntigravityHookEntries(settingsState.settings)
      : collectConfiguredHookEntries(settingsState.settings));

  const rtkCandidates = [];
  if (!settingsState.error && harness === 'copilot' && settingsState.settings?.hooks && typeof settingsState.settings.hooks === 'object') {
    for (const [eventName, groups] of Object.entries(settingsState.settings.hooks)) {
      if (!Array.isArray(groups)) continue;
      for (const group of groups) {
        for (const cmd of hookCommandVariants(group)) rtkCandidates.push({ event: eventName, command: cmd });
        if (!Array.isArray(group?.hooks)) continue;
        for (const hook of group.hooks) {
          for (const cmd of hookCommandVariants(hook)) rtkCandidates.push({ event: eventName, command: cmd });
        }
      }
    }
  } else {
    rtkCandidates.push(...configuredEntries);
  }

  const preToolUseRtkEntries = rtkCandidates.filter(({ event, command }) => {
    const isPreToolUse = harness === 'antigravity'
      ? (event === 'PreToolUse' || event.endsWith('.PreToolUse'))
      : ((harness === 'cursor' || harness === 'copilot') ? event === 'preToolUse' : event === 'PreToolUse');
    return isPreToolUse && isRtkHookCommand(command);
  });
  const allRtkEntries = rtkCandidates.filter(({ command }) => isRtkHookCommand(command));

  const brokenTargets = [];
  const seen = new Set();
  for (const { event, command } of allRtkEntries) {
    const targets = extractHookScriptTargets(command, home);
    for (const target of targets) {
      const key = `${event}\0${target.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const res = await checkFileAccess(target.path, { requireExecutable: target.requireExecutable });
      if (!res.ok) {
        brokenTargets.push({ event, path: target.path, reason: res.reason });
      }
    }
    if (!rtkAvailable && RTK_HOOK_PATTERN.test(command) && targets.length === 0 && !RTK_GUARD_PATTERN.test(command)) {
      const key = `${event}\0rtk`;
      if (!seen.has(key)) {
        seen.add(key);
        brokenTargets.push({ event, path: 'rtk', reason: 'not found on PATH' });
      }
    }
  }

  const problems = [];
  // Only the AW installer sets RTK up, so only there is a missing hook a fault.
  if (rtkAvailable && preToolUseRtkEntries.length === 0 && resolveBrand(env).isAw) {
    problems.push(`rtk is installed at ${rtkPath}, but no RTK PreToolUse hook is configured in ${settingsPath}; re-run the installer to configure RTK hooks.`);
  }
  if (brokenTargets.length > 0) {
    problems.push(`Configured RTK hook target(s) missing: ${brokenTargets.map((item) => `${item.event}: ${item.path} (${item.reason})`).join('; ')}`);
  }

  return {
    ok: problems.length === 0,
    rtk_available: rtkAvailable,
    rtk_path: rtkPath,
    hook_configured: preToolUseRtkEntries.length > 0,
    broken_targets: brokenTargets,
    problems,
  };
}

// True when standalone Mnema may rely on project hooks alone: `mnema setup`
// installs them per project by default, while the AW installer always sets up
// the user level.
async function projectHooksSuffice({ hookStatusFn, root, env, explicitHome, target }) {
  if (resolveBrand(env).isAw) return false;
  const status = await hookStatusFn(root, { env, ...(explicitHome !== undefined ? { home: explicitHome } : {}) });
  return Boolean(status?.targets?.find((item) => item.target === target)?.installed);
}

function projectHooksNotice(label, command) {
  return { kind: 'project_hooks_only', message: `${label} hooks are installed for this project only; \`${command}\` covers every project.` };
}

// `problems` as advisory notices, for settings standalone Mnema only recommends.
function asNotices(kind, messages) {
  return messages.map((message) => ({ kind, message }));
}

async function checkHooks({ root, env, explicitHome, home, settingsPath, settingsState, hookStatusFn, cmdName }) {
  const problems = [];
  const notices = [];
  const hookEnv = {
    ...env,
    MNEMA_USER_SETTINGS: settingsPath,
    AW_USER_SETTINGS: settingsPath,
  };
  const status = await hookStatusFn(root, {
    env: hookEnv,
    ...(explicitHome !== undefined ? { home: explicitHome } : {}),
    userOnly: true,
  });
  const claudeEntry = status?.targets?.find((item) => item.target === 'claude') ?? null;

  if (!claudeEntry) {
    problems.push(`Claude hook status unavailable; run \`${cmdName} hooks install --user --hooks claude\`.`);
  } else {
    if (claudeEntry.user_detail) {
      problems.push(`Claude settings error (${claudeEntry.user_path ?? claudeEntry.path ?? settingsPath}): ${claudeEntry.user_detail}`);
    }
    const anyUserHook = Boolean(claudeEntry.user_installed) || (claudeEntry.user_events ?? []).length > 0;
    if (!anyUserHook && !claudeEntry.user_detail && await projectHooksSuffice({ hookStatusFn, root, env: hookEnv, explicitHome, target: 'claude' })) {
      notices.push(projectHooksNotice('Claude', `${cmdName} hooks install --user --hooks claude`));
    } else if (!claudeEntry.user_installed) {
      const missing = (claudeEntry.user_missing ?? []).join(', ');
      problems.push(
        missing
          ? `Missing user-level Claude hooks (${missing}); run \`${cmdName} hooks install --user --hooks claude\`.`
          : `User-level Claude hooks are not installed; run \`${cmdName} hooks install --user --hooks claude\`.`,
      );
    }
    if (anyUserHook && (!claudeEntry.user_bin || claudeEntry.user_bin_exists === false)) {
      problems.push(`Hook CLI target is missing (${claudeEntry.user_bin ?? 'unset'}); reinstall user hooks.`);
    }
  }

  let binExecutable = null;
  if (claudeEntry?.user_bin && claudeEntry.user_bin_exists !== false) {
    const accessCheck = await checkFileAccess(claudeEntry.user_bin, {
      requireExecutable: !isJsScript(claudeEntry.user_bin),
    });
    binExecutable = accessCheck.ok;
    if (!accessCheck.ok) {
      problems.push(`Hook CLI target is ${accessCheck.reason}: ${claudeEntry.user_bin}`);
    }
  }

  const brokenTargets = [];
  if (!settingsState.error) {
    const seen = new Set();
    for (const { event, command } of collectConfiguredHookEntries(settingsState.settings)) {
      for (const target of extractHookScriptTargets(command, home)) {
        const key = `${event}\0${target.path}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const res = await checkFileAccess(target.path, { requireExecutable: target.requireExecutable });
        if (!res.ok) {
          brokenTargets.push({ event, path: target.path, reason: res.reason });
        }
      }
    }
  }
  if (brokenTargets.length > 0) {
    problems.push(
      `Broken hook script target(s): ${brokenTargets.map((item) => `${item.event}: ${item.path} (${item.reason})`).join('; ')}`,
    );
  }

  const gitHooks = await checkGitHooks({ root, cmdName, env });
  problems.push(...gitHooks.problems);

  return {
    ok: problems.length === 0,
    installed: Boolean(claudeEntry?.user_installed),
    path: claudeEntry?.user_path ?? settingsPath,
    events: claudeEntry?.user_events ?? [],
    missing: claudeEntry?.user_missing ?? [],
    bin: claudeEntry?.user_bin ?? null,
    bin_exists: claudeEntry?.user_bin_exists ?? null,
    bin_executable: binExecutable,
    broken_targets: brokenTargets,
    git_hooks: gitHooks,
    ...(claudeEntry?.user_detail ? { detail: claudeEntry.user_detail } : {}),
    ...(notices.length > 0 ? { notices } : {}),
    problems,
  };
}

function checkAutoMemory(settingsState, settingsPath, { advisory = false } = {}) {
  const problems = [];
  const recommended = [];
  if (!settingsState.exists) {
    recommended.push(`Claude settings file not found at ${settingsPath}; autoMemoryEnabled and autoDreamEnabled must be false.`);
  } else if (settingsState.error) {
    problems.push(`Cannot read autoMemoryEnabled/autoDreamEnabled from ${settingsPath}: ${settingsState.error}`);
  } else {
    const { autoMemoryEnabled, autoDreamEnabled } = settingsState.settings;
    if (autoMemoryEnabled !== false) {
      recommended.push(`autoMemoryEnabled is ${autoMemoryEnabled === undefined ? 'unset' : JSON.stringify(autoMemoryEnabled)} (expected false).`);
    }
    if (autoDreamEnabled !== false) {
      recommended.push(`autoDreamEnabled is ${autoDreamEnabled === undefined ? 'unset' : JSON.stringify(autoDreamEnabled)} (expected false).`);
    }
  }

  if (!advisory) problems.push(...recommended);
  const notices = advisory ? asNotices('auto_memory', recommended) : [];

  return {
    ok: problems.length === 0,
    autoMemoryEnabled: settingsState.settings?.autoMemoryEnabled ?? null,
    autoDreamEnabled: settingsState.settings?.autoDreamEnabled ?? null,
    ...(notices.length > 0 ? { notices } : {}),
    problems,
  };
}

function isPositiveFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function parsePositiveWindowEnv(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : null;
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function checkAutoCompactWindow(settingsState, env, { advisory = false } = {}) {
  const notices = [];
  const configured = [];
  const invalid = [];
  const problems = [];
  const settings = settingsState.settings ?? {};

  if (!settingsState.error) {
    if (settings.modelSettings && typeof settings.modelSettings === 'object' && !Array.isArray(settings.modelSettings)) {
      for (const [model, cfg] of Object.entries(settings.modelSettings)) {
        if (!cfg || typeof cfg !== 'object' || cfg.autoCompactWindow === undefined) continue;
        const entry = { source: `modelSettings.${model}.autoCompactWindow`, value: cfg.autoCompactWindow };
        if (isPositiveFiniteNumber(cfg.autoCompactWindow)) configured.push(entry);
        else invalid.push(entry);
      }
    }

    if (settings.autoCompactWindow !== undefined) {
      const entry = { source: 'autoCompactWindow', value: settings.autoCompactWindow };
      if (isPositiveFiniteNumber(settings.autoCompactWindow)) configured.push(entry);
      else invalid.push(entry);
    }

    const settingsEnvVal = settings.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
    if (settingsEnvVal !== undefined && settingsEnvVal !== null && String(settingsEnvVal).trim() !== '') {
      const parsed = parsePositiveWindowEnv(settingsEnvVal);
      const entry = { source: 'settings.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW', value: parsed ?? settingsEnvVal };
      if (parsed !== null) configured.push(entry);
      else invalid.push(entry);
    }
  }

  const processEnvVal = env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  if (processEnvVal !== undefined && processEnvVal !== null && String(processEnvVal).trim() !== '') {
    const parsed = parsePositiveWindowEnv(processEnvVal);
    const entry = { source: 'env.CLAUDE_CODE_AUTO_COMPACT_WINDOW', value: parsed ?? processEnvVal };
    if (parsed !== null) configured.push(entry);
    else invalid.push(entry);
  }

  if (invalid.length > 0) {
    problems.push(`Invalid non-positive autoCompactWindow: ${invalid.map((item) => `${item.source}=${JSON.stringify(item.value)}`).join(', ')}`);
  }
  if (configured.length === 0) {
    const message = settingsState.error
      ? `No valid autoCompactWindow configured (settings error: ${settingsState.error}).`
      : 'No positive autoCompactWindow configured in settings.modelSettings, settings.autoCompactWindow, or CLAUDE_CODE_AUTO_COMPACT_WINDOW.';
    if (advisory && !settingsState.error) notices.push(...asNotices('auto_compact_window', [message]));
    else problems.push(message);
  }

  return {
    ok: problems.length === 0,
    configured,
    invalid,
    ...(notices.length > 0 ? { notices } : {}),
    problems,
  };
}

function withinGracePeriod(registeredAt, catchUpHours, now) {
  if (typeof registeredAt !== 'string' || registeredAt.trim() === '') return false;
  const regMs = Date.parse(registeredAt);
  if (!Number.isFinite(regMs)) return false;
  const ageMs = Math.max(0, now.getTime() - regMs);
  return ageMs < catchUpHours * 3_600_000;
}

async function evaluateRegisteredProject(projectEntry, env, now) {
  const projRoot = resolve(projectEntry.root);
  if (isOffLimitsPath(projRoot)) {
    return { root: projRoot, ok: true, off_limits: true, exists: true, non_empty: false, stale: false, skipped: 'off-limits' };
  }
  const realRoot = await realpathOrResolved(projRoot);
  if (isOffLimitsPath(realRoot)) {
    return { root: projRoot, ok: true, off_limits: true, exists: true, non_empty: false, stale: false, skipped: 'off-limits' };
  }
  const info = await statOrNull(projRoot);
  if (!info || !info.isDirectory()) {
    return { root: projRoot, ok: false, exists: false, non_empty: false, stale: false, reason: 'registered directory does not exist' };
  }
  const projEnv = await resolveProjectStoreEnv(projRoot, env);
  const nonEmpty = await isNonEmptyStore(projRoot, projEnv);
  if (!nonEmpty) {
    // A new store has an empty ledger file, and nightly upkeep skips it; a missing file is still a fault.
    const ledger = await statOrNull(join(projRoot, ...resolveStoreLayout(projRoot, projEnv).events));
    if (ledger?.isFile()) {
      return { root: projRoot, ok: true, exists: true, non_empty: false, stale: false, store_dir: projEnv.MNEMA_STORE_DIR, skipped: 'empty memory store' };
    }
    return { root: projRoot, ok: false, exists: true, non_empty: false, stale: false, reason: 'registered store is empty', store_dir: projEnv.MNEMA_STORE_DIR };
  }

  return withStoreEnv(projEnv, async () => {
    const policy = await loadPolicy(projRoot);
    if (!policy.ok) {
      return { root: projRoot, ok: false, exists: true, non_empty: true, stale: false, reason: 'policy.yaml is invalid', store_dir: projEnv.MNEMA_STORE_DIR };
    }
    const config = normalizeUpkeepConfig(policy.policy.upkeep);
    if (!config.enabled || config.catch_up_hours === 0) {
      return {
        root: projRoot,
        ok: true,
        exists: true,
        non_empty: true,
        stale: false,
        store_dir: projEnv.MNEMA_STORE_DIR,
        skipped: !config.enabled ? 'upkeep disabled' : 'catch-up off',
      };
    }

    const record = await readUpkeepRecord(projRoot);
    const due = await upkeepIsDue(projRoot, config, now);
    if (!record && withinGracePeriod(projectEntry.registered_at, config.catch_up_hours, now)) {
      return {
        root: projRoot,
        ok: true,
        exists: true,
        non_empty: true,
        stale: false,
        store_dir: projEnv.MNEMA_STORE_DIR,
        grace_period: true,
        reason: `registered ${projectEntry.registered_at} within ${config.catch_up_hours}h grace period`,
      };
    }
    if (due.due) {
      return {
        root: projRoot,
        ok: false,
        exists: true,
        non_empty: true,
        stale: true,
        store_dir: projEnv.MNEMA_STORE_DIR,
        reason: due.reason,
      };
    }
    return {
      root: projRoot,
      ok: true,
      exists: true,
      non_empty: true,
      stale: false,
      store_dir: projEnv.MNEMA_STORE_DIR,
      reason: due.reason,
    };
  });
}

async function checkScheduler({ env, explicitHome, now, scheduleStatusFn, listProjectsFn, cmdName }) {
  const problems = [];
  const notices = [];
  const contextArg = { env, ...(explicitHome !== undefined ? { home: explicitHome } : {}) };
  const sched = await scheduleStatusFn(null, { context: contextArg });
  const installed = Boolean(sched?.installed);
  const activeSchedulers = (sched?.schedulers ?? []).filter((item) => item.installed && item.loaded !== false);
  const schedulerActive = installed && activeSchedulers.length > 0 && sched?.bin_exists !== false;

  if (!installed) {
    const message = `Global upkeep scheduler is not installed; run \`${cmdName} schedule install\`.`;
    if (resolveBrand(env).isAw) problems.push(message);
    else notices.push(...asNotices('scheduler', [message]));
  } else if (activeSchedulers.length === 0) {
    problems.push(`Global upkeep scheduler is installed but not active/loaded; run \`${cmdName} schedule install\`.`);
  }
  if (installed && sched?.bin_exists === false) {
    problems.push(`Scheduled upkeep binary is missing (${sched.bin ?? 'unset'}); reinstall with \`${cmdName} schedule install\`.`);
  }

  let projectEntries = Array.isArray(sched?.projects) ? sched.projects : [];
  if (listProjectsFn) {
    const listed = await listProjectsFn(contextArg);
    projectEntries = Array.isArray(listed?.projects) ? listed.projects : [];
  }

  const projects = [];
  for (const entry of projectEntries) {
    if (!entry?.root) continue;
    const evaluated = await evaluateRegisteredProject(entry, env, now);
    projects.push(evaluated);
    if (!evaluated.ok) {
      problems.push(`Registered project ${evaluated.root}: ${evaluated.reason}`);
    }
  }

  return {
    ok: problems.length === 0,
    installed,
    scheduler_active: schedulerActive,
    schedulers: (sched?.schedulers ?? []).map((item) => ({
      scheduler: item.scheduler,
      installed: Boolean(item.installed),
      loaded: item.loaded !== false,
    })),
    projects,
    ...(notices.length > 0 ? { notices } : {}),
    problems,
  };
}

async function checkUnmigratedNotes({ claudeDir, env, fsRoot, now, importClaudeAutoFn, cmdName }) {
  const result = await withStoreEnv(env, () => importClaudeAutoFn({
    claudeDir,
    dryRun: true,
    fsRoot,
    now,
  }));
  const pending = (result?.projects ?? [])
    .filter((item) => (item.imported_notes ?? 0) > 0)
    .map((item) => ({
      slug: item.slug,
      repo_root: item.repo_root ?? null,
      unmigrated_notes: item.imported_notes,
    }));
  const errors = (result?.projects ?? [])
    .filter((item) => item.status === 'error')
    .map((item) => ({
      slug: item.slug,
      repo_root: item.repo_root ?? null,
      error: item.error ?? 'import error',
    }));

  const totalNotes = result?.totals?.imported_notes ?? 0;
  const totalErrors = result?.totals?.errors ?? 0;
  const problems = [];
  if (totalNotes > 0) {
    problems.push(`${totalNotes} unmigrated Claude auto-memory note(s) across ${pending.length} project(s); run \`${cmdName} import claude-auto\`.`);
  }
  if (totalErrors > 0) {
    problems.push(`${totalErrors} error(s) scanning Claude auto-memory notes.`);
  }

  return {
    ok: totalNotes === 0 && totalErrors === 0,
    total_notes: totalNotes,
    total_errors: totalErrors,
    off_limits_skipped: result?.totals?.off_limits ?? 0,
    pending,
    errors,
    problems,
  };
}

function isPlaceholderPath(candidate) {
  const posix = toPosix(candidate);
  return /<[^>]+>/.test(posix) || /(?:^|\/)path\/to(?:\/|$)/i.test(posix) || /\.\.\./.test(posix);
}

function isBenignHomeSubdir(segment) {
  return typeof segment === 'string' && BENIGN_HOME_TOOL_DIRS.has(segment);
}

// Finds project-directory path leaks inside global markdown files while ignoring
// benign tool directories (~/.agents, ~/.claude, ...) and template placeholders.
function findProjectPathLeaks(text) {
  const leaks = [];
  const seen = new Set();
  const lines = text.split('\n');

  const recordLeak = (lineNumber, rawPath) => {
    const trimmed = rawPath.replace(/[.,:;!?`'")\]]+$/, '');
    if (!trimmed || isPlaceholderPath(trimmed) || seen.has(trimmed)) return;
    seen.add(trimmed);
    leaks.push({ line: lineNumber, path: trimmed });
  };

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineNumber = idx + 1;

    for (const match of line.matchAll(/(?:^|[\s"'`(\[=:])((?:\/Users|\/home)\/[^/\s"'`)\]}>,;]+\/[^\s"'`)\]}>,;]+)/g)) {
      const candidate = match[1];
      const parts = candidate.split('/').filter(Boolean);
      const child = parts[2];
      if (!child || isBenignHomeSubdir(child)) continue;
      recordLeak(lineNumber, candidate);
    }

    for (const match of line.matchAll(/(?:^|[\s"'`(\[=:])(~\/[^\s"'`)\]}>,;]+)/g)) {
      const candidate = match[1];
      const child = candidate.slice(2).split('/')[0];
      if (!child || isBenignHomeSubdir(child)) continue;
      recordLeak(lineNumber, candidate);
    }

    for (const match of line.matchAll(/(?:^|[\s"'`(\[=:])([A-Za-z]:\\Users\\[^\\\s"'`)\]}>,;]+\\[^\s"'`)\]}>,;]+)/g)) {
      const candidate = match[1];
      const parts = candidate.split('\\').filter(Boolean);
      const child = parts[3];
      if (!child || isBenignHomeSubdir(child)) continue;
      recordLeak(lineNumber, candidate);
    }
  }

  return leaks;
}

async function collectMarkdownPathsRecursive(dirPath, rootBase, findings, visitedDirs = new Set()) {
  const relDir = toPosix(relative(rootBase, dirPath)) || '.';
  if (isOffLimitsPath(dirPath)) {
    findings.push({
      kind: 'symlink_off_limits',
      file: relDir,
      message: `${relDir} points to an off-limits path (skipped).`,
    });
    return [];
  }
  const realDir = await realpathOrResolved(dirPath);
  if (isOffLimitsPath(realDir)) {
    findings.push({
      kind: 'symlink_off_limits',
      file: relDir,
      message: `${relDir} points to an off-limits path (skipped).`,
    });
    return [];
  }
  if (visitedDirs.has(realDir)) return [];
  visitedDirs.add(realDir);

  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EISDIR') return [];
    if (error.code === 'EACCES' || error.code === 'EPERM' || error.code === 'ELOOP') {
      findings.push({
        kind: 'unreadable_global_file',
        file: relDir,
        message: `Cannot read ${relDir}: ${error.code}`,
      });
      return [];
    }
    throw error;
  }

  const results = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const fullPath = join(dirPath, entry.name);
    const relPath = toPosix(relative(rootBase, fullPath));
    if (isOffLimitsPath(fullPath)) {
      findings.push({
        kind: 'symlink_off_limits',
        file: relPath,
        message: `${relPath} points to an off-limits path (skipped).`,
      });
      continue;
    }
    if (entry.isSymbolicLink()) {
      const realEntry = await realpathOrResolved(fullPath);
      if (isOffLimitsPath(realEntry)) {
        findings.push({
          kind: 'symlink_off_limits',
          file: relPath,
          message: `${relPath} points to an off-limits path (skipped).`,
        });
        continue;
      }
      const targetInfo = await statOrNull(fullPath);
      if (targetInfo?.isDirectory()) {
        results.push(...await collectMarkdownPathsRecursive(fullPath, rootBase, findings, visitedDirs));
        continue;
      }
    }
    if (entry.isDirectory()) {
      results.push(...await collectMarkdownPathsRecursive(fullPath, rootBase, findings, visitedDirs));
    } else if (entry.name.endsWith('.md')) {
      results.push({ fullPath, relPath });
    }
  }
  return results;
}

async function collectDirectFilesWithExtensions(dirPath, rootBase, extensions, findings) {
  const relDir = toPosix(relative(rootBase, dirPath)) || '.';
  if (isOffLimitsPath(dirPath) || isOffLimitsPath(await realpathOrResolved(dirPath))) {
    findings.push({
      kind: 'symlink_off_limits',
      file: relDir,
      message: `${relDir} points to an off-limits path (skipped).`,
    });
    return [];
  }
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EISDIR') return [];
    if (error.code === 'EACCES' || error.code === 'EPERM' || error.code === 'ELOOP') {
      findings.push({
        kind: 'unreadable_global_file',
        file: relDir,
        message: `Cannot read ${relDir}: ${error.code}`,
      });
      return [];
    }
    throw error;
  }
  return entries
    .filter((entry) => !entry.isDirectory() && extensions.some((ext) => entry.name.endsWith(ext)))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => ({ fullPath: join(dirPath, entry.name), relPath: toPosix(relative(rootBase, join(dirPath, entry.name))) }));
}

async function collectDirectMarkdownPaths(dirPath, rootBase, findings) {
  return collectDirectFilesWithExtensions(dirPath, rootBase, ['.md'], findings);
}

function isAgentsSymlink(resolvedPosix, subdirPattern) {
  return subdirPattern.test(resolvedPosix);
}

async function inspectGlobalMarkdownFile(file, kind, harnessDir, findings) {
  if (isOffLimitsPath(file.fullPath)) {
    findings.push({
      kind: 'symlink_off_limits',
      file: file.relPath,
      message: `${file.relPath} points to an off-limits path (skipped).`,
    });
    return;
  }
  const linkInfo = await lstatOrNull(file.fullPath);
  if (!linkInfo) return;

  let isAgentsTarget = false;
  if (linkInfo.isSymbolicLink()) {
    let rawTarget;
    try {
      rawTarget = await readlink(file.fullPath);
    } catch (error) {
      if (isSkippableIoError(error)) {
        findings.push({
          kind: 'unreadable_global_file',
          file: file.relPath,
          message: `Cannot read symlink ${file.relPath}: ${error.code}`,
        });
        return;
      }
      throw error;
    }
    const resolvedTarget = resolve(dirname(file.fullPath), rawTarget);
    const realTarget = await realpathOrResolved(resolvedTarget);
    if (isOffLimitsPath(resolvedTarget) || isOffLimitsPath(realTarget)) {
      findings.push({
        kind: 'symlink_off_limits',
        file: file.relPath,
        message: `${file.relPath} points to an off-limits path (skipped).`,
      });
      return;
    }
    const targetPosix = toPosix(realTarget);
    const unresolvedPosix = toPosix(resolvedTarget);
    isAgentsTarget = targetPosix.includes('/.agents/') || unresolvedPosix.includes('/.agents/');
    const inHarnessDir = targetPosix.startsWith(`${toPosix(harnessDir)}/`);

    if (!isAgentsTarget && !inHarnessDir) {
      findings.push({
        kind: 'symlink_outside_agents',
        file: file.relPath,
        target: targetPosix,
        message: `${file.relPath} is a symlink pointing outside ~/.agents/ (${targetPosix}).`,
      });
    }

    if (kind === 'agent' || kind === 'copilot_agent') {
      const name = basename(file.relPath);
      const allowed = kind === 'copilot_agent' ? ALLOWED_COPILOT_AGENT_NAMES : ALLOWED_AGENT_NAMES;
      const validAgentsLink = isAgentsSymlink(targetPosix, /\/\.agents\/(?:claude-agents|copilot-agents|agents)\//)
        || isAgentsSymlink(unresolvedPosix, /\/\.agents\/(?:claude-agents|copilot-agents|agents)\//);
      if (!allowed.has(name) && !validAgentsLink) {
        findings.push({
          kind: 'non_aw_agent',
          file: file.relPath,
          message: `Non-AW global agent file: ${file.relPath}`,
        });
      }
    } else if (kind === 'rule') {
      const name = basename(file.relPath);
      const validRulesLink = isAgentsSymlink(targetPosix, /\/\.agents\/(?:antigravity-rules|rules)\//)
        || isAgentsSymlink(unresolvedPosix, /\/\.agents\/(?:antigravity-rules|rules)\//);
      if (!AW_RULE_NAME_PATTERN.test(name) && !validRulesLink) {
        findings.push({
          kind: 'non_aw_rule',
          file: file.relPath,
          message: `Non-AW global rule file: ${file.relPath}`,
        });
      }
    }
  } else {
    if (kind === 'agent' && !ALLOWED_AGENT_NAMES.has(basename(file.relPath))) {
      findings.push({
        kind: 'non_aw_agent',
        file: file.relPath,
        message: `Non-AW global agent file: ${file.relPath}`,
      });
    } else if (kind === 'copilot_agent' && !ALLOWED_COPILOT_AGENT_NAMES.has(basename(file.relPath))) {
      findings.push({
        kind: 'non_aw_agent',
        file: file.relPath,
        message: `Non-AW global agent file: ${file.relPath}`,
      });
    } else if (kind === 'rule' && !AW_RULE_NAME_PATTERN.test(basename(file.relPath))) {
      findings.push({
        kind: 'non_aw_rule',
        file: file.relPath,
        message: `Non-AW global rule file: ${file.relPath}`,
      });
    }
  }

  let content;
  try {
    content = await readFile(file.fullPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      findings.push({
        kind: 'broken_symlink',
        file: file.relPath,
        message: `${file.relPath} is a broken symlink.`,
      });
      return;
    }
    if (isSkippableIoError(error)) {
      findings.push({
        kind: 'unreadable_global_file',
        file: file.relPath,
        message: `Cannot read ${file.relPath}: ${error.code}`,
      });
      return;
    }
    throw error;
  }

  for (const leak of findProjectPathLeaks(content)) {
    findings.push({
      kind: 'project_path_leak',
      file: file.relPath,
      line: leak.line,
      path: leak.path,
      message: `Project-directory path leak in ${file.relPath}:${leak.line}: ${leak.path}`,
    });
  }
}

// The user's own agent and rule files are allowed: they are notices, not faults.
const ADVISORY_FINDING_KINDS = new Set(['non_aw_agent', 'non_aw_rule']);

function globalFilesResult(paths, allFindings) {
  const notices = allFindings.filter((item) => ADVISORY_FINDING_KINDS.has(item.kind));
  const findings = allFindings.filter((item) => !ADVISORY_FINDING_KINDS.has(item.kind));
  return {
    ok: findings.length === 0,
    ...paths,
    findings,
    ...(notices.length > 0 ? { notices } : {}),
    problems: findings.map((item) => item.message),
  };
}

async function checkGlobalFiles({ claudeDir }) {
  const findings = [];
  const claudeMd = join(claudeDir, 'CLAUDE.md');
  if (await lstatOrNull(claudeMd)) {
    await inspectGlobalMarkdownFile({ fullPath: claudeMd, relPath: 'CLAUDE.md' }, 'claude_md', claudeDir, findings);
  }

  for (const agentFile of await collectDirectMarkdownPaths(join(claudeDir, 'agents'), claudeDir, findings)) {
    await inspectGlobalMarkdownFile(agentFile, 'agent', claudeDir, findings);
  }

  for (const ruleFile of await collectMarkdownPathsRecursive(join(claudeDir, 'rules'), claudeDir, findings)) {
    await inspectGlobalMarkdownFile(ruleFile, 'rule', claudeDir, findings);
  }

  return globalFilesResult({ claude_dir: claudeDir }, findings);
}

async function readHookLogErrors(projectEntries, baseEnv, cutoffMs) {
  const errors = [];
  const seenLogs = new Set();

  for (const item of projectEntries) {
    const candidate = typeof item === 'string' ? item : item?.root;
    const storeEnv = (typeof item === 'object' && item?.env) ? item.env : baseEnv;
    if (!candidate || isOffLimitsPath(candidate)) continue;
    const realRoot = await realpathOrResolved(candidate);
    if (isOffLimitsPath(realRoot)) continue;

    const layout = resolveStoreLayout(realRoot, storeEnv);
    const logPath = join(realRoot, ...layout.cache, 'hook.log');
    if (seenLogs.has(logPath)) continue;
    seenLogs.add(logPath);

    let text;
    try {
      text = await readFile(logPath, 'utf8');
    } catch (error) {
      if (isSkippableIoError(error)) continue;
      throw error;
    }

    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const match = line.match(/^(\d{4}-\d{2}-\d{2}T[^\s]+)\s+(\S+)\s+(\S+)\s+(.*)$/);
      if (!match) continue;
      const [, iso, event, level, message] = match;
      if (level !== 'error') continue;
      const ts = Date.parse(iso);
      if (!Number.isFinite(ts) || ts < cutoffMs) continue;
      errors.push({
        root: realRoot,
        timestamp: iso,
        event,
        message: truncate(message),
      });
    }
  }

  return errors;
}

async function collectRecentTranscripts(claudeDir, cutoffMs, maxTranscriptFiles) {
  const projectsDir = join(claudeDir, 'projects');
  let slugEntries;
  try {
    slugEntries = await readdir(projectsDir, { withFileTypes: true });
  } catch (error) {
    if (isSkippableIoError(error)) return [];
    throw error;
  }

  const candidates = [];
  const walkSlugDir = async (dirPath, slug) => {
    let entries;
    try {
      entries = await readdir(dirPath, { withFileTypes: true });
    } catch (error) {
      if (isSkippableIoError(error)) return;
      throw error;
    }
    for (const entry of entries) {
      const fullPath = join(dirPath, entry.name);
      const realEntryPath = await realpathOrResolved(fullPath);
      if (isOffLimitsPath(fullPath) || isOffLimitsPath(realEntryPath)) continue;
      if (entry.isDirectory()) {
        await walkSlugDir(fullPath, slug);
      } else if (entry.name.endsWith('.jsonl')) {
        const info = await statOrNull(fullPath);
        if (!info || !info.isFile() || info.mtimeMs < cutoffMs) continue;
        candidates.push({ fullPath, slug, mtimeMs: info.mtimeMs, size: info.size });
      }
    }
  };

  for (const slugEntry of slugEntries) {
    if (!slugEntry.isDirectory()) continue;
    const slug = slugEntry.name;
    if (isOffLimitsSlug(slug)) continue;
    const slugPath = join(projectsDir, slug);
    const realSlugPath = await realpathOrResolved(slugPath);
    if (isOffLimitsPath(slugPath) || isOffLimitsPath(realSlugPath)) continue;
    await walkSlugDir(slugPath, slug);
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates.slice(0, maxTranscriptFiles);
}

async function readTrailingLines(filePath, size, maxBytes) {
  if (size <= 0) return [];
  const start = Math.max(0, size - maxBytes);
  const length = size - start;
  let handle;
  try {
    handle = await open(filePath, 'r');
  } catch (error) {
    if (isSkippableIoError(error)) return [];
    throw error;
  }
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    let text = buffer.subarray(0, bytesRead).toString('utf8');
    if (start > 0) {
      const firstNewline = text.indexOf('\n');
      text = firstNewline === -1 ? '' : text.slice(firstNewline + 1);
    }
    return text.split('\n').filter((line) => line.trim() !== '');
  } catch (error) {
    if (isSkippableIoError(error)) return [];
    throw error;
  } finally {
    await handle.close();
  }
}

function matchesMemoryHook(src, entry, configuredCommands, cmdName) {
  const candidates = [
    src?.command,
    src?.hookCommand,
    src?.hookName,
    src?.hook?.command,
    src?.error,
    src?.stderr,
    typeof src?.content === 'string' ? src.content : null,
    entry?.command,
    entry?.hookCommand,
    entry?.hookName,
    entry?.hook?.command,
  ].filter((value) => typeof value === 'string' && value !== '');

  const cmdPattern = cmdName ? new RegExp(`\\b${escapeRegExp(cmdName)}\\b`, 'i') : null;
  for (const text of candidates) {
    if (isMnemaHookCommand(text)) return true;
    if (configuredCommands.has(text)) return true;
    if (/\b(?:aw-memory|mnema|aw-skills|model-split)\b/i.test(text)) return true;
    if (cmdPattern && cmdPattern.test(text)) return true;
  }
  return false;
}

function unwrapHookNonBlockingError(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (entry.attachment && typeof entry.attachment === 'object' && entry.attachment.type === 'hook_non_blocking_error') {
    return entry.attachment;
  }
  if (entry.data && typeof entry.data === 'object' && entry.data.type === 'hook_non_blocking_error') {
    return entry.data;
  }
  if (entry.subtype === 'hook_non_blocking_error' || entry.type === 'hook_non_blocking_error') {
    return entry;
  }
  return null;
}

async function scanTranscriptHookErrors({ claudeDir, settingsState, cutoffMs, maxTranscriptFiles, maxTranscriptBytes, cmdName }) {
  const configuredCommands = new Set(
    settingsState.error ? [] : collectConfiguredHookEntries(settingsState.settings).map((item) => item.command),
  );
  const transcripts = await collectRecentTranscripts(claudeDir, cutoffMs, maxTranscriptFiles);
  const errors = [];

  for (const transcript of transcripts) {
    const lines = await readTrailingLines(transcript.fullPath, transcript.size, maxTranscriptBytes);
    let skipTranscript = false;
    const fileErrors = [];

    for (const line of lines) {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!entry || typeof entry !== 'object') continue;
      if (typeof entry.cwd === 'string' && isOffLimitsPath(entry.cwd)) {
        skipTranscript = true;
        break;
      }
      const src = unwrapHookNonBlockingError(entry);
      if (!src) continue;
      if (typeof src.cwd === 'string' && isOffLimitsPath(src.cwd)) {
        skipTranscript = true;
        break;
      }
      const tsValue = typeof entry.timestamp === 'string' ? entry.timestamp : (typeof src.timestamp === 'string' ? src.timestamp : null);
      if (tsValue) {
        const ts = Date.parse(tsValue);
        if (Number.isFinite(ts) && ts < cutoffMs) continue;
      }
      if (!matchesMemoryHook(src, entry, configuredCommands, cmdName)) continue;
      fileErrors.push({
        slug: transcript.slug,
        file: basename(transcript.fullPath),
        timestamp: tsValue,
        hook: src.hookName ?? src.hookEvent ?? entry.hookName ?? entry.hookEvent ?? null,
        error: truncate(src.error || src.stderr || src.command || src.hookCommand || src.hookName || 'hook_non_blocking_error'),
      });
    }

    if (!skipTranscript) {
      errors.push(...fileErrors);
    }
  }

  return { scannedFiles: transcripts.length, errors };
}

async function checkHookErrors({ root, env, claudeDir, settingsState, schedulerCheck, now, maxTranscriptFiles, maxTranscriptBytes, logDays, cmdName }) {
  const cutoffMs = now.getTime() - logDays * 86_400_000;
  const candidateEntries = [];
  if (root && !isOffLimitsPath(root)) {
    const rootEnv = await resolveProjectStoreEnv(root, env);
    candidateEntries.push({ root, env: rootEnv });
  }
  for (const proj of schedulerCheck.projects ?? []) {
    if (!proj?.root || proj.off_limits || isOffLimitsPath(proj.root)) continue;
    const projEnv = proj.store_dir ? { ...env, MNEMA_STORE_DIR: proj.store_dir } : await resolveProjectStoreEnv(proj.root, env);
    candidateEntries.push({ root: proj.root, env: projEnv });
  }

  const hookLogErrors = await readHookLogErrors(candidateEntries, env, cutoffMs);
  const transcriptScan = await scanTranscriptHookErrors({
    claudeDir,
    settingsState,
    cutoffMs,
    maxTranscriptFiles,
    maxTranscriptBytes,
    cmdName,
  });

  const problems = [];
  if (hookLogErrors.length > 0) {
    problems.push(`${hookLogErrors.length} error(s) in hook.log over the last ${logDays} day(s).`);
  }
  if (transcriptScan.errors.length > 0) {
    problems.push(`${transcriptScan.errors.length} error(s) from the hooks in your Claude settings (memory hooks included) in recent transcripts.`);
  }

  return {
    ok: hookLogErrors.length === 0 && transcriptScan.errors.length === 0,
    log_days: logDays,
    scanned_transcripts: transcriptScan.scannedFiles,
    hook_log_errors: hookLogErrors,
    transcript_errors: transcriptScan.errors,
    problems,
  };
}

export async function runClaudeDoctor(options = {}) {
  const {
    root = process.cwd(),
    env = process.env,
    home: explicitHome,
    claudeDir,
    settingsPath,
    fsRoot,
    now = new Date(),
    hookStatusFn = hookStatus,
    scheduleStatusFn = scheduleStatus,
    listProjectsFn,
    importClaudeAutoFn = importClaudeAuto,
    maxTranscriptFiles = DEFAULT_MAX_TRANSCRIPT_FILES,
    maxTranscriptBytes = DEFAULT_MAX_TRANSCRIPT_BYTES,
    logDays = DEFAULT_LOG_DAYS,
  } = options;

  const currentNow = now instanceof Date ? now : new Date(now);
  const resolvedRoot = resolve(root);
  const resolvedHome = explicitHome || env.AW_HOME || env.HOME || env.USERPROFILE || homedir();
  const resolvedSettingsPath = settingsPath
    ? resolve(settingsPath)
    : (env.MNEMA_USER_SETTINGS
      ? resolve(env.MNEMA_USER_SETTINGS)
      : (env.AW_USER_SETTINGS
        ? resolve(env.AW_USER_SETTINGS)
        : (claudeDir ? join(resolve(claudeDir), 'settings.json') : userSettingsPath(env, resolvedHome))));
  const hasCustomSettingsPath = Boolean(settingsPath || env.MNEMA_USER_SETTINGS || env.AW_USER_SETTINGS);
  const resolvedClaudeDir = claudeDir
    ? resolve(claudeDir)
    : (hasCustomSettingsPath ? dirname(resolvedSettingsPath) : join(resolvedHome, '.claude'));
  const cmdName = cliName(env);

  const settingsState = await readSettingsFile(resolvedSettingsPath);

  const hooks = await checkHooks({
    root: resolvedRoot,
    env,
    explicitHome,
    home: resolvedHome,
    settingsPath: resolvedSettingsPath,
    settingsState,
    hookStatusFn,
    cmdName,
  });
  // The AW installer sets these; standalone Mnema only recommends them.
  const advisory = !resolveBrand(env).isAw;
  const auto_memory = checkAutoMemory(settingsState, resolvedSettingsPath, { advisory });
  const auto_compact_window = checkAutoCompactWindow(settingsState, env, { advisory });
  const scheduler = await checkScheduler({
    env,
    explicitHome,
    now: currentNow,
    scheduleStatusFn,
    listProjectsFn,
    cmdName,
  });
  const unmigrated_notes = await checkUnmigratedNotes({
    claudeDir: resolvedClaudeDir,
    env,
    fsRoot,
    now: currentNow,
    importClaudeAutoFn,
    cmdName,
  });
  const global_files = await withUnmanagedMcp(await checkGlobalFiles({ claudeDir: resolvedClaudeDir }), { app: 'claude-code', file: join(resolvedHome, '.claude.json'), env, home: resolvedHome });
  const hook_errors = await checkHookErrors({
    root: resolvedRoot,
    env,
    claudeDir: resolvedClaudeDir,
    settingsState,
    schedulerCheck: scheduler,
    now: currentNow,
    maxTranscriptFiles,
    maxTranscriptBytes,
    logDays,
    cmdName,
  });

  const checks = {
    hooks,
    auto_memory,
    auto_compact_window,
    scheduler,
    unmigrated_notes,
    global_files,
    hook_errors,
  };

  const issues = [];
  for (const name of CHECK_ORDER) {
    for (const message of checks[name].problems ?? []) {
      issues.push({ check: name, severity: 'error', message });
    }
  }

  const passed = CHECK_ORDER.filter((name) => checks[name].ok).length;
  const failed = CHECK_ORDER.length - passed;

  return {
    ok: true,
    harness: 'claude',
    healthy: issues.length === 0,
    checked_at: currentNow.toISOString(),
    summary: {
      passed,
      failed,
      total: CHECK_ORDER.length,
      issues: issues.length,
    },
    checks,
    issues,
  };
}

async function inspectSymlinkEntry({ fullPath, relPath, harnessDir = null, requireAgentsOrHarness = false }, findings) {
  if (isOffLimitsPath(fullPath)) {
    findings.push({
      kind: 'symlink_off_limits',
      file: relPath,
      message: `${relPath} points to an off-limits path (skipped).`,
    });
    return { exists: true, ok: false };
  }
  const linkInfo = await lstatOrNull(fullPath);
  if (!linkInfo) return { exists: false, ok: true };

  if (linkInfo.isSymbolicLink()) {
    let rawTarget;
    try {
      rawTarget = await readlink(fullPath);
    } catch (error) {
      if (isSkippableIoError(error)) {
        findings.push({
          kind: 'unreadable_global_file',
          file: relPath,
          message: `Cannot read symlink ${relPath}: ${error.code}`,
        });
        return { exists: true, ok: false };
      }
      throw error;
    }
    const resolvedTarget = resolve(dirname(fullPath), rawTarget);
    const realTarget = await realpathOrResolved(resolvedTarget);
    if (isOffLimitsPath(resolvedTarget) || isOffLimitsPath(realTarget)) {
      findings.push({
        kind: 'symlink_off_limits',
        file: relPath,
        message: `${relPath} points to an off-limits path (skipped).`,
      });
      return { exists: true, ok: false };
    }
    const targetPosix = toPosix(realTarget);
    const unresolvedPosix = toPosix(resolvedTarget);
    if (requireAgentsOrHarness) {
      const isAgentsTarget = targetPosix.includes('/.agents/') || unresolvedPosix.includes('/.agents/');
      const inHarnessDir = harnessDir ? targetPosix.startsWith(`${toPosix(harnessDir)}/`) : false;
      if (!isAgentsTarget && !inHarnessDir) {
        findings.push({
          kind: 'symlink_outside_agents',
          file: relPath,
          target: targetPosix,
          message: `${relPath} is a symlink pointing outside ~/.agents/ (${targetPosix}).`,
        });
      }
    }
    if (!(await statOrNull(fullPath))) {
      findings.push({
        kind: 'broken_symlink',
        file: relPath,
        message: `${relPath} is a broken symlink.`,
      });
      return { exists: true, ok: false };
    }
    return { exists: true, ok: true };
  }

  const realTarget = await realpathOrResolved(fullPath);
  if (isOffLimitsPath(realTarget)) {
    findings.push({
      kind: 'symlink_off_limits',
      file: relPath,
      message: `${relPath} points to an off-limits path (skipped).`,
    });
    return { exists: true, ok: false };
  }
  return { exists: true, ok: true };
}

async function checkCodexGlobalFiles({ codexDir, home, cmdName }) {
  const findings = [];
  const agentsMd = join(codexDir, 'AGENTS.md');
  const hasAgentsMd = Boolean(await lstatOrNull(agentsMd));
  if (hasAgentsMd) {
    await inspectGlobalMarkdownFile({ fullPath: agentsMd, relPath: 'AGENTS.md' }, 'agents_md', codexDir, findings);
  } else if (cmdName === 'aw-memory') {
    findings.push({
      kind: 'missing_global_file',
      file: 'AGENTS.md',
      message: 'Missing required global instruction file: AGENTS.md',
    });
  }

  for (const agentFile of await collectDirectFilesWithExtensions(join(codexDir, 'agents'), codexDir, ['.toml', '.md'], findings)) {
    await inspectGlobalMarkdownFile(agentFile, 'codex_agent', codexDir, findings);
  }
  if (cmdName === 'aw-memory') {
    for (const roleFile of REQUIRED_CODEX_TOML_AGENTS) {
      if (!(await lstatOrNull(join(codexDir, 'agents', roleFile)))) {
        findings.push({
          kind: 'missing_global_file',
          file: `agents/${roleFile}`,
          message: `Missing required Codex agent file: agents/${roleFile}`,
        });
      }
    }
  }

  for (const sub of ['skills', 'references']) {
    await inspectSymlinkEntry({
      fullPath: join(home, '.agents', sub),
      relPath: `.agents/${sub}`,
    }, findings);
  }

  return globalFilesResult({ codex_dir: codexDir }, findings);
}

async function inspectAntigravitySkillsJson(skillsJsonPath, antigravityDir, home, findings) {
  const linkCheck = await inspectSymlinkEntry({
    fullPath: skillsJsonPath,
    relPath: 'skills.json',
    harnessDir: antigravityDir,
    requireAgentsOrHarness: true,
  }, findings);
  if (!linkCheck.exists || !linkCheck.ok) return;

  let text;
  try {
    text = await readFile(skillsJsonPath, 'utf8');
  } catch (error) {
    if (isSkippableIoError(error)) {
      findings.push({
        kind: 'unreadable_global_file',
        file: 'skills.json',
        message: `Cannot read skills.json: ${error.code}`,
      });
      return;
    }
    throw error;
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    findings.push({
      kind: 'invalid_skills_json',
      file: 'skills.json',
      message: `skills.json is invalid JSON (${error.message}).`,
    });
    return;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.entries)) {
    findings.push({
      kind: 'invalid_skills_json',
      file: 'skills.json',
      message: 'skills.json must be a JSON object with an "entries" array.',
    });
    return;
  }

  for (let idx = 0; idx < parsed.entries.length; idx += 1) {
    const entry = parsed.entries[idx];
    const rawPath = typeof entry === 'string' ? entry : entry?.path;
    if (typeof rawPath !== 'string' || rawPath.trim() === '') {
      findings.push({
        kind: 'invalid_skills_json',
        file: 'skills.json',
        message: `skills.json entries[${idx}] is missing a valid path string.`,
      });
      continue;
    }
    const resolvedEntry = expandHomeToken(rawPath, home) ?? resolve(antigravityDir, rawPath);
    if (isOffLimitsPath(resolvedEntry) || isOffLimitsPath(await realpathOrResolved(resolvedEntry))) {
      findings.push({
        kind: 'symlink_off_limits',
        file: 'skills.json',
        path: resolvedEntry,
        message: `skills.json entries[${idx}] points to an off-limits path (skipped).`,
      });
      continue;
    }
    if (!(await statOrNull(resolvedEntry))) {
      findings.push({
        kind: 'missing_skills_entry',
        file: 'skills.json',
        path: resolvedEntry,
        message: `skills.json entries[${idx}] path does not exist: ${resolvedEntry}`,
      });
    }
  }
}

async function checkCursorGlobalFiles({ cursorDir, home, cmdName }) {
  const findings = [];
  for (const sub of ['skills', 'references']) {
    const entry = await inspectSymlinkEntry({
      fullPath: join(cursorDir, sub),
      relPath: sub,
      harnessDir: cursorDir,
      requireAgentsOrHarness: true,
    }, findings);
    if (!entry.exists && cmdName === 'aw-memory') {
      findings.push({
        kind: 'missing_global_file',
        file: sub,
        message: `Missing required Cursor ${sub} entry: ${sub}`,
      });
    }
  }

  for (const sub of ['skills', 'references']) {
    await inspectSymlinkEntry({
      fullPath: join(home, '.agents', sub),
      relPath: `.agents/${sub}`,
    }, findings);
  }

  return globalFilesResult({ cursor_dir: cursorDir }, findings);
}

function stripJsoncCommentsAndTrailingCommas(text) {
  let out = '';
  let inString = false;
  let escape = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inLineComment) {
      if (ch === '\n' || ch === '\r') {
        inLineComment = false;
        out += ch;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    out += ch;
  }
  let stripped = '';
  inString = false;
  escape = false;
  for (let i = 0; i < out.length; i += 1) {
    const ch = out[i];
    if (inString) {
      stripped += ch;
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      stripped += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j += 1;
      if (out[j] === '}' || out[j] === ']') continue;
    }
    stripped += ch;
  }
  return stripped;
}

function parseJsoncObject(text) {
  const parsed = JSON.parse(stripJsoncCommentsAndTrailingCommas(text));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('must be a JSON object');
  }
  return parsed;
}

function hasIsolatedAwHome(env) {
  return Boolean(env?.AW_HOME && (!env.HOME || resolve(env.AW_HOME) !== resolve(env.HOME)));
}

function defaultVscodeUserDir(platform, env, home, { ignoreXdg = false } = {}) {
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Code', 'User');
  if (platform === 'win32') return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Code', 'User');
  return join((!ignoreXdg && env.XDG_CONFIG_HOME) || join(home, '.config'), 'Code', 'User');
}

async function readJsoncConfigFile(fullPath, relPath, findings, invalidKind) {
  if (isOffLimitsPath(fullPath) || isOffLimitsPath(await realpathOrResolved(fullPath))) {
    findings.push({
      kind: 'symlink_off_limits',
      file: relPath,
      message: `${relPath} points to an off-limits path (skipped).`,
    });
    return null;
  }
  let text;
  try {
    text = await readFile(fullPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    if (isSkippableIoError(error)) {
      findings.push({
        kind: 'unreadable_global_file',
        file: relPath,
        message: `Cannot read ${relPath}: ${error.code}`,
      });
      return null;
    }
    throw error;
  }
  try {
    return parseJsoncObject(text);
  } catch (error) {
    findings.push({
      kind: invalidKind,
      file: relPath,
      message: `Invalid ${relPath}: ${error.message}`,
    });
    return null;
  }
}

async function checkCopilotGlobalFiles({ copilotDir, vscodeUserDir, home, env = process.env, cmdName }) {
  const findings = [];

  // ~/.copilot/hooks/*.json
  for (const hookFile of await collectDirectFilesWithExtensions(join(copilotDir, 'hooks'), copilotDir, ['.json'], findings)) {
    const linkCheck = await inspectSymlinkEntry({
      fullPath: hookFile.fullPath,
      relPath: hookFile.relPath,
      harnessDir: copilotDir,
      requireAgentsOrHarness: false,
    }, findings);
    if (!linkCheck.exists || !linkCheck.ok) continue;
    try {
      const parsed = JSON.parse(await readFile(hookFile.fullPath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        findings.push({
          kind: 'invalid_hooks_json',
          file: hookFile.relPath,
          message: `${hookFile.relPath} must be a JSON object.`,
        });
      }
    } catch (error) {
      if (isSkippableIoError(error)) {
        findings.push({
          kind: 'unreadable_global_file',
          file: hookFile.relPath,
          message: `Cannot read ${hookFile.relPath}: ${error.code}`,
        });
      } else {
        findings.push({
          kind: 'invalid_hooks_json',
          file: hookFile.relPath,
          message: `Invalid Copilot hooks JSON in ${hookFile.relPath}: ${error.message}`,
        });
      }
    }
  }

  // ~/.copilot/copilot-instructions.md
  const instructionsPath = join(copilotDir, 'copilot-instructions.md');
  if (await lstatOrNull(instructionsPath)) {
    await inspectGlobalMarkdownFile({ fullPath: instructionsPath, relPath: 'copilot-instructions.md' }, 'copilot_instructions', copilotDir, findings);
  } else if (cmdName === 'aw-memory') {
    findings.push({
      kind: 'missing_global_file',
      file: 'copilot-instructions.md',
      message: 'Missing required Copilot instructions file: copilot-instructions.md',
    });
  }

  // ~/.copilot/skills
  const skillsEntry = await inspectSymlinkEntry({
    fullPath: join(copilotDir, 'skills'),
    relPath: 'skills',
    harnessDir: copilotDir,
    requireAgentsOrHarness: true,
  }, findings);
  if (!skillsEntry.exists && cmdName === 'aw-memory') {
    findings.push({
      kind: 'missing_global_file',
      file: 'skills',
      message: 'Missing required Copilot skills entry: skills',
    });
  }

  // ~/.copilot/agents (*.md and *.agent.md)
  const agentsDir = join(copilotDir, 'agents');
  const agentsEntry = await inspectSymlinkEntry({
    fullPath: agentsDir,
    relPath: 'agents',
    harnessDir: copilotDir,
    requireAgentsOrHarness: true,
  }, findings);
  if (agentsEntry.ok) {
    for (const agentFile of await collectDirectFilesWithExtensions(agentsDir, copilotDir, ['.md'], findings)) {
      await inspectGlobalMarkdownFile(agentFile, 'copilot_agent', copilotDir, findings);
    }
  }
  if (cmdName === 'aw-memory') {
    for (const role of COPILOT_AGENT_ROLES) {
      const hasMd = Boolean(await lstatOrNull(join(agentsDir, `${role}.md`)));
      const hasAgentMd = Boolean(await lstatOrNull(join(agentsDir, `${role}.agent.md`)));
      if (!hasMd && !hasAgentMd) {
        findings.push({
          kind: 'missing_global_file',
          file: `agents/${role}.agent.md`,
          message: `Missing required Copilot agent file: agents/${role}.md or agents/${role}.agent.md`,
        });
      }
    }
  }

  // ~/.agents/{skills,references}
  for (const sub of ['skills', 'references']) {
    await inspectSymlinkEntry({
      fullPath: join(home, '.agents', sub),
      relPath: `.agents/${sub}`,
    }, findings);
  }

  // VS Code User settings.json & mcp.json (JSONC-tolerant)
  if (vscodeUserDir) {
    const vscodeSettings = join(vscodeUserDir, 'settings.json');
    if (await lstatOrNull(vscodeSettings)) {
      await readJsoncConfigFile(vscodeSettings, 'vscode/settings.json', findings, 'invalid_vscode_settings');
    }
    const vscodeMcp = join(vscodeUserDir, 'mcp.json');
    if (await lstatOrNull(vscodeMcp)) {
      const parsedMcp = await readJsoncConfigFile(vscodeMcp, 'vscode/mcp.json', findings, 'invalid_vscode_mcp');
      const vscodeRecorded = isRecordedMcpFile(await readMcpClientsRecord({ env, home }), 'vscode', vscodeMcp);
      if (parsedMcp && !vscodeRecorded && (parsedMcp.servers?.mnema || parsedMcp.mcpServers?.mnema)) {
        findings.push({
          kind: 'stale_vscode_mcp',
          file: 'vscode/mcp.json',
          message: 'Stale mnema MCP server entry in VS Code mcp.json (remove servers.mnema / mcpServers.mnema).',
        });
      }
    }
  }

  return globalFilesResult({ copilot_dir: copilotDir, vscode_user_dir: vscodeUserDir ?? null }, findings);
}

async function checkAntigravityGlobalFiles({ antigravityDir, home, cmdName }) {
  const findings = [];
  const agentsMd = join(antigravityDir, 'AGENTS.md');
  if (await lstatOrNull(agentsMd)) {
    await inspectGlobalMarkdownFile({ fullPath: agentsMd, relPath: 'AGENTS.md' }, 'agents_md', antigravityDir, findings);
  } else if (cmdName === 'aw-memory') {
    findings.push({
      kind: 'missing_global_file',
      file: 'AGENTS.md',
      message: 'Missing required global instruction file: AGENTS.md',
    });
  }

  for (const agentFile of await collectDirectMarkdownPaths(join(antigravityDir, 'agents'), antigravityDir, findings)) {
    await inspectGlobalMarkdownFile(agentFile, 'agent', antigravityDir, findings);
  }
  if (cmdName === 'aw-memory') {
    for (const roleFile of REQUIRED_ANTIGRAVITY_MD_AGENTS) {
      if (!(await lstatOrNull(join(antigravityDir, 'agents', roleFile)))) {
        findings.push({
          kind: 'missing_global_file',
          file: `agents/${roleFile}`,
          message: `Missing required Antigravity agent file: agents/${roleFile}`,
        });
      }
    }
  }

  for (const ruleFile of await collectMarkdownPathsRecursive(join(antigravityDir, 'rules'), antigravityDir, findings)) {
    await inspectGlobalMarkdownFile(ruleFile, 'rule', antigravityDir, findings);
  }

  await inspectSymlinkEntry({
    fullPath: join(antigravityDir, 'references'),
    relPath: 'references',
    harnessDir: antigravityDir,
    requireAgentsOrHarness: true,
  }, findings);

  const skillsJsonPath = join(antigravityDir, 'skills.json');
  if (await lstatOrNull(skillsJsonPath)) {
    await inspectAntigravitySkillsJson(skillsJsonPath, antigravityDir, home, findings);
  } else if (cmdName === 'aw-memory') {
    findings.push({
      kind: 'missing_global_file',
      file: 'skills.json',
      message: 'Missing required Antigravity skills file: skills.json',
    });
  }

  return globalFilesResult({ antigravity_dir: antigravityDir }, findings);
}

async function checkSimpleHookErrors({ root, env, schedulerCheck, now, logDays, redactCodex = false }) {
  const cutoffMs = now.getTime() - logDays * 86_400_000;
  const candidateEntries = [];
  if (root && !isOffLimitsPath(root)) {
    const rootEnv = await resolveProjectStoreEnv(root, env);
    candidateEntries.push({ root, env: rootEnv });
  }
  for (const proj of schedulerCheck.projects ?? []) {
    if (!proj?.root || proj.off_limits || isOffLimitsPath(proj.root)) continue;
    const projEnv = proj.store_dir ? { ...env, MNEMA_STORE_DIR: proj.store_dir } : await resolveProjectStoreEnv(proj.root, env);
    candidateEntries.push({ root: proj.root, env: projEnv });
  }

  const hookLogErrors = await readHookLogErrors(candidateEntries, env, cutoffMs);
  const problems = [];
  if (hookLogErrors.length > 0) {
    problems.push(`${hookLogErrors.length} error(s) in hook.log over the last ${logDays} day(s).`);
  }

  return {
    ok: hookLogErrors.length === 0,
    log_days: logDays,
    hook_log_errors: redactCodex ? hookLogErrors.map(({ message, ...entry }) => {
      const reason = /^codex-invocation\/v1 failed (invalid-input|runtime-error|unsupported-event)\b/.exec(message)?.[1];
      return {
        ...entry,
        harness: reason ? 'codex' : 'unknown',
        message: reason ?? (/^unknown hook event:/.test(message) ? 'legacy hook runner rejected the event' : 'unattributed legacy hook error'),
      };
    }) : hookLogErrors,
    transcript_errors: [],
    problems,
  };
}

function buildDoctorReport(harness, checkOrder, checks, currentNow) {
  const issues = [];
  for (const name of checkOrder) {
    for (const message of checks[name].problems ?? []) {
      issues.push({ check: name, severity: 'error', message });
    }
  }
  const passed = checkOrder.filter((name) => checks[name].ok).length;
  const failed = checkOrder.length - passed;
  return {
    ok: true,
    harness,
    healthy: issues.length === 0,
    checked_at: currentNow.toISOString(),
    summary: {
      passed,
      failed,
      total: checkOrder.length,
      issues: issues.length,
    },
    checks,
    issues,
  };
}

export async function runCodexDoctor(options = {}) {
  const {
    root = process.cwd(),
    env = process.env,
    home: explicitHome,
    codexDir,
    settingsPath,
    now = new Date(),
    hookStatusFn = hookStatus,
    scheduleStatusFn = scheduleStatus,
    listProjectsFn,
    logDays = DEFAULT_LOG_DAYS,
    nativeHooksFn = listNativeCodexHooks,
  } = options;

  const currentNow = now instanceof Date ? now : new Date(now);
  const resolvedRoot = resolve(root);
  const resolvedHome = explicitHome || env.AW_HOME || env.HOME || env.USERPROFILE || homedir();
  const envCodexHome = typeof env.CODEX_HOME === 'string' && env.CODEX_HOME.trim() !== ''
    ? resolve(env.CODEX_HOME)
    : null;
  const resolvedSettingsPath = settingsPath
    ? resolve(settingsPath)
    : (env.MNEMA_CODEX_USER_SETTINGS
      ? resolve(env.MNEMA_CODEX_USER_SETTINGS)
      : (env.AW_CODEX_USER_SETTINGS
        ? resolve(env.AW_CODEX_USER_SETTINGS)
        : (codexDir
          ? join(resolve(codexDir), 'hooks.json')
          : (envCodexHome
            ? join(envCodexHome, 'hooks.json')
            : codexUserSettingsPath(env, resolvedHome)))));
  const hasCustomSettingsPath = Boolean(settingsPath || env.MNEMA_CODEX_USER_SETTINGS || env.AW_CODEX_USER_SETTINGS);
  const resolvedCodexDir = codexDir
    ? resolve(codexDir)
    : (hasCustomSettingsPath ? dirname(resolvedSettingsPath) : (envCodexHome ?? join(resolvedHome, '.codex')));
  const cmdName = cliName(env);
  const settingsState = await readSettingsFile(resolvedSettingsPath);

  const hooks = await checkUserTargetHooks({
    harness: 'codex',
    targetLabel: 'Codex',
    root: resolvedRoot,
    env,
    explicitHome,
    home: resolvedHome,
    settingsPath: resolvedSettingsPath,
    settingsState,
    hookStatusFn,
    cmdName,
  });
  const rtk = await checkRtk({
    harness: 'codex',
    env,
    home: resolvedHome,
    settingsPath: resolvedSettingsPath,
    settingsState,
  });
  const scheduler = await checkScheduler({
    env,
    explicitHome,
    now: currentNow,
    scheduleStatusFn,
    listProjectsFn,
    cmdName,
  });
  const global_files = await withUnmanagedMcp(await checkCodexGlobalFiles({
    codexDir: resolvedCodexDir,
    home: resolvedHome,
    cmdName,
  }), { app: 'codex', file: join(resolvedCodexDir, 'config.toml'), env, home: resolvedHome });
  const hook_errors = await checkSimpleHookErrors({
    root: resolvedRoot,
    env,
    schedulerCheck: scheduler,
    now: currentNow,
    logDays,
    redactCodex: resolveBrandForEnv(env, MODULE_BRAND).isAw,
  });

  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  if (brand.isAw) {
    const configured = Object.entries(settingsState.settings.hooks ?? {}).flatMap(([event, groups]) => {
      if (!Array.isArray(groups)) return [];
      const commands = groups.flatMap(group => Array.isArray(group?.hooks) ? group.hooks : [])
        .flatMap(entry => [entry?.command, entry?.commandWindows])
        .filter(command => typeof command === 'string' && command.endsWith(brand.codexUserHookMarker));
      return commands.length ? [[event, commands]] : [];
    });
    const realRoot = await realpathOrResolved(resolvedRoot);
    let observations = {};
    if (!isOffLimitsPath(realRoot)) {
      const projectEnv = await resolveProjectStoreEnv(realRoot, env);
      const cache = await realpathOrResolved(join(realRoot, ...resolveStoreLayout(realRoot, projectEnv).cache));
      if (cache.startsWith(realRoot + sep)) {
        observations = await readCodexHookObservations(cache, currentNow.getTime() - logDays * 86400000);
      }
    }
    const entries = configured.length && !isOffLimitsPath(realRoot)
      ? await nativeHooksFn({ root: realRoot, env: { ...env, CODEX_HOME: resolvedCodexDir } }) : null;
    hooks.invocations = {
      project: realRoot,
      host: 'codex',
      native_status: entries ? 'observed' : 'not_testable',
      events: describeCodexHookObservations(configured, entries, observations),
    };
  }

  return buildDoctorReport('codex', CODEX_ANTIGRAVITY_CHECK_ORDER, {
    hooks,
    rtk,
    scheduler,
    global_files,
    hook_errors,
  }, currentNow);
}

export async function runAntigravityDoctor(options = {}) {
  const {
    root = process.cwd(),
    env = process.env,
    home: explicitHome,
    antigravityDir,
    settingsPath,
    now = new Date(),
    hookStatusFn = hookStatus,
    scheduleStatusFn = scheduleStatus,
    listProjectsFn,
    logDays = DEFAULT_LOG_DAYS,
  } = options;

  const currentNow = now instanceof Date ? now : new Date(now);
  const resolvedRoot = resolve(root);
  const resolvedHome = explicitHome || env.AW_HOME || env.HOME || env.USERPROFILE || homedir();
  const envGeminiConfig = typeof env.GEMINI_CONFIG_DIR === 'string' && env.GEMINI_CONFIG_DIR.trim() !== ''
    ? resolve(env.GEMINI_CONFIG_DIR)
    : null;
  const resolvedSettingsPath = settingsPath
    ? resolve(settingsPath)
    : (env.MNEMA_ANTIGRAVITY_USER_SETTINGS
      ? resolve(env.MNEMA_ANTIGRAVITY_USER_SETTINGS)
      : (env.AW_ANTIGRAVITY_USER_SETTINGS
        ? resolve(env.AW_ANTIGRAVITY_USER_SETTINGS)
        : (antigravityDir
          ? join(resolve(antigravityDir), 'hooks.json')
          : (envGeminiConfig
            ? join(envGeminiConfig, 'hooks.json')
            : antigravityUserSettingsPath(env, resolvedHome)))));
  const hasCustomSettingsPath = Boolean(settingsPath || env.MNEMA_ANTIGRAVITY_USER_SETTINGS || env.AW_ANTIGRAVITY_USER_SETTINGS);
  const resolvedAntigravityDir = antigravityDir
    ? resolve(antigravityDir)
    : (hasCustomSettingsPath ? dirname(resolvedSettingsPath) : (envGeminiConfig ?? join(resolvedHome, '.gemini', 'config')));
  const cmdName = cliName(env);
  const settingsState = await readSettingsFile(resolvedSettingsPath);

  const hooks = await checkUserTargetHooks({
    harness: 'antigravity',
    targetLabel: 'Antigravity',
    root: resolvedRoot,
    env,
    explicitHome,
    home: resolvedHome,
    settingsPath: resolvedSettingsPath,
    settingsState,
    hookStatusFn,
    cmdName,
  });
  const rtk = await checkRtk({
    harness: 'antigravity',
    env,
    home: resolvedHome,
    settingsPath: resolvedSettingsPath,
    settingsState,
  });
  const scheduler = await checkScheduler({
    env,
    explicitHome,
    now: currentNow,
    scheduleStatusFn,
    listProjectsFn,
    cmdName,
  });
  const global_files = await withUnmanagedMcp(await checkAntigravityGlobalFiles({
    antigravityDir: resolvedAntigravityDir,
    home: resolvedHome,
    cmdName,
  }), { app: 'antigravity', file: join(resolvedAntigravityDir, 'mcp_config.json'), env, home: resolvedHome });
  const hook_errors = await checkSimpleHookErrors({
    root: resolvedRoot,
    env,
    schedulerCheck: scheduler,
    now: currentNow,
    logDays,
  });

  return buildDoctorReport('antigravity', CODEX_ANTIGRAVITY_CHECK_ORDER, {
    hooks,
    rtk,
    scheduler,
    global_files,
    hook_errors,
  }, currentNow);
}

export async function runCursorDoctor(options = {}) {
  const {
    root = process.cwd(),
    env = process.env,
    home: explicitHome,
    cursorDir,
    settingsPath,
    now = new Date(),
    hookStatusFn = hookStatus,
    scheduleStatusFn = scheduleStatus,
    listProjectsFn,
    logDays = DEFAULT_LOG_DAYS,
  } = options;

  const currentNow = now instanceof Date ? now : new Date(now);
  const resolvedRoot = resolve(root);
  const resolvedHome = explicitHome || env.AW_HOME || env.HOME || env.USERPROFILE || homedir();
  const resolvedSettingsPath = settingsPath
    ? resolve(settingsPath)
    : (env.MNEMA_CURSOR_USER_SETTINGS
      ? resolve(env.MNEMA_CURSOR_USER_SETTINGS)
      : (env.AW_CURSOR_USER_SETTINGS
        ? resolve(env.AW_CURSOR_USER_SETTINGS)
        : (env.CURSOR_HOOKS_PATH
          ? resolve(env.CURSOR_HOOKS_PATH)
          : (cursorDir
            ? join(resolve(cursorDir), 'hooks.json')
            : cursorUserSettingsPath(env, resolvedHome)))));
  const hasCustomSettingsPath = Boolean(
    settingsPath || env.MNEMA_CURSOR_USER_SETTINGS || env.AW_CURSOR_USER_SETTINGS || env.CURSOR_HOOKS_PATH,
  );
  const resolvedCursorDir = cursorDir
    ? resolve(cursorDir)
    : (hasCustomSettingsPath ? dirname(resolvedSettingsPath) : join(resolvedHome, '.cursor'));
  const cmdName = cliName(env);
  const settingsState = await readSettingsFile(resolvedSettingsPath);

  const hooks = await checkUserTargetHooks({
    harness: 'cursor',
    targetLabel: 'Cursor',
    root: resolvedRoot,
    env,
    explicitHome,
    home: resolvedHome,
    settingsPath: resolvedSettingsPath,
    settingsState,
    hookStatusFn,
    cmdName,
  });
  const rtk = await checkRtk({
    harness: 'cursor',
    env,
    home: resolvedHome,
    settingsPath: resolvedSettingsPath,
    settingsState,
  });
  const scheduler = await checkScheduler({
    env,
    explicitHome,
    now: currentNow,
    scheduleStatusFn,
    listProjectsFn,
    cmdName,
  });
  const global_files = await withUnmanagedMcp(await checkCursorGlobalFiles({
    cursorDir: resolvedCursorDir,
    home: resolvedHome,
    cmdName,
  }), { app: 'cursor', file: join(resolvedCursorDir, 'mcp.json'), env, home: resolvedHome });
  const hook_errors = await checkSimpleHookErrors({
    root: resolvedRoot,
    env,
    schedulerCheck: scheduler,
    now: currentNow,
    logDays,
  });

  return buildDoctorReport('cursor', CODEX_ANTIGRAVITY_CHECK_ORDER, {
    hooks,
    rtk,
    scheduler,
    global_files,
    hook_errors,
  }, currentNow);
}

export async function runCopilotDoctor(options = {}) {
  const {
    root = process.cwd(),
    env = process.env,
    home: explicitHome,
    copilotDir,
    vscodeUserDir,
    settingsPath,
    now = new Date(),
    hookStatusFn = hookStatus,
    scheduleStatusFn = scheduleStatus,
    listProjectsFn,
    logDays = DEFAULT_LOG_DAYS,
  } = options;

  const currentNow = now instanceof Date ? now : new Date(now);
  const resolvedRoot = resolve(root);
  const resolvedHome = explicitHome || env.AW_HOME || env.HOME || env.USERPROFILE || homedir();
  const resolvedSettingsPath = settingsPath
    ? resolve(settingsPath)
    : (env.MNEMA_COPILOT_USER_SETTINGS
      ? resolve(env.MNEMA_COPILOT_USER_SETTINGS)
      : (env.AW_COPILOT_USER_SETTINGS
        ? resolve(env.AW_COPILOT_USER_SETTINGS)
        : (env.COPILOT_HOOKS_PATH
          ? resolve(env.COPILOT_HOOKS_PATH)
          : (copilotDir
            ? join(resolve(copilotDir), 'hooks', 'aw-hooks.json')
            : copilotUserSettingsPath(env, resolvedHome)))));
  const hasCustomSettingsPath = Boolean(
    settingsPath || env.MNEMA_COPILOT_USER_SETTINGS || env.AW_COPILOT_USER_SETTINGS || env.COPILOT_HOOKS_PATH,
  );
  const resolvedCopilotDir = copilotDir
    ? resolve(copilotDir)
    : (hasCustomSettingsPath
      ? (basename(dirname(resolvedSettingsPath)) === 'hooks' ? dirname(dirname(resolvedSettingsPath)) : dirname(resolvedSettingsPath))
      : join(resolvedHome, '.copilot'));
  const resolvedVscodeUserDir = vscodeUserDir
    ? resolve(vscodeUserDir)
    : defaultVscodeUserDir(process.platform, env, resolvedHome, {
      ignoreXdg: Boolean(explicitHome || hasIsolatedAwHome(env)),
    });
  const cmdName = cliName(env);
  const settingsState = await readSettingsFile(resolvedSettingsPath);

  const hooks = await checkUserTargetHooks({
    harness: 'copilot',
    targetLabel: 'Copilot',
    root: resolvedRoot,
    env,
    explicitHome,
    home: resolvedHome,
    settingsPath: resolvedSettingsPath,
    settingsState,
    hookStatusFn,
    cmdName,
  });
  const rtk = await checkRtk({
    harness: 'copilot',
    env,
    home: resolvedHome,
    settingsPath: resolvedSettingsPath,
    settingsState,
  });
  const scheduler = await checkScheduler({
    env,
    explicitHome,
    now: currentNow,
    scheduleStatusFn,
    listProjectsFn,
    cmdName,
  });
  const global_files = await withUnmanagedMcp(await checkCopilotGlobalFiles({
    copilotDir: resolvedCopilotDir,
    vscodeUserDir: resolvedVscodeUserDir,
    home: resolvedHome,
    env,
    cmdName,
  }), { app: 'copilot-cli', file: join(resolvedCopilotDir, 'mcp-config.json'), env, home: resolvedHome });
  const hook_errors = await checkSimpleHookErrors({
    root: resolvedRoot,
    env,
    schedulerCheck: scheduler,
    now: currentNow,
    logDays,
  });

  return buildDoctorReport('copilot', CODEX_ANTIGRAVITY_CHECK_ORDER, {
    hooks,
    rtk,
    scheduler,
    global_files,
    hook_errors,
  }, currentNow);
}

function isMnemaMcpEntry(key, entry) {
  if (/^(?:mnema|aw[-_]?memory)$/i.test(String(key ?? ''))) return true;
  if (!entry || typeof entry !== 'object') return false;
  const cmdParts = [
    ...(typeof entry.command === 'string' ? [entry.command] : (Array.isArray(entry.command) ? entry.command : [])),
    ...(Array.isArray(entry.args) ? entry.args : []),
  ].map(String);
  return cmdParts.some((part) => /\b(?:mnema|mnema-mcp|aw-memory)\b/i.test(part));
}

// ---------------------------------------------------------------------------
// MCP entries nobody asked mnema to write

const MCP_APP_LABELS = Object.freeze({
  'claude-code': 'Claude Code', codex: 'Codex', cursor: 'Cursor', 'copilot-cli': 'Copilot CLI',
  antigravity: 'Antigravity', opencode: 'OpenCode', vscode: 'VS Code',
});

// True when a mnema/aw-memory server is configured in this file (JSON or TOML).
async function fileHasMnemaMcp(file) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || isSkippableIoError(error)) return false;
    throw error;
  }
  if (file.endsWith('.toml')) {
    return /^\s*\[mcp_servers\.["']?(?:mnema|aw[-_]?memory)["']?[\].]/m.test(text) || /^#\s*>>>\s*(?:mnema|aw-memory)\s+mcp\b/m.test(text);
  }
  let parsed;
  try {
    parsed = parseJsoncObject(text);
  } catch {
    return false; // invalid JSON is reported by the harness's own global-file check
  }
  return ['mcp', 'mcpServers', 'servers'].some((key) => {
    const container = parsed?.[key];
    return container && typeof container === 'object' && !Array.isArray(container)
      && Object.entries(container).some(([name, entry]) => isMnemaMcpEntry(name, entry));
  });
}

// Notices for one app's MCP file. Advisory only: a mnema entry that is not in
// mcp-clients.json may be on purpose (or added by older setup), so it never
// counts as a problem.
export async function inspectUnmanagedMcp({ app, file, env = process.env, home, record }) {
  const known = record ?? await readMcpClientsRecord({ env, home });
  if (known.invalid) return []; // reported once by withUnmanagedMcp
  if (!(await fileHasMnemaMcp(file))) return [];
  if (isRecordedMcpFile(known, app, file)) return [];
  const cmd = cliName(env);
  const label = MCP_APP_LABELS[app] ?? app;
  const how = app === 'claude-code'
    ? `it is managed with \`claude mcp\`; if you added it on purpose, nothing to do`
    : `if you added it on purpose, nothing to do; to have ${cmd} manage it, run \`${cmd} setup --mcp-clients ${app}\``;
  return [{
    kind: 'unmanaged_mcp',
    app,
    file,
    message: `The memory MCP server is configured in ${label} (${file}) but not recorded by ${cmd} setup; ${how}.`,
  }];
}

// Adds advisory notices (never problems, never ok=false) to a harness global_files check.
async function withUnmanagedMcp(globalFiles, { app, file, env, home }) {
  const record = await readMcpClientsRecord({ env, home });
  const notices = [...(globalFiles.notices ?? [])];
  if (record.invalid) {
    const path = mcpClientsRecordPath({ env, home });
    notices.push({ kind: 'invalid_mcp_record', file: path, message: `Cannot read ${path} (${record.invalid}); MCP entries were not checked. Fix or delete the file.` });
  } else {
    notices.push(...await inspectUnmanagedMcp({ app, file, env, home, record }));
  }
  return notices.length === 0 ? globalFiles : { ...globalFiles, notices };
}

async function checkOpenCodeHooks({ root, env, explicitHome, opencodeDir, pluginDir, hookStatusFn, cmdName }) {
  const problems = [];
  const notices = [];
  const inspected = await inspectOpenCodePlugin(pluginDir, { user: true });
  const hookEnv = {
    ...env,
    MNEMA_OPENCODE_CONFIG_DIR: opencodeDir,
    AW_OPENCODE_CONFIG_DIR: opencodeDir,
    OPENCODE_CONFIG_DIR: opencodeDir,
  };
  const status = await hookStatusFn(root, {
    env: hookEnv,
    ...(explicitHome !== undefined ? { home: explicitHome } : {}),
    userOnly: true,
  });
  const targetEntry = status?.targets?.find((item) => item.target === 'opencode') ?? null;

  if (!inspected.exists && !inspected.detail && await projectHooksSuffice({ hookStatusFn, root, env: hookEnv, explicitHome, target: 'opencode' })) {
    notices.push(projectHooksNotice('OpenCode', `${cmdName} hooks install --user --targets opencode`));
  } else if (!inspected.exists || !inspected.installed) {
    if (inspected.detail) {
      problems.push(`OpenCode plugin error (${pluginDir}): ${inspected.detail}`);
    }
    const missing = inspected.missing ?? [];
    problems.push(
      missing.length > 0
        ? `Missing user-level OpenCode hooks (${missing.join(', ')}); run \`${cmdName} hooks install --user --targets opencode\`.`
        : `User-level OpenCode plugin is not installed; run \`${cmdName} hooks install --user --targets opencode\`.`,
    );
  } else if (targetEntry && !targetEntry.user_installed) {
    problems.push(`User-level OpenCode plugin status incomplete; run \`${cmdName} hooks install --user --targets opencode\`.`);
  }

  const brokenTargets = [];
  let binExecutable = null;
  if (inspected.cliBin) {
    const cliCheck = await checkFileAccess(inspected.cliBin, { requireExecutable: !isJsScript(inspected.cliBin) });
    binExecutable = cliCheck.ok;
    if (!cliCheck.ok) {
      brokenTargets.push({ event: 'plugin', path: inspected.cliBin, reason: cliCheck.reason });
      problems.push(`Hook CLI target is ${cliCheck.reason}: ${inspected.cliBin}`);
    }
  } else if (inspected.exists) {
    problems.push(`Hook CLI target is missing (unset in ${join(pluginDir, 'index.mjs')}); reinstall user hooks.`);
  }

  const cellarNodePaths = [];
  if (inspected.nodeBin) {
    if (CELLAR_NODE_TEST_PATTERN.test(inspected.nodeBin)) {
      cellarNodePaths.push({ event: 'plugin', path: inspected.nodeBin });
      problems.push(
        `Homebrew Cellar Node path in OpenCode plugin: ${inspected.nodeBin}. Re-run the installer or \`${cmdName} hooks install --user --targets opencode\` to resolve stableNodePath.`,
      );
    }
    const nodeCheck = await checkFileAccess(inspected.nodeBin, { requireExecutable: process.platform !== 'win32' });
    if (!nodeCheck.ok) {
      brokenTargets.push({ event: 'plugin', path: inspected.nodeBin, reason: nodeCheck.reason });
      problems.push(`OpenCode plugin Node runtime is ${nodeCheck.reason}: ${inspected.nodeBin}`);
    }
  } else if (inspected.exists) {
    problems.push(`OpenCode plugin Node runtime is unset in ${join(pluginDir, 'index.mjs')}; reinstall user hooks.`);
  }

  const gitHooks = await checkGitHooks({ root, cmdName, env });
  problems.push(...gitHooks.problems);

  return {
    ok: problems.length === 0,
    installed: Boolean(inspected.installed),
    path: pluginDir,
    events: inspected.events,
    missing: inspected.missing,
    bin: inspected.cliBin ?? null,
    bin_exists: inspected.cliBin ? !brokenTargets.some((item) => item.path === inspected.cliBin) : null,
    bin_executable: binExecutable,
    broken_targets: brokenTargets,
    cellar_node_paths: cellarNodePaths,
    git_hooks: gitHooks,
    inspected,
    ...(notices.length > 0 ? { notices } : {}),
    problems,
  };
}

async function checkOpenCodeRtk({ env, pluginDir, inspected }) {
  const names = process.platform === 'win32' ? ['rtk.exe', 'rtk'] : ['rtk'];
  const rtkPath = await findExecutableOnPath(names, env);
  const rtkAvailable = Boolean(rtkPath);
  const rtkCfg = inspected?.rtkConfig;
  const rtkJsonEnabled = Boolean(rtkCfg?.exists && rtkCfg?.valid && rtkCfg?.enabled);
  const brokenTargets = [];
  const problems = [];

  if (rtkCfg?.exists && !rtkCfg?.valid) {
    problems.push(`Invalid OpenCode RTK config in ${join(pluginDir, 'rtk.json')}: ${rtkCfg.error}`);
  }
  if (rtkAvailable && !rtkJsonEnabled && resolveBrand(env).isAw) {
    problems.push(`rtk is installed at ${rtkPath}, but OpenCode RTK plugin config (${join(pluginDir, 'rtk.json')}) is not enabled; re-run the installer to configure OpenCode RTK.`);
  }
  if (!rtkAvailable && rtkJsonEnabled) {
    brokenTargets.push({ event: 'pre-tool-use', path: 'rtk', reason: 'not found on PATH' });
    problems.push(`OpenCode RTK config is enabled at ${join(pluginDir, 'rtk.json')}, but rtk is not found on PATH.`);
  }

  return {
    ok: problems.length === 0,
    rtk_available: rtkAvailable,
    rtk_path: rtkPath,
    hook_configured: rtkJsonEnabled,
    broken_targets: brokenTargets,
    problems,
  };
}

async function checkOpenCodeGlobalFiles({ opencodeDir, home, env = process.env, cmdName }) {
  const findings = [];
  const record = await readMcpClientsRecord({ env, home });

  for (const cfgName of ['opencode.json', 'opencode.jsonc']) {
    const cfgPath = join(opencodeDir, cfgName);
    if (!(await lstatOrNull(cfgPath))) continue;
    const parsed = await readJsoncConfigFile(cfgPath, cfgName, findings, 'invalid_opencode_config');
    if (!parsed) continue;
    for (const containerKey of ['mcp', 'mcpServers', 'servers']) {
      const container = parsed[containerKey];
      if (!container || typeof container !== 'object' || Array.isArray(container)) continue;
      for (const [key, entry] of Object.entries(container)) {
        // An entry recorded by `setup --mcp-clients opencode` is wanted, not stale.
        if (isMnemaMcpEntry(key, entry) && !isRecordedMcpFile(record, 'opencode', cfgPath)) {
          findings.push({
            kind: 'stale_opencode_mcp',
            file: cfgName,
            message: `Stale mnema/aw-memory MCP entry "${key}" in ${cfgName} (remove ${containerKey}.${key}; native OpenCode plugin handles memory).`,
          });
        }
      }
    }
  }

  const agentsMdPath = join(opencodeDir, 'AGENTS.md');
  if (await lstatOrNull(agentsMdPath)) {
    await inspectGlobalMarkdownFile({ fullPath: agentsMdPath, relPath: 'AGENTS.md' }, 'agents_md', opencodeDir, findings);
  } else if (cmdName === 'aw-memory') {
    findings.push({
      kind: 'missing_global_file',
      file: 'AGENTS.md',
      message: 'Missing required OpenCode instructions file: AGENTS.md',
    });
  }

  for (const sub of ['skills', 'references']) {
    const entry = await inspectSymlinkEntry({
      fullPath: join(opencodeDir, sub),
      relPath: sub,
      harnessDir: opencodeDir,
      requireAgentsOrHarness: true,
    }, findings);
    if (!entry.exists && cmdName === 'aw-memory') {
      findings.push({
        kind: 'missing_global_file',
        file: sub,
        message: `Missing required OpenCode ${sub} entry: ${sub}`,
      });
    }
  }

  const agentsDir = join(opencodeDir, 'agents');
  const agentsEntry = await inspectSymlinkEntry({
    fullPath: agentsDir,
    relPath: 'agents',
    harnessDir: opencodeDir,
    requireAgentsOrHarness: true,
  }, findings);
  if (agentsEntry.ok) {
    for (const agentFile of await collectDirectMarkdownPaths(agentsDir, opencodeDir, findings)) {
      await inspectGlobalMarkdownFile(agentFile, 'agent', opencodeDir, findings);
    }
  }
  if (cmdName === 'aw-memory') {
    for (const name of ALLOWED_AGENT_NAMES) {
      if (!(await lstatOrNull(join(agentsDir, name)))) {
        findings.push({
          kind: 'missing_global_file',
          file: `agents/${name}`,
          message: `Missing required OpenCode agent file: agents/${name}`,
        });
      }
    }
  }

  for (const sub of ['skills', 'references']) {
    await inspectSymlinkEntry({
      fullPath: join(home, '.agents', sub),
      relPath: `.agents/${sub}`,
    }, findings);
  }

  return globalFilesResult({ opencode_dir: opencodeDir }, findings);
}

export async function runOpenCodeDoctor(options = {}) {
  const {
    root = process.cwd(),
    env = process.env,
    home: explicitHome,
    opencodeDir,
    pluginDir,
    now = new Date(),
    hookStatusFn = hookStatus,
    scheduleStatusFn = scheduleStatus,
    listProjectsFn,
    logDays = DEFAULT_LOG_DAYS,
  } = options;

  const currentNow = now instanceof Date ? now : new Date(now);
  const resolvedRoot = resolve(root);
  const resolvedHome = explicitHome || env.AW_HOME || env.HOME || env.USERPROFILE || homedir();
  const awHomeDiffers = hasIsolatedAwHome(env);
  const opencodeHome = explicitHome ?? (awHomeDiffers ? env.AW_HOME : undefined);
  const resolvedOpencodeDir = opencodeDir
    ? resolve(opencodeDir)
    : (pluginDir
      ? dirname(dirname(resolve(pluginDir)))
      : opencodeUserConfigDir(env, opencodeHome));
  const resolvedPluginDir = pluginDir
    ? resolve(pluginDir)
    : join(resolvedOpencodeDir, 'plugins', resolveBrandForEnv(env, MODULE_BRAND).opencodePluginDirName);
  const cmdName = cliName(env);

  const hooksCheck = await checkOpenCodeHooks({
    root: resolvedRoot,
    env,
    explicitHome,
    opencodeDir: resolvedOpencodeDir,
    pluginDir: resolvedPluginDir,
    hookStatusFn,
    cmdName,
  });
  const { inspected, ...hooks } = hooksCheck;
  const rtk = await checkOpenCodeRtk({
    env,
    pluginDir: resolvedPluginDir,
    inspected,
  });
  const scheduler = await checkScheduler({
    env,
    explicitHome,
    now: currentNow,
    scheduleStatusFn,
    listProjectsFn,
    cmdName,
  });
  const global_files = await checkOpenCodeGlobalFiles({
    opencodeDir: resolvedOpencodeDir,
    home: resolvedHome,
    env,
    cmdName,
  });
  const hook_errors = await checkSimpleHookErrors({
    root: resolvedRoot,
    env,
    schedulerCheck: scheduler,
    now: currentNow,
    logDays,
  });

  return buildDoctorReport('opencode', CODEX_ANTIGRAVITY_CHECK_ORDER, {
    hooks,
    rtk,
    scheduler,
    global_files,
    hook_errors,
  }, currentNow);
}

const ALL_DOCTOR_SHARED_KEYS = Object.freeze([
  'root',
  'env',
  'home',
  'now',
  'hookStatusFn',
  'scheduleStatusFn',
  'listProjectsFn',
  'importClaudeAutoFn',
  'fsRoot',
  'maxTranscriptFiles',
  'maxTranscriptBytes',
  'logDays',
]);

async function runSingleHarnessDoctor(harness, options) {
  if (harness === 'codex') return runCodexDoctor(options);
  if (harness === 'cursor') return runCursorDoctor(options);
  if (harness === 'copilot') return runCopilotDoctor(options);
  if (harness === 'antigravity') return runAntigravityDoctor(options);
  if (harness === 'opencode') return runOpenCodeDoctor(options);
  return runClaudeDoctor(options);
}

export async function runHarnessDoctor(options = {}) {
  const harness = options?.harness;
  if (!harness || (harness !== 'all' && !SUPPORTED_HARNESSES.includes(harness))) {
    throw new Error(`Unsupported harness "${harness ?? ''}". Supported harnesses: ${SUPPORTED_HARNESSES.join(', ')}, all`);
  }
  if (harness === 'all') {
    const rawNow = options.now ?? new Date();
    const currentNow = rawNow instanceof Date ? rawNow : new Date(rawNow);
    const sharedOptions = {};
    for (const key of ALL_DOCTOR_SHARED_KEYS) {
      if (options[key] !== undefined) sharedOptions[key] = options[key];
    }
    sharedOptions.now = currentNow;
    const reports = [];
    for (const name of SUPPORTED_HARNESSES) {
      reports.push(await runSingleHarnessDoctor(name, sharedOptions));
    }
    const healthyCount = reports.filter((r) => r.healthy).length;
    const passed = reports.reduce((sum, r) => sum + r.summary.passed, 0);
    const failed = reports.reduce((sum, r) => sum + r.summary.failed, 0);
    const total = reports.reduce((sum, r) => sum + r.summary.total, 0);
    const issues = reports.flatMap((r) => (r.issues ?? []).map((issue) => ({ harness: r.harness, ...issue })));
    return {
      ok: true,
      harness: 'all',
      healthy: reports.every((r) => r.healthy),
      checked_at: currentNow.toISOString(),
      summary: {
        harnesses: reports.length,
        healthy: healthyCount,
        unhealthy: reports.length - healthyCount,
        passed,
        failed,
        total,
        issues: issues.length,
      },
      harnesses: Object.fromEntries(reports.map((r) => [r.harness, r])),
      issues,
    };
  }
  return runSingleHarnessDoctor(harness, options);
}

function summarizeCheck(name, check) {
  if (name === 'hooks') {
    if (check.ok) {
      const native = check.invocations ? `, native status: ${check.invocations.native_status}` : '';
      return `${check.events.length} user hook event(s) installed${native}`;
    }
    const cellarCount = check.cellar_node_paths?.length ?? 0;
    return cellarCount > 0
      ? `missing=${check.missing.length}, broken_targets=${check.broken_targets.length}, cellar_node_paths=${cellarCount}`
      : `missing=${check.missing.length}, broken_targets=${check.broken_targets.length}`;
  }
  if (name === 'rtk') {
    if (!check.rtk_available && !check.hook_configured) return 'rtk not on PATH (optional)';
    return `available=${check.rtk_available}, hook_configured=${check.hook_configured}, broken_targets=${check.broken_targets?.length ?? 0}`;
  }
  if (name === 'auto_memory') {
    return `autoMemoryEnabled=${check.autoMemoryEnabled}, autoDreamEnabled=${check.autoDreamEnabled}`;
  }
  if (name === 'auto_compact_window') {
    return check.ok
      ? `${check.configured.map((item) => `${item.source}=${item.value}`).join(', ')}`
      : `${check.configured.length} valid, ${check.invalid.length} invalid`;
  }
  if (name === 'scheduler') {
    const staleCount = (check.projects ?? []).filter((item) => !item.ok).length;
    return `installed=${check.installed}, active=${check.scheduler_active}, projects=${(check.projects ?? []).length}, failing=${staleCount}`;
  }
  if (name === 'unmigrated_notes') {
    return `pending_notes=${check.total_notes}, errors=${check.total_errors}`;
  }
  if (name === 'global_files') {
    const notices = check.notices?.length ?? 0;
    return `${check.findings.length} finding(s)${notices > 0 ? `, ${notices} notice(s)` : ''}`;
  }
  if (name === 'hook_errors') {
    return check.scanned_transcripts === undefined
      ? `hook_log=${check.hook_log_errors.length} (last ${check.log_days}d)`
      : `hook_log=${check.hook_log_errors.length}, transcripts=${check.transcript_errors.length} (last ${check.log_days}d)`;
  }
  return check.ok ? 'ok' : 'failed';
}

export function renderHarnessDoctorText(report) {
  const statusLabel = report.healthy ? 'healthy' : `${report.summary.issues} issue(s)`;
  if (report.harness === 'all') {
    const header = `Harness doctor (all): ${statusLabel} (${report.summary.healthy}/${report.summary.harnesses} harnesses healthy, ${report.summary.passed}/${report.summary.total} checks passed)`;
    const sections = Object.values(report.harnesses ?? {}).map((subReport) => renderHarnessDoctorText(subReport));
    return sections.length > 0 ? `${header}\n\n${sections.join('\n')}` : `${header}\n`;
  }
  const lines = [
    `Harness doctor (${report.harness}): ${statusLabel} (${report.summary.passed}/${report.summary.total} checks passed)`,
  ];
  for (const name of Object.keys(report.checks ?? {})) {
    const check = report.checks[name];
    if (!check) continue;
    lines.push(`[${check.ok ? 'pass' : 'fail'}] ${name}: ${summarizeCheck(name, check)}`);
  }
  const notices = Object.values(report.checks ?? {}).flatMap((check) => check?.notices ?? []);
  if (notices.length > 0) {
    lines.push('Notices (advisory):');
    for (const notice of notices) lines.push(`- ${notice.message}`);
  }
  if (report.issues.length > 0) {
    lines.push('Issues:');
    for (const issue of report.issues) {
      lines.push(`- [${issue.check}] ${issue.message}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
