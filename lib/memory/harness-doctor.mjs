// Harness-level health checks: `mnema doctor --harness <name> [--json]`.
//
// Read-only diagnostic across user-level harness configuration, scheduler
// state, unmigrated auto-memory notes, global instruction/agent/rule files,
// and recent hook failures. Never reads off-limits paths or prints note/prompt text.
import { access, constants, lstat, open, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { hookStatus, isMnemaHookCommand, userSettingsPath } from './hook-install.mjs';
import { importClaudeAuto, isOffLimitsPath, isOffLimitsSlug } from './importers/claude-auto.mjs';
import { cliName, resolveStoreLayout } from './layout.mjs';
import { loadPolicy } from './policy.mjs';
import { isNonEmptyStore, listRegisteredProjects } from './projects.mjs';
import { scheduleStatus } from './schedule.mjs';
import { normalizeUpkeepConfig } from './upkeep-config.mjs';
import { readUpkeepRecord, upkeepIsDue } from './upkeep.mjs';

export const SUPPORTED_HARNESSES = Object.freeze(['claude']);

const DEFAULT_MAX_TRANSCRIPT_FILES = 20;
const DEFAULT_MAX_TRANSCRIPT_BYTES = 256 * 1024;
const DEFAULT_LOG_DAYS = 7;
const MAX_ERROR_CHARS = 200;

const ALLOWED_AGENT_NAMES = new Set(['advisor.md', 'implementer.md', 'runner.md', 'scout.md']);
const AW_RULE_NAME_PATTERN = /^aw-.*\.md$/;
const JS_SCRIPT_PATTERN = /\.(?:mjs|js|cjs)$/i;

const BENIGN_HOME_TOOL_DIRS = new Set([
  '.agents',
  '.claude',
  '.codex',
  '.mnema',
  '.aw-memory',
  '.gemini',
  '.cursor',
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

// Synchronizes MNEMA_STORE_DIR on process.env only when an injected env overrides
// it, because helpers like loadPolicy/upkeepIsDue/importClaudeAuto read process.env.
async function withStoreEnv(env, fn) {
  const target = env?.MNEMA_STORE_DIR;
  if (!env || env === process.env || target === process.env.MNEMA_STORE_DIR) {
    return fn();
  }
  const hadKey = Object.prototype.hasOwnProperty.call(process.env, 'MNEMA_STORE_DIR');
  const previous = process.env.MNEMA_STORE_DIR;
  if (target === undefined) delete process.env.MNEMA_STORE_DIR;
  else process.env.MNEMA_STORE_DIR = target;
  try {
    return await fn();
  } finally {
    if (hadKey) process.env.MNEMA_STORE_DIR = previous;
    else delete process.env.MNEMA_STORE_DIR;
  }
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
  for (const match of command.matchAll(/\bnode\s+(?:"([^"$]+)"|'([^']+)'|([^\s;|&"']+))/g)) {
    const value = match[1] ?? match[2] ?? match[3];
    addTarget(value, false);
  }
  const leading = command.match(/^\s*(?:"([^"$]+)"|'([^']+)'|((?:\/|~\/|\$HOME\/|\$\{HOME\}\/)[A-Za-z0-9._\\/@:-]+))(?:\s|$)/);
  if (leading) {
    addTarget(leading[1] ?? leading[2] ?? leading[3], true);
  }

  return [...targets.values()];
}

function collectConfiguredHookEntries(settings) {
  const entries = [];
  const hooks = settings?.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return entries;
  for (const [eventName, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (!Array.isArray(group?.hooks)) continue;
      for (const hook of group.hooks) {
        if (typeof hook?.command === 'string' && hook.command.trim() !== '') {
          entries.push({ event: eventName, command: hook.command });
        }
      }
    }
  }
  return entries;
}

async function checkHooks({ root, env, explicitHome, home, settingsPath, settingsState, hookStatusFn, cmdName }) {
  const problems = [];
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
    if (!claudeEntry.user_installed) {
      const missing = (claudeEntry.user_missing ?? []).join(', ');
      problems.push(
        missing
          ? `Missing user-level Claude hooks (${missing}); run \`${cmdName} hooks install --user --hooks claude\`.`
          : `User-level Claude hooks are not installed; run \`${cmdName} hooks install --user --hooks claude\`.`,
      );
    }
    if (!claudeEntry.user_bin || claudeEntry.user_bin_exists === false) {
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
    ...(claudeEntry?.user_detail ? { detail: claudeEntry.user_detail } : {}),
    problems,
  };
}

function checkAutoMemory(settingsState, settingsPath) {
  const problems = [];
  if (!settingsState.exists) {
    problems.push(`Claude settings file not found at ${settingsPath}; autoMemoryEnabled and autoDreamEnabled must be false.`);
  } else if (settingsState.error) {
    problems.push(`Cannot read autoMemoryEnabled/autoDreamEnabled from ${settingsPath}: ${settingsState.error}`);
  } else {
    const { autoMemoryEnabled, autoDreamEnabled } = settingsState.settings;
    if (autoMemoryEnabled !== false) {
      problems.push(`autoMemoryEnabled is ${autoMemoryEnabled === undefined ? 'unset' : JSON.stringify(autoMemoryEnabled)} (expected false).`);
    }
    if (autoDreamEnabled !== false) {
      problems.push(`autoDreamEnabled is ${autoDreamEnabled === undefined ? 'unset' : JSON.stringify(autoDreamEnabled)} (expected false).`);
    }
  }

  return {
    ok: problems.length === 0,
    autoMemoryEnabled: settingsState.settings?.autoMemoryEnabled ?? null,
    autoDreamEnabled: settingsState.settings?.autoDreamEnabled ?? null,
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

function checkAutoCompactWindow(settingsState, env) {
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
    problems.push(
      settingsState.error
        ? `No valid autoCompactWindow configured (settings error: ${settingsState.error}).`
        : 'No positive autoCompactWindow configured in settings.modelSettings, settings.autoCompactWindow, or CLAUDE_CODE_AUTO_COMPACT_WINDOW.',
    );
  }

  return {
    ok: configured.length > 0 && invalid.length === 0,
    configured,
    invalid,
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
  const contextArg = { env, ...(explicitHome !== undefined ? { home: explicitHome } : {}) };
  const sched = await scheduleStatusFn(null, { context: contextArg });
  const installed = Boolean(sched?.installed);
  const activeSchedulers = (sched?.schedulers ?? []).filter((item) => item.installed && item.loaded !== false);
  const schedulerActive = installed && activeSchedulers.length > 0 && sched?.bin_exists !== false;

  if (!installed) {
    problems.push(`Global upkeep scheduler is not installed; run \`${cmdName} schedule install\`.`);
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

async function collectDirectMarkdownPaths(dirPath, rootBase, findings) {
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
    .filter((entry) => !entry.isDirectory() && entry.name.endsWith('.md'))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => ({ fullPath: join(dirPath, entry.name), relPath: toPosix(relative(rootBase, join(dirPath, entry.name))) }));
}

function isAgentsSymlink(resolvedPosix, subdirPattern) {
  return subdirPattern.test(resolvedPosix);
}

async function inspectGlobalMarkdownFile(file, kind, claudeDir, findings) {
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
    const inClaudeDir = targetPosix.startsWith(`${toPosix(claudeDir)}/`);

    if (!isAgentsTarget && !inClaudeDir) {
      findings.push({
        kind: 'symlink_outside_agents',
        file: file.relPath,
        target: targetPosix,
        message: `${file.relPath} is a symlink pointing outside ~/.agents/ (${targetPosix}).`,
      });
    }

    if (kind === 'agent') {
      const name = basename(file.relPath);
      const validAgentsLink = isAgentsSymlink(targetPosix, /\/\.agents\/(?:claude-agents|agents)\//)
        || isAgentsSymlink(unresolvedPosix, /\/\.agents\/(?:claude-agents|agents)\//);
      if (!ALLOWED_AGENT_NAMES.has(name) && !validAgentsLink) {
        findings.push({
          kind: 'non_aw_agent',
          file: file.relPath,
          message: `Non-AW global agent file: ${file.relPath}`,
        });
      }
    } else if (kind === 'rule') {
      const name = basename(file.relPath);
      const validRulesLink = isAgentsSymlink(targetPosix, /\/\.agents\/rules\//)
        || isAgentsSymlink(unresolvedPosix, /\/\.agents\/rules\//);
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

  return {
    ok: findings.length === 0,
    claude_dir: claudeDir,
    findings,
    problems: findings.map((item) => item.message),
  };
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
    problems.push(`${transcriptScan.errors.length} memory/configured hook_non_blocking_error(s) in recent transcripts.`);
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
  const auto_memory = checkAutoMemory(settingsState, resolvedSettingsPath);
  const auto_compact_window = checkAutoCompactWindow(settingsState, env);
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
  const global_files = await checkGlobalFiles({ claudeDir: resolvedClaudeDir });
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

export async function runHarnessDoctor(options = {}) {
  const harness = options?.harness;
  if (!harness || !SUPPORTED_HARNESSES.includes(harness)) {
    throw new Error(`Unsupported harness "${harness ?? ''}". Supported harnesses: ${SUPPORTED_HARNESSES.join(', ')}`);
  }
  return runClaudeDoctor(options);
}

function summarizeCheck(name, check) {
  if (name === 'hooks') {
    return check.ok
      ? `${check.events.length} user hook event(s) installed`
      : `missing=${check.missing.length}, broken_targets=${check.broken_targets.length}`;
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
    return `${check.findings.length} finding(s)`;
  }
  if (name === 'hook_errors') {
    return `hook_log=${check.hook_log_errors.length}, transcripts=${check.transcript_errors.length} (last ${check.log_days}d)`;
  }
  return check.ok ? 'ok' : 'failed';
}

export function renderHarnessDoctorText(report) {
  const statusLabel = report.healthy ? 'healthy' : `${report.summary.issues} issue(s)`;
  const lines = [
    `Harness doctor (${report.harness}): ${statusLabel} (${report.summary.passed}/${report.summary.total} checks passed)`,
  ];
  for (const name of CHECK_ORDER) {
    const check = report.checks[name];
    lines.push(`[${check.ok ? 'pass' : 'fail'}] ${name}: ${summarizeCheck(name, check)}`);
  }
  if (report.issues.length > 0) {
    lines.push('Issues:');
    for (const issue of report.issues) {
      lines.push(`- [${issue.check}] ${issue.message}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
