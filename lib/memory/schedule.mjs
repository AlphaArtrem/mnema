// Local scheduling for `mnema upkeep`: `mnema schedule
// install|uninstall|status [--ci github]`, also called by the scaffold.
//
// One global nightly schedule per machine runs `mnema upkeep --all
// --background` across every project registered in `~/.mnema/projects.json`.
// No external service is involved. The job is a small script
// (`<home>/.mnema/schedule/upkeep.sh` on Unix, `upkeep.cmd` on Windows) run
// nightly at 03:15 local time (or `upkeep.time` when configured) by the
// user's own scheduler:
//
// - macOS: one per-user launchd agent,
//   `<home>/Library/LaunchAgents/com.mnema.upkeep.plist`, loaded with
//   `launchctl bootstrap gui/<uid>`. launchd runs a calendar job missed during
//   sleep when the machine wakes.
// - Linux: one systemd user timer (`<config>/systemd/user/mnema-upkeep.
//   {service,timer}`, `Persistent=true`) when `systemctl --user` works, else
//   one line in the user crontab ending with the marker `# mnema-upkeep`.
// - Windows: one Task Scheduler entry (`Mnema Upkeep`) via `schtasks`.
//
// Installing or uninstalling also migrates any legacy per-project schedules
// (`com.mnema.upkeep.<12hex>`, `mnema-upkeep-<12hex>`, `# mnema-upkeep:<12hex>`,
// and `~/.mnema/schedule/<12hex>.sh`): valid project roots are registered into
// `projects.json` before the legacy entries are unloaded and removed.
//
// The script calls node on `${MNEMA_BIN:-<absolute path of this
// workspace's scripts/mnema.mjs>}` and exits 0 when that file is gone. Each
// run appends a start line, its output, and its exit status to
// `<home>/.mnema/schedule/upkeep.log` (rotated past 256 KB).
//
// Everything that touches the user's environment goes through `context`, so
// tests point it at a temporary HOME and fake binaries and never reach the
// real user scheduler.
//
// `--ci github` writes `.github/workflows/mnema-upkeep.yml` into a project
// only when that file is absent (see renderGithubWorkflow).
import { execFile as execFileCallback } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { machineContext } from './ai-config.mjs';
import { binShellWord, DEFAULT_MEMORY_BIN, ensureProjectSetup } from './hook-install.mjs';
import { cliName, resolveBrand, resolveBrandForEnv, resolveUserHome, withStoreEnv } from './layout.mjs';
import { loadPolicy } from './policy.mjs';
import { isNonEmptyStore, listRegisteredProjects, pruneProjectsRegistry, registerProject } from './projects.mjs';
import { ensureSsotMigration } from './ssot-migration.mjs';
import { runBackgroundUpkeep } from './upkeep.mjs';
import { normalizeUpkeepConfig, parseUpkeepTime } from './upkeep-config.mjs';

const MODULE_BRAND = resolveBrand(process.env);
const BRAND = MODULE_BRAND;

export const SCHEDULERS = Object.freeze(['launchd', 'systemd', 'cron', 'schtasks']);
export const SCHEDULE_MODES = Object.freeze(['local', 'none']);
export const CI_PROVIDERS = Object.freeze(['github']);
export const GITHUB_WORKFLOW_PATH = BRAND.githubWorkflowPath;
export const GLOBAL_LABEL = BRAND.globalLabel;
export const GLOBAL_UNIT = BRAND.globalUnit;
export const GLOBAL_CRON_MARKER = BRAND.globalCronMarker;
export const GLOBAL_WINDOWS_TASK = BRAND.globalWindowsTask;
export const GLOBAL_TIME = Object.freeze({ hour: 3, minute: 15 });

const LEGACY_SCRIPT_PATTERN = /^([0-9a-f]{12})\.sh$/i;
const LEGACY_LOG_PATTERN = /^([0-9a-f]{12})\.log$/i;
const LEGACY_PLIST_PATTERN = /^com\.(?:mnema|aw-memory)\.upkeep\.([0-9a-f]{12})\.plist$/i;
const LEGACY_UNIT_PATTERN = /^((?:mnema|aw-memory)-upkeep-[0-9a-f]{12})\.(service|timer)$/i;
const LEGACY_CRON_PATTERN = /# (?:mnema|aw-memory)-upkeep:([0-9a-f]{12})\s*$/i;

const COMMAND_TIMEOUT_MS = 10000;
const GLOBAL_LOG_FILENAME = 'upkeep.log';
// Directories where node usually lives, ahead of the scheduler's own PATH.
const NODE_DIRS = Object.freeze(['/opt/homebrew/bin', '/usr/local/bin']);
const BASE_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

function diagnostic(code, path, message) {
  return { code, path, message };
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '';
}

// ---------------------------------------------------------------------------
// Context and identity

// The user environment the schedule is installed into. Every field can be
// replaced (tests); defaults are this process's user.
export function scheduleContext(overrides = {}) {
  const env = overrides.env ?? process.env;
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const home = resolveUserHome(env, overrides.home);
  return {
    env,
    home,
    uid: overrides.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 0),
    platform: overrides.platform ?? process.platform,
    node: overrides.node ?? process.execPath,
    bin: overrides.bin ?? (brand.defaultMemoryBin ?? DEFAULT_MEMORY_BIN),
    bins: { launchctl: 'launchctl', crontab: 'crontab', systemctl: 'systemctl', schtasks: 'schtasks', ...overrides.bins },
  };
}

function registryContext(context) {
  return machineContext({ env: context.env, home: context.home, platform: context.platform });
}

export function scheduleId(root) {
  return createHash('sha256').update(resolve(root)).digest('hex').slice(0, 12);
}

// Per-project time helper (used by CI workflow): upkeep.time, else a fixed
// time between 02:00 and 04:59 derived from the project id.
export function scheduleTime(root, config = {}) {
  const parsed = config?.time ? parseUpkeepTime(config.time) : null;
  if (parsed) return { ...parsed, source: 'upkeep.time' };
  const id = scheduleId(root);
  return { hour: 2 + (Number.parseInt(id.slice(0, 4), 16) % 3), minute: Number.parseInt(id.slice(4, 8), 16) % 60, source: 'derived from the project path' };
}

function globalScheduleTime(config = null) {
  const parsed = config?.time ? parseUpkeepTime(config.time) : null;
  if (parsed) return { ...parsed, source: 'upkeep.time' };
  return { hour: GLOBAL_TIME.hour, minute: GLOBAL_TIME.minute, source: 'global schedule (03:15)' };
}

function clock({ hour, minute }) {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function xdgConfigHome(context) {
  const raw = context.env?.XDG_CONFIG_HOME;
  if (nonEmpty(raw) && (raw.startsWith('/') || /^[A-Za-z]:[\\/]/.test(raw))) return raw;
  return join(context.home, '.config');
}

function globalPaths(context) {
  const brand = resolveBrandForEnv(context.env, MODULE_BRAND);
  const scheduleDir = join(context.home, brand.userConfigDir, 'schedule');
  const isWin = context.platform === 'win32';
  const systemdDir = join(xdgConfigHome(context), 'systemd', 'user');
  return {
    scheduleDir,
    label: brand.globalLabel,
    script: join(scheduleDir, isWin ? 'upkeep.cmd' : 'upkeep.sh'),
    log: join(scheduleDir, GLOBAL_LOG_FILENAME),
    launchdLog: join(scheduleDir, 'launchd.log'),
    launchAgentsDir: join(context.home, 'Library', 'LaunchAgents'),
    plist: join(context.home, 'Library', 'LaunchAgents', `${brand.globalLabel}.plist`),
    systemdDir,
    service: join(systemdDir, `${brand.globalUnit}.service`),
    timer: join(systemdDir, `${brand.globalUnit}.timer`),
    unit: `${brand.globalUnit}.timer`,
    marker: brand.globalCronMarker,
    windowsTask: brand.globalWindowsTask,
  };
}

// ---------------------------------------------------------------------------
// node for the job

// A stable path for `execPath`: a versioned Homebrew Cellar node maps to the
// Homebrew symlink that survives upgrades, when it exists. Anything else is
// returned as is. `exists` is injectable for tests.
export function stableNodePath(execPath, { exists = existsSync } = {}) {
  const cellar = String(execPath).match(/^(.*)\/Cellar\/(node(?:@[\w.]+)?)\/[^/]+\/bin\/node$/);
  if (!cellar) return execPath;
  const [, prefix, formula] = cellar;
  const candidates = formula === 'node'
    ? [`${prefix}/bin/node`, `${prefix}/opt/node/bin/node`]
    : [`${prefix}/opt/${formula}/bin/node`];
  return candidates.find((candidate) => exists(candidate)) ?? execPath;
}

// PATH for the job: the usual node locations, the directory of the node that
// installed the job, then the scheduler's minimal PATH.
export function jobPath(context) {
  const dirs = [...NODE_DIRS, dirname(stableNodePath(context.node)), dirname(context.node)];
  return [...new Set([...dirs, ...BASE_PATH.split(':')])].filter((dir) => dir.startsWith('/') && !/[:\s'"$`\\]/.test(dir)).join(':');
}

// ---------------------------------------------------------------------------
// Rendering (pure)

function singleQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function xmlEscape(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function cmdValue(value) {
  return String(value).replace(/"/g, '').replace(/%/g, '%%');
}

// Project paths go into diagnostics and registry, so control characters are refused.
function checkRoot(root) {
  return /[\u0000-\u001f\u007f]/.test(root)
    ? [diagnostic('schedule.root', 'root', 'the project path contains a control character; install the schedule by hand')]
    : [];
}

function homeEnvOverridesToBake(context) {
  const env = context.env ?? {};
  const osHomeRaw = nonEmpty(env.HOME)
    ? env.HOME
    : (nonEmpty(env.USERPROFILE) ? env.USERPROFILE : homedir());
  const resolvedOsHome = resolve(osHomeRaw);
  const resolvedCtxHome = resolve(context.home);
  const entries = [];
  for (const key of ['AW_HOME', 'MNEMA_HOME']) {
    const raw = env[key];
    if (!nonEmpty(raw)) continue;
    const resolvedVal = resolve(raw);
    if (resolvedVal === resolvedCtxHome && resolvedVal === resolvedOsHome) continue;
    if (resolvedVal === resolvedOsHome) continue;
    entries.push([key, raw]);
  }
  return entries;
}

function renderWindowsUpkeepScript(context) {
  const brand = resolveBrandForEnv(context.env, MODULE_BRAND);
  const scheduleDir = join(context.home, brand.userConfigDir, 'schedule');
  const nodePath = stableNodePath(context.node);
  const lines = [
    '@echo off',
    'setlocal',
    `set "f=%${brand.binEnvVar}%"`,
    `if "%f%"=="" set "f=${cmdValue(context.bin)}"`,
  ];
  for (const [key, value] of homeEnvOverridesToBake(context)) {
    lines.push(`set "${key}=${cmdValue(value)}"`);
  }
  lines.push(
    `set "log_dir=${cmdValue(scheduleDir)}"`,
    'if not exist "%log_dir%" mkdir "%log_dir%"',
    `set "log=%log_dir%\\${GLOBAL_LOG_FILENAME}"`,
    'for %%A in ("%log%") do if %%~zA GTR 262144 move /y "%log%" "%log%.1" >nul 2>&1',
    'if not exist "%f%" (',
    '  echo upkeep skipped: CLI not found >> "%log%"',
    '  exit /b 0',
    ')',
    `set "n=${cmdValue(nodePath)}"`,
    'if not exist "%n%" (',
    '  for /f "delims=" %%P in (\'where node 2^>nul\') do if not defined found_node (',
    '    set "n=%%P"',
    '    set "found_node=1"',
    '  )',
    ')',
    'if not exist "%n%" (',
    '  echo upkeep skipped: node not found >> "%log%"',
    '  exit /b 0',
    ')',
    'echo upkeep start (%n%) >> "%log%"',
    '"%n%" "%f%" upkeep --all --background >> "%log%" 2>&1',
    'echo upkeep exit %ERRORLEVEL% >> "%log%"',
    'exit /b 0',
    '',
  );
  return lines.join('\r\n');
}

export function renderUpkeepScript(contextOrRoot, maybeContext) {
  const rawContext = maybeContext ?? (contextOrRoot && typeof contextOrRoot === 'object' ? contextOrRoot : {});
  const context = rawContext.node && rawContext.bin ? rawContext : scheduleContext(rawContext);
  if (context.platform === 'win32') return renderWindowsUpkeepScript(context);
  const brand = resolveBrandForEnv(context.env, MODULE_BRAND);
  const scheduleDir = join(context.home, brand.userConfigDir, 'schedule');
  const lines = [
    '#!/bin/sh',
    `# ${brand.cli} global nightly upkeep`,
    `# Installed by \`${brand.cli} schedule install\`; remove with \`${brand.cli} schedule uninstall\`.`,
    '# When the CLI is gone it only logs that. Each run is logged to',
    `# ~/${brand.userConfigDir}/schedule/${GLOBAL_LOG_FILENAME} (rotated past 256 KB).`,
    `f=${binShellWord(context.bin, context.env)}`,
    '# Schedulers start jobs with a minimal PATH; add the usual node locations.',
    `PATH=${singleQuote(jobPath(context))}:"$PATH"`,
    'export PATH',
  ];
  for (const [key, value] of homeEnvOverridesToBake(context)) {
    lines.push(`${key}=${singleQuote(value)}`, `export ${key}`);
  }
  lines.push(
    `log_dir=${singleQuote(scheduleDir)}`,
    'mkdir -p "$log_dir"',
    `log="$log_dir/${GLOBAL_LOG_FILENAME}"`,
    'if [ -f "$log" ] && [ "$(wc -c < "$log")" -gt 262144 ]; then mv -f "$log" "$log.1"; fi',
    'if [ ! -f "$f" ]; then',
    '  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) upkeep skipped: CLI not found at $f" >> "$log"',
    '  exit 0',
    'fi',
    `n=${singleQuote(stableNodePath(context.node))}`,
    '[ -x "$n" ] || n=$(command -v node 2>/dev/null)',
    'if [ -z "$n" ]; then',
    '  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) upkeep skipped: node not found on PATH $PATH" >> "$log"',
    '  exit 0',
    'fi',
    'echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) upkeep start ($n)" >> "$log"',
    '"$n" "$f" upkeep --all --background >> "$log" 2>&1',
    'status=$?',
    'echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) upkeep exit $status" >> "$log"',
    'exit 0',
    '',
  );
  return lines.join('\n');
}

// `path` sets the agent's PATH; `log` receives launchd-level output (the
// script logs its own runs to ~/.mnema/schedule/upkeep.log).
export function renderLaunchdPlist(label, script, time, { path = BASE_PATH, log = '/dev/null' } = {}) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xmlEscape(label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    '    <string>/bin/sh</string>',
    `    <string>${xmlEscape(script)}</string>`,
    '  </array>',
    '  <key>StartCalendarInterval</key>',
    '  <dict>',
    '    <key>Hour</key>',
    `    <integer>${time.hour}</integer>`,
    '    <key>Minute</key>',
    `    <integer>${time.minute}</integer>`,
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <false/>',
    '  <key>ProcessType</key>',
    '  <string>Background</string>',
    '  <key>LowPriorityIO</key>',
    '  <true/>',
    '  <key>Nice</key>',
    '  <integer>10</integer>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>PATH</key>',
    `    <string>${xmlEscape(path)}</string>`,
    '  </dict>',
    '  <key>StandardOutPath</key>',
    `  <string>${xmlEscape(log)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xmlEscape(log)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

// systemd quoting: `%` and `$` are specifiers and variables, so they double;
// inside double quotes `\` and `"` are escaped.
function systemdQuote(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;
}

export function renderSystemdUnits(scriptOrRoot, timeOrScript, maybeTime) {
  let root = null;
  let script;
  let time;
  if (maybeTime !== undefined) {
    root = scriptOrRoot;
    script = timeOrScript;
    time = maybeTime;
  } else {
    script = scriptOrRoot;
    time = timeOrScript;
  }
  const description = root ? `mnema nightly upkeep for ${String(root).replace(/%/g, '%%')}` : 'mnema global nightly upkeep';
  return {
    service: [
      '[Unit]',
      `Description=${description}`,
      '',
      '[Service]',
      'Type=oneshot',
      'Nice=10',
      `ExecStart=/bin/sh ${systemdQuote(script)}`,
      '',
    ].join('\n'),
    timer: [
      '[Unit]',
      `Description=${description} (timer)`,
      '',
      '[Timer]',
      `OnCalendar=*-*-* ${clock(time)}:00`,
      'Persistent=true',
      '',
      '[Install]',
      'WantedBy=timers.target',
      '',
    ].join('\n'),
  };
}

export function renderCronLine(script, time, marker = GLOBAL_CRON_MARKER) {
  // `%` ends a crontab command, so it is escaped.
  return `${time.minute} ${time.hour} * * * /bin/sh ${singleQuote(script).replace(/%/g, '\\%')} ${marker}`;
}

// ---------------------------------------------------------------------------
// Commands

async function run(context, name, args, { input } = {}) {
  const file = context.bins[name];
  return new Promise((resolvePromise) => {
    const child = execFileCallback(file, args, { env: context.env, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) return resolvePromise({ ok: true, code: 0, stdout, stderr });
      const code = typeof error.code === 'number' ? error.code : null;
      resolvePromise({ ok: false, code, missing: error.code === 'ENOENT', stdout: stdout ?? '', stderr: stderr ?? '', message: error.message });
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

function commandError(name, result) {
  if (result.missing) return `${name} was not found`;
  const detail = String(result.stderr || result.message || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  return `${name} failed (exit ${result.code ?? 'unknown'}${detail ? `: ${detail}` : ''})`;
}

async function readText(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

// Writes `contents` when it differs. Returns created, updated, or unchanged.
async function writeIfChanged(path, contents, { dryRun, mode } = {}) {
  const current = await readText(path);
  if (current === contents) return 'unchanged';
  if (!dryRun) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents, 'utf8');
    if (mode !== undefined) await chmod(path, mode);
  }
  return current === null ? 'created' : 'updated';
}

async function removeIfPresent(path, { dryRun }) {
  if (!await exists(path)) return false;
  if (!dryRun) await rm(path, { force: true });
  return true;
}

// ---------------------------------------------------------------------------
// Scheduler selection

async function systemdAvailable(context) {
  const result = await run(context, 'systemctl', ['--user', 'show-environment']);
  return result.ok;
}

// The scheduler for this platform: launchd on macOS; on Linux a systemd user
// timer when the user manager answers, else cron; on Windows Task Scheduler
// (`schtasks`). Returns { scheduler } or { scheduler: null, reason }.
export async function selectScheduler(context, requested = 'auto') {
  if (requested !== 'auto') {
    if (!SCHEDULERS.includes(requested)) return { scheduler: null, reason: `unknown scheduler ${requested}; use one of: ${SCHEDULERS.join(', ')}` };
    return { scheduler: requested };
  }
  if (context.platform === 'darwin') return { scheduler: 'launchd' };
  if (context.platform === 'linux') return { scheduler: await systemdAvailable(context) ? 'systemd' : 'cron' };
  if (context.platform === 'win32') return { scheduler: 'schtasks' };
  return { scheduler: null, reason: `no local scheduler is supported on ${context.platform}; run ${cliName()} upkeep from your own scheduler` };
}

// ---------------------------------------------------------------------------
// launchd

function launchdPlistFor(p, time, context) {
  return renderLaunchdPlist(p.label, p.script, time, { path: jobPath(context), log: p.launchdLog });
}

async function launchdLoaded(context, label) {
  return (await run(context, 'launchctl', ['print', `gui/${context.uid}/${label}`])).ok;
}

// The label is global to a GUI login, including when the installer runs
// under a different AW_HOME or MNEMA_HOME. Verify the registered plist path.
async function globalLaunchdState(context, p) {
  const result = await run(context, 'launchctl', ['print', `gui/${context.uid}/${p.label}`]);
  if (!result.ok) return { loaded: false, owned: false };
  const source = /^[\t ]*path = (.+)$/m.exec(result.stdout)?.[1]?.trim();
  const expected = resolve(p.plist);
  if (!source || source === expected) return { loaded: true, owned: source === expected };
  try {
    return { loaded: true, owned: source === await realpath(expected) };
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
    return { loaded: true, owned: false };
  }
}

async function installLaunchd(context, p, time, { dryRun, launchdState }) {
  const changes = [];
  const plist = await writeIfChanged(p.plist, launchdPlistFor(p, time, context), { dryRun });
  changes.push({ path: p.plist, result: plist, reason: `launchd agent ${p.label}, nightly at ${clock(time)} local time` });
  const { loaded } = launchdState;
  if (plist === 'unchanged' && loaded) return { changes, load: 'already loaded' };
  if (dryRun) return { changes, load: loaded ? 'would be reloaded' : 'would be loaded' };
  // A changed agent is unloaded first; bootstrap refuses an already loaded one.
  if (loaded) await run(context, 'launchctl', ['bootout', `gui/${context.uid}/${p.label}`]);
  const boot = await run(context, 'launchctl', ['bootstrap', `gui/${context.uid}`, p.plist]);
  if (!boot.ok) return { changes, load: 'not loaded', error: `${commandError('launchctl bootstrap', boot)}; it loads at next login` };
  return { changes, load: loaded ? 'reloaded' : 'loaded' };
}

async function uninstallLaunchd(context, p, { dryRun }) {
  const changes = [];
  const { owned } = await globalLaunchdState(context, p);
  if (owned && !dryRun) await run(context, 'launchctl', ['bootout', `gui/${context.uid}/${p.label}`]);
  if (await removeIfPresent(p.plist, { dryRun })) changes.push({ path: p.plist, result: 'removed', reason: `launchd agent ${p.label}${owned ? ' unloaded' : ''}` });
  return changes;
}

// ---------------------------------------------------------------------------
// systemd

async function installSystemd(context, p, time, { dryRun }) {
  const units = renderSystemdUnits(p.script, time);
  const changes = [
    { path: p.service, result: await writeIfChanged(p.service, units.service, { dryRun }), reason: 'systemd user service (oneshot)' },
    { path: p.timer, result: await writeIfChanged(p.timer, units.timer, { dryRun }), reason: `systemd user timer, nightly at ${clock(time)} local time, catches up after downtime` },
  ];
  const enabled = (await run(context, 'systemctl', ['--user', 'is-enabled', p.unit])).ok;
  const changed = changes.some((change) => change.result !== 'unchanged');
  if (!changed && enabled) return { changes, load: 'already enabled' };
  if (dryRun) return { changes, load: 'would be enabled' };
  const reload = await run(context, 'systemctl', ['--user', 'daemon-reload']);
  if (!reload.ok) return { changes, load: 'not enabled', error: commandError('systemctl --user daemon-reload', reload) };
  const enable = await run(context, 'systemctl', ['--user', 'enable', '--now', p.unit]);
  if (!enable.ok) return { changes, load: 'not enabled', error: commandError('systemctl --user enable', enable) };
  return { changes, load: 'enabled' };
}

async function uninstallSystemd(context, p, { dryRun }) {
  const present = await exists(p.timer) || await exists(p.service);
  if (!present) return [];
  if (!dryRun) await run(context, 'systemctl', ['--user', 'disable', '--now', p.unit]);
  const changes = [];
  for (const path of [p.timer, p.service]) {
    if (await removeIfPresent(path, { dryRun })) changes.push({ path, result: 'removed', reason: 'systemd user unit' });
  }
  if (!dryRun) await run(context, 'systemctl', ['--user', 'daemon-reload']);
  return changes;
}

// ---------------------------------------------------------------------------
// cron

// The user crontab as lines, or { error }. "no crontab" is an empty table.
async function readCrontab(context) {
  const result = await run(context, 'crontab', ['-l']);
  if (result.ok) return { lines: result.stdout.split('\n').filter((line, index, all) => !(index === all.length - 1 && line === '')) };
  if (!result.missing && /no crontab/i.test(result.stderr)) return { lines: [] };
  return { error: commandError('crontab -l', result) };
}

async function writeCrontab(context, lines) {
  const result = await run(context, 'crontab', ['-'], { input: lines.length > 0 ? `${lines.join('\n')}\n` : '' });
  return result.ok ? null : commandError('crontab -', result);
}

function isOurCronLine(line, marker) {
  return line.trimEnd().endsWith(marker);
}

async function installCron(context, p, time, { dryRun }) {
  const table = await readCrontab(context);
  if (table.error) return { changes: [], load: 'not installed', error: table.error };
  const wanted = renderCronLine(p.script, time, p.marker);
  const ours = table.lines.filter((line) => isOurCronLine(line, p.marker));
  if (ours.length === 1 && ours[0] === wanted) return { changes: [{ path: 'crontab', result: 'unchanged', reason: `entry ${p.marker}` }], load: 'installed' };
  // Our line is replaced where it was; other lines keep their order.
  let placed = false;
  const next = [];
  for (const line of table.lines) {
    if (!isOurCronLine(line, p.marker)) next.push(line);
    else if (!placed) {
      next.push(wanted);
      placed = true;
    }
  }
  if (!placed) next.push(wanted);
  const result = ours.length === 0 ? 'created' : 'updated';
  const change = { path: 'crontab', result, reason: `entry ${p.marker}, nightly at ${clock(time)} local time; other entries kept` };
  if (dryRun) return { changes: [change], load: 'would be installed' };
  const error = await writeCrontab(context, next);
  return error ? { changes: [], load: 'not installed', error } : { changes: [change], load: 'installed' };
}

async function uninstallCron(context, p, { dryRun }) {
  const table = await readCrontab(context);
  if (table.error) return { changes: [], error: table.error };
  const next = table.lines.filter((line) => !isOurCronLine(line, p.marker));
  if (next.length === table.lines.length) return { changes: [] };
  if (!dryRun) {
    const error = await writeCrontab(context, next);
    if (error) return { changes: [], error };
  }
  return { changes: [{ path: 'crontab', result: 'removed', reason: `entry ${p.marker}; other entries kept` }] };
}

// ---------------------------------------------------------------------------
// Windows Task Scheduler (schtasks)

function schtasksMatches(stdout, script, time) {
  const text = String(stdout ?? '');
  const hasRun = /Task To Run:/i.test(text);
  const hasTime = /Start Time:/i.test(text);
  if (!hasRun && !hasTime) return true;
  if (hasRun && !text.includes(script)) return false;
  if (hasTime) {
    const hhmm = clock(time);
    const shortHour = `${time.hour}:${String(time.minute).padStart(2, '0')}`;
    if (!text.includes(hhmm) && !text.includes(shortHour)) return false;
  }
  return true;
}

async function installSchtasks(context, p, time, { dryRun }) {
  const query = await run(context, 'schtasks', ['/Query', '/TN', p.windowsTask, '/V', '/FO', 'LIST']);
  const existsAlready = query.ok;
  const matches = existsAlready && schtasksMatches(query.stdout, p.script, time);
  const path = `schtasks:${p.windowsTask}`;
  if (existsAlready && matches) {
    return { changes: [{ path, result: 'unchanged', reason: `Windows scheduled task ${p.windowsTask}` }], load: 'installed' };
  }
  const result = existsAlready ? 'updated' : 'created';
  const change = { path, result, reason: `Windows scheduled task ${p.windowsTask}, nightly at ${clock(time)} local time` };
  if (dryRun) return { changes: [change], load: existsAlready ? 'would be updated' : 'would be installed' };
  const tr = /\s/.test(p.script) ? `"${p.script}"` : p.script;
  const create = await run(context, 'schtasks', ['/Create', '/TN', p.windowsTask, '/TR', tr, '/SC', 'DAILY', '/ST', clock(time), '/F']);
  if (!create.ok) return { changes: [], load: 'not installed', error: commandError('schtasks /Create', create) };
  return { changes: [change], load: 'installed' };
}

async function uninstallSchtasks(context, p, { dryRun }) {
  const query = await run(context, 'schtasks', ['/Query', '/TN', p.windowsTask]);
  if (!query.ok) return { changes: [] };
  const path = `schtasks:${p.windowsTask}`;
  if (!dryRun) {
    const del = await run(context, 'schtasks', ['/Delete', '/TN', p.windowsTask, '/F']);
    if (!del.ok) return { changes: [], error: commandError('schtasks /Delete', del) };
  }
  return { changes: [{ path, result: 'removed', reason: `Windows scheduled task ${p.windowsTask}` }] };
}

// ---------------------------------------------------------------------------
// Legacy per-repo migration

async function listDirSafe(dir) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
}

function unquoteShellValue(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/'\\''/g, "'");
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  return trimmed;
}

function extractRootFromLegacyScript(text) {
  const match = String(text ?? '').match(/^root=(.+)$/m);
  if (!match) return null;
  const root = unquoteShellValue(match[1]);
  return root || null;
}

// Migrates legacy per-repo schedules (`com.mnema.upkeep.<12hex>`,
// `mnema-upkeep-<12hex>`, `# mnema-upkeep:<12hex>`, and `<12hex>.sh`).
// Registers valid extracted project roots in `projects.json` BEFORE unloading
// or deleting legacy entries.
async function migrateLegacySchedules(context, { dryRun = false } = {}) {
  const p = globalPaths(context);
  const changes = [];
  const errors = [];

  const scheduleDirs = [...new Set([
    p.scheduleDir,
    join(context.home, '.mnema', 'schedule'),
    join(context.home, '.aw-memory', 'schedule'),
  ])];
  const legacyScripts = [];
  const legacyLogs = [];
  for (const dir of scheduleDirs) {
    for (const entry of await listDirSafe(dir)) {
      if (!entry.isFile()) continue;
      if (LEGACY_SCRIPT_PATTERN.test(entry.name)) legacyScripts.push(join(dir, entry.name));
      else if (LEGACY_LOG_PATTERN.test(entry.name)) legacyLogs.push(join(dir, entry.name));
    }
  }

  // Register valid roots before touching any legacy scheduler entry.
  if (!dryRun) {
    const regCtx = registryContext(context);
    for (const scriptPath of legacyScripts) {
      const text = await readText(scriptPath);
      const extracted = extractRootFromLegacyScript(text);
      if (extracted) await registerProject(extracted, regCtx);
    }
  }

  if (context.platform === 'darwin') {
    for (const entry of await listDirSafe(p.launchAgentsDir)) {
      const match = LEGACY_PLIST_PATTERN.exec(entry.name);
      if (!match) continue;
      const plistPath = join(p.launchAgentsDir, entry.name);
      const label = entry.name.replace(/\.plist$/i, '');
      const loaded = await launchdLoaded(context, label);
      if (loaded && !dryRun) await run(context, 'launchctl', ['bootout', `gui/${context.uid}/${label}`]);
      if (await removeIfPresent(plistPath, { dryRun })) {
        changes.push({ path: plistPath, result: 'removed', reason: `legacy launchd agent ${label}${loaded ? ' unloaded' : ''}` });
      }
    }
  }

  if (context.platform === 'linux') {
    const legacyUnitBases = new Set();
    for (const entry of await listDirSafe(p.systemdDir)) {
      const match = LEGACY_UNIT_PATTERN.exec(entry.name);
      if (match) legacyUnitBases.add(match[1]);
    }
    let removedSystemd = false;
    for (const unitBase of legacyUnitBases) {
      const unit = `${unitBase}.timer`;
      const timerPath = join(p.systemdDir, `${unitBase}.timer`);
      const servicePath = join(p.systemdDir, `${unitBase}.service`);
      if (!dryRun && await exists(timerPath)) {
        await run(context, 'systemctl', ['--user', 'disable', '--now', unit]);
      }
      for (const unitPath of [timerPath, servicePath]) {
        if (await removeIfPresent(unitPath, { dryRun })) {
          changes.push({ path: unitPath, result: 'removed', reason: 'legacy systemd user unit' });
          removedSystemd = true;
        }
      }
    }
    if (removedSystemd && !dryRun) await run(context, 'systemctl', ['--user', 'daemon-reload']);

    const table = await readCrontab(context);
    if (table.error) {
      if (!/was not found/.test(table.error)) errors.push(table.error);
    } else {
      const next = table.lines.filter((line) => !LEGACY_CRON_PATTERN.test(line.trimEnd()));
      const removedCount = table.lines.length - next.length;
      if (removedCount > 0) {
        if (!dryRun) {
          const error = await writeCrontab(context, next);
          if (error) errors.push(error);
        }
        changes.push({ path: 'crontab', result: 'removed', reason: `legacy per-project cron entries (${removedCount})` });
      }
    }
  }

  for (const scriptPath of legacyScripts) {
    if (await removeIfPresent(scriptPath, { dryRun })) {
      changes.push({ path: scriptPath, result: 'removed', reason: 'legacy per-project upkeep script' });
    }
  }
  for (const logPath of legacyLogs) {
    await removeIfPresent(logPath, { dryRun });
  }

  return { changes, errors };
}

// ---------------------------------------------------------------------------
// Entry points

async function upkeepConfig(root) {
  const policy = await loadPolicy(root);
  if (!policy.ok) return policy;
  return { ok: true, config: normalizeUpkeepConfig(policy.policy.upkeep) };
}

function removalHint(scheduler, p, context) {
  const brand = resolveBrandForEnv(context.env, MODULE_BRAND);
  const cli = `${brand.cli} schedule uninstall`;
  if (scheduler === 'launchd') return cli;
  if (scheduler === 'systemd') return `${cli}, or by hand: systemctl --user disable --now ${p.unit}; rm ${singleQuote(p.timer)} ${singleQuote(p.service)} ${singleQuote(p.script)}`;
  if (scheduler === 'schtasks') return `${cli}, or by hand: schtasks /Delete /TN "${p.windowsTask}" /F`;
  return `${cli}, or by hand: crontab -e and delete the line ending in ${p.marker}; rm ${singleQuote(p.script)}`;
}

// Installs the global nightly schedule (and registers `root` when provided).
// Options: dryRun, scheduler ('auto' or one of SCHEDULERS), and `context`
// (scheduleContext overrides). Returns { ok: true, action, scheduler, time,
// changes, load, error?, remove } or { ok: false, diagnostics }.
export async function installSchedule(root = null, { dryRun = false, scheduler = 'auto', context: overrides } = {}) {
  const projectRoot = root !== null && root !== undefined ? resolve(root) : null;
  let loaded = null;
  if (projectRoot !== null) {
    const rootIssues = checkRoot(projectRoot);
    if (rootIssues.length > 0) return { ok: false, diagnostics: rootIssues };
    loaded = await upkeepConfig(projectRoot);
    if (!loaded.ok) return loaded;
  }

  const context = scheduleContext(overrides);
  const selected = await selectScheduler(context, scheduler);
  const base = { ok: true, action: 'install', dry_run: dryRun, scheduler: selected.scheduler };
  if (!selected.scheduler) return { ...base, changes: [], load: 'not installed', skipped: selected.reason };
  if (loaded && !loaded.config.enabled) return { ...base, changes: [], load: 'not installed', skipped: 'upkeep.enabled is false in the policy' };

  const p = globalPaths(context);
  const launchdState = selected.scheduler === 'launchd' ? await globalLaunchdState(context, p) : null;
  if (launchdState?.loaded && !launchdState.owned) {
    return { ...base, changes: [], load: 'not loaded', error: `launchd label ${p.label} belongs to a different or unknown plist` };
  }

  if (projectRoot !== null && !dryRun) {
    await registerProject(projectRoot, registryContext(context));
  }
  const migrated = await migrateLegacySchedules(context, { dryRun });

  const time = globalScheduleTime(loaded?.config);
  const scriptMode = context.platform === 'win32' ? undefined : 0o755;
  const script = await writeIfChanged(p.script, renderUpkeepScript(context), { dryRun, mode: scriptMode });
  const installers = { launchd: installLaunchd, systemd: installSystemd, cron: installCron, schtasks: installSchtasks };
  const installed = await installers[selected.scheduler](context, p, time, { dryRun, launchdState });
  const error = installed.error ?? (migrated.errors.length > 0 ? migrated.errors.join('; ') : undefined);

  return {
    ...base,
    time: { ...time, local: clock(time) },
    changes: [...migrated.changes, { path: p.script, result: script, reason: 'upkeep job script' }, ...installed.changes],
    load: installed.load,
    ...(error ? { error } : {}),
    remove: removalHint(selected.scheduler, p, context),
  };
}

// Removes our global schedule and any legacy per-repo schedules on this
// machine. Valid legacy project roots are registered into `projects.json`
// before legacy entries are removed. Other entries are never touched.
export async function uninstallSchedule(_root = null, { dryRun = false, context: overrides } = {}) {
  const context = scheduleContext(overrides);
  const p = globalPaths(context);
  const migrated = await migrateLegacySchedules(context, { dryRun });
  const changes = [...migrated.changes];
  const errors = [...migrated.errors];

  if (context.platform === 'darwin') changes.push(...await uninstallLaunchd(context, p, { dryRun }));
  if (context.platform === 'linux') {
    changes.push(...await uninstallSystemd(context, p, { dryRun }));
    const cron = await uninstallCron(context, p, { dryRun });
    changes.push(...cron.changes);
    if (cron.error && !/was not found/.test(cron.error)) errors.push(cron.error);
  }
  if (context.platform === 'win32') {
    const win = await uninstallSchtasks(context, p, { dryRun });
    changes.push(...win.changes);
    if (win.error && !/was not found/.test(win.error)) errors.push(win.error);
  }
  if (await removeIfPresent(p.script, { dryRun })) changes.push({ path: p.script, result: 'removed', reason: 'upkeep job script' });
  await removeIfPresent(p.launchdLog, { dryRun });
  return { ok: true, action: 'uninstall', dry_run: dryRun, changes, ...(errors.length > 0 ? { error: errors.join('; ') } : {}) };
}

function candidateStoreDirs(env = process.env) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const defaults = brand.isAw ? ['.aw/memory', '.mnema'] : ['.mnema', '.aw/memory'];
  const explicit = nonEmpty(env?.MNEMA_STORE_DIR)
    ? env.MNEMA_STORE_DIR.trim()
    : (nonEmpty(env?.AW_MEMORY_STORE_DIR) ? env.AW_MEMORY_STORE_DIR.trim() : null);
  if (explicit && explicit !== '.aw/memory' && explicit !== '.mnema') {
    return [explicit, ...defaults];
  }
  return defaults;
}

async function detectProjectStore(projRoot, env = process.env) {
  const candidates = candidateStoreDirs(env);
  for (const cand of candidates) {
    if (await isNonEmptyStore(projRoot, { ...env, MNEMA_STORE_DIR: cand })) return cand;
  }
  for (const cand of candidates) {
    for (const marker of ['events.jsonl', 'inbox.jsonl', 'policy.yaml']) {
      if (await exists(join(projRoot, cand, marker))) return cand;
    }
  }
  return candidates[0];
}

function parseUpkeepLog(text) {
  if (!nonEmpty(text)) return null;
  let currentStart = null;
  let lastExit = null;
  let lastSkip = null;
  let lineIndex = 0;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    lineIndex += 1;
    const startMatch = line.match(/^(?:(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s+)?upkeep start\b/i);
    if (startMatch) {
      currentStart = { at: startMatch[1] || null, idx: lineIndex };
      continue;
    }
    const exitMatch = line.match(/^(?:(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s+)?upkeep exit\s+(-?\d+)/i);
    if (exitMatch) {
      lastExit = {
        at: exitMatch[1] || null,
        code: Number.parseInt(exitMatch[2], 10),
        startAt: currentStart?.at ?? null,
        idx: lineIndex,
      };
      currentStart = null;
      continue;
    }
    const skipMatch = line.match(/^(?:(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s+)?upkeep skipped:\s*(.+)$/i);
    if (skipMatch) {
      lastSkip = { at: skipMatch[1] || null, reason: skipMatch[2].trim(), idx: lineIndex };
    }
  }
  const lastDoneIdx = Math.max(lastExit?.idx ?? 0, lastSkip?.idx ?? 0);
  if (currentStart && currentStart.idx > lastDoneIdx) {
    return {
      status: 'running',
      finished_at: currentStart.at,
      duration_ms: 0,
      errors: [],
    };
  }
  if (lastExit && (!lastSkip || lastExit.idx > lastSkip.idx)) {
    let durationMs = 0;
    if (lastExit.startAt && lastExit.at) {
      const startMs = Date.parse(lastExit.startAt);
      const endMs = Date.parse(lastExit.at);
      if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
        durationMs = Math.max(0, endMs - startMs);
      }
    }
    return {
      status: lastExit.code === 0 ? 'ok' : 'error',
      finished_at: lastExit.at,
      duration_ms: durationMs,
      errors: lastExit.code === 0 ? [] : [`upkeep exited with status ${lastExit.code}`],
    };
  }
  if (lastSkip) {
    return {
      status: 'skipped',
      finished_at: lastSkip.at,
      duration_ms: 0,
      errors: [lastSkip.reason],
    };
  }
  return null;
}

async function readProjectUpkeepRecord(projRoot, env) {
  const detected = await detectProjectStore(projRoot, env);
  const candidates = [...new Set([detected, ...candidateStoreDirs(env)])];
  for (const storeDir of candidates) {
    const raw = await readText(join(projRoot, storeDir, 'cache', 'upkeep-last.json'));
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // ignore corrupt project record
    }
  }
  return null;
}

async function readGlobalLastRun(logPath, projects, env) {
  const logEntry = parseUpkeepLog(await readText(logPath));
  let projectsRecorded = 0;
  let needsReview = 0;
  let totalDurationMs = 0;
  let latestFinishedAt = null;
  const projectErrors = [];
  for (const entry of projects) {
    const rec = await readProjectUpkeepRecord(entry.root, env);
    if (!rec) continue;
    projectsRecorded += 1;
    if (Number.isFinite(Number(rec.needs_review))) needsReview += Number(rec.needs_review);
    if (Number.isFinite(Number(rec.duration_ms))) totalDurationMs += Math.max(0, Number(rec.duration_ms));
    if (typeof rec.finished_at === 'string' && rec.finished_at.trim() !== '') {
      if (!latestFinishedAt || rec.finished_at > latestFinishedAt) latestFinishedAt = rec.finished_at;
    }
    if (Array.isArray(rec.errors) && rec.errors.length > 0) {
      for (const err of rec.errors) projectErrors.push(`${entry.root}: ${typeof err === 'string' ? err : (err?.message ?? String(err))}`);
    } else if (rec.status === 'error') {
      projectErrors.push(`${entry.root}: upkeep error`);
    }
  }
  if (!logEntry && projectsRecorded === 0) return null;
  if (logEntry) {
    const errors = [...logEntry.errors, ...projectErrors];
    return {
      status: logEntry.status === 'ok' && projectErrors.length > 0 ? 'error' : logEntry.status,
      finished_at: logEntry.finished_at ?? latestFinishedAt ?? 'unknown',
      duration_ms: logEntry.duration_ms,
      errors,
      needs_review: needsReview,
      source: projectsRecorded > 0 ? 'upkeep.log+projects' : 'upkeep.log',
      projects_recorded: projectsRecorded,
    };
  }
  return {
    status: projectErrors.length > 0 ? 'error' : 'ok',
    finished_at: latestFinishedAt ?? 'unknown',
    duration_ms: totalDurationMs,
    errors: projectErrors,
    needs_review: needsReview,
    source: 'projects',
    projects_recorded: projectsRecorded,
  };
}

// The CLI path written into an installed upkeep script, or null. It can differ from
// the running CLI: the script keeps the path it was installed with.
function bakedCliPath(script) {
  const posix = /^f="\$\{[A-Z_]+:-((?:[^}"\\]|\\.)*)\}"$/m.exec(script ?? '');
  if (posix) return posix[1].replace(/\\(.)/g, '$1');
  const windows = /^if "%f%"=="" set "f=(.*)"\r?$/m.exec(script ?? '');
  return windows ? windows[1].replaceAll('%%', '%') : null;
}

// Reports the global schedule, registered projects, optional CI workflow, and
// the last run. Read-only.
export async function scheduleStatus(root = null, { context: overrides, lastRun = null } = {}) {
  const projectRoot = root !== null && root !== undefined ? resolve(root) : null;
  const context = scheduleContext(overrides);
  const brand = resolveBrandForEnv(context.env, MODULE_BRAND);
  const p = globalPaths(context);
  const loaded = projectRoot ? await upkeepConfig(projectRoot) : null;
  const time = globalScheduleTime(loaded?.ok ? loaded.config : null);
  const script = await readText(p.script);
  const bin = context.env[brand.binEnvVar] || bakedCliPath(script) || context.bin;
  const registry = await listRegisteredProjects(registryContext(context));
  const resolvedLastRun = lastRun === null && projectRoot === null
    ? await readGlobalLastRun(p.log, registry.projects, context.env)
    : lastRun;
  const status = {
    ok: true,
    platform: context.platform,
    time: { ...time, local: clock(time) },
    script: { path: p.script, installed: script !== null, current: script === renderUpkeepScript(context) },
    bin,
    bin_exists: await exists(bin),
    schedulers: [],
    projects_path: registry.path,
    projects: registry.projects,
    ci: {
      path: brand.githubWorkflowPath,
      installed: projectRoot ? await exists(join(projectRoot, brand.githubWorkflowPath)) : false,
    },
    last_run: resolvedLastRun,
  };
  if (context.platform === 'darwin') {
    const plist = await readText(p.plist);
    status.schedulers.push({
      scheduler: 'launchd',
      path: p.plist,
      installed: plist !== null,
      current: plist === launchdPlistFor(p, time, context),
      loaded: plist !== null && (await globalLaunchdState(context, p)).owned,
    });
  }
  if (context.platform === 'linux') {
    const timer = await readText(p.timer);
    status.schedulers.push({
      scheduler: 'systemd',
      path: p.timer,
      installed: timer !== null,
      current: timer === renderSystemdUnits(p.script, time).timer,
      loaded: timer !== null && (await run(context, 'systemctl', ['--user', 'is-enabled', p.unit])).ok,
    });
    const table = await readCrontab(context);
    const line = table.lines?.find((entry) => isOurCronLine(entry, p.marker)) ?? null;
    status.schedulers.push({
      scheduler: 'cron',
      path: 'crontab',
      installed: line !== null,
      current: line === renderCronLine(p.script, time, p.marker),
      loaded: line !== null,
      ...(table.error ? { detail: table.error } : {}),
    });
  }
  if (context.platform === 'win32') {
    const query = await run(context, 'schtasks', ['/Query', '/TN', p.windowsTask, '/V', '/FO', 'LIST']);
    const installed = query.ok;
    status.schedulers.push({
      scheduler: 'schtasks',
      path: `schtasks:${p.windowsTask}`,
      installed,
      current: installed && schtasksMatches(query.stdout, p.script, time),
      loaded: installed,
      ...(!installed && query.missing ? { detail: 'schtasks was not found' } : {}),
    });
  }
  status.installed = status.script.installed && status.schedulers.some((entry) => entry.installed);
  return status;
}

export async function pruneScheduleProjects(overrides = {}, options = {}) {
  const dryRun = Boolean(options?.dryRun ?? overrides?.dryRun);
  const context = scheduleContext(overrides);
  const regCtx = registryContext(context);
  const res = dryRun ? await listRegisteredProjects(regCtx) : await pruneProjectsRegistry(regCtx);
  return {
    ok: true,
    action: 'prune',
    dry_run: dryRun,
    path: res.path,
    pruned: res.pruned,
    projects: res.projects,
    changed: dryRun ? false : res.changed,
    ...(dryRun ? { would_change: res.pruned.length > 0 } : {}),
  };
}

export function renderSchedulePrune(result) {
  const lines = [`# Project Memory Upkeep Schedule (prune${result.dry_run ? ', dry run' : ''})`, ''];
  lines.push(`- registry: \`${result.path}\``);
  const verb = result.dry_run ? 'would prune' : 'pruned';
  lines.push(`- ${verb} (${result.pruned.length}):${result.pruned.length === 0 ? ' none' : ''}`);
  for (const item of result.pruned) lines.push(`  - ${item}`);
  lines.push(`- remaining projects (${result.projects.length}):${result.projects.length === 0 ? ' none' : ''}`);
  for (const project of result.projects) lines.push(`  - ${project.root}`);
  lines.push('');
  return lines.join('\n');
}

// Runs scheduled upkeep across every non-empty registered project in
// `projects.json`. Prunes missing paths first, repairs pin/team-files/
// post-commit hook on each active project, and runs `runProject` without
// letting one project's failure block the rest.
export async function runScheduledUpkeepAll({
  context: overrides,
  dryRun = false,
  now = new Date(),
  repair = ensureProjectSetup,
  runProject = runBackgroundUpkeep,
} = {}) {
  const context = scheduleContext(overrides);
  const regCtx = registryContext(context);
  const registry = dryRun ? await listRegisteredProjects(regCtx) : await pruneProjectsRegistry(regCtx);
  const results = [];
  let ran = 0;
  let skipped = 0;
  let failed = 0;

  for (const entry of registry.projects) {
    const projRoot = entry.root;
    let storeDir;
    let projectEnv;
    let nonEmpty;
    try {
      storeDir = await detectProjectStore(projRoot, context.env);
      projectEnv = storeDir && storeDir !== context.env?.MNEMA_STORE_DIR
        ? { ...context.env, MNEMA_STORE_DIR: storeDir }
        : context.env;
      nonEmpty = await isNonEmptyStore(projRoot, projectEnv);
    } catch (error) {
      failed += 1;
      results.push({
        root: projRoot,
        ok: false,
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    if (!nonEmpty) {
      skipped += 1;
      results.push({ root: projRoot, ok: true, status: 'skipped', reason: 'empty memory store' });
      continue;
    }

    let repairResult = null;
    let repairError = null;
    try {
      repairResult = await repair(projRoot, { bin: context.bin, dryRun, storeDir, env: projectEnv });
    } catch (error) {
      repairError = error instanceof Error ? error.message : String(error);
    }

    if (dryRun) {
      results.push({
        root: projRoot,
        ok: !repairError,
        status: repairError ? 'error' : 'dry-run',
        ...(repairResult ? { repair: repairResult } : {}),
        ...(repairError ? { repair_error: repairError } : {}),
      });
      if (repairError) failed += 1;
      continue;
    }

    const migration = await ensureSsotMigration(projRoot, { env: projectEnv, now, background: false })
      .catch((error) => ({ sync_errors: [error.message] }));

    let runResult = null;
    let runError = null;
    try {
      runResult = await withStoreEnv(projectEnv, () => runProject(projRoot, { now, env: projectEnv }));
    } catch (error) {
      runError = error instanceof Error ? error.message : String(error);
    }

    const projectOk = !repairError && !runError && (runResult?.ok !== false);
    if (projectOk) ran += 1;
    else failed += 1;
    results.push({
      root: projRoot,
      ok: projectOk,
      status: projectOk ? 'ok' : 'error',
      ...(repairResult ? { repair: repairResult } : {}),
      ...(repairError ? { repair_error: repairError } : {}),
      ...(migration.sync_errors ? { migration_errors: migration.sync_errors } : {}),
      ...(runResult ? { upkeep: runResult } : {}),
      ...(runError ? { error: runError } : {}),
    });
  }

  return {
    ok: failed === 0,
    dry_run: dryRun,
    registry_path: registry.path,
    pruned: registry.pruned,
    total: registry.projects.length,
    ran,
    skipped,
    failed,
    results,
  };
}

// ---------------------------------------------------------------------------
// CI workflow

// The GitHub Actions workflow template. The project checks out its own repo
// and a clone of the Mnema CLI repository (repository variables, optional),
// runs upkeep with the offline embeddings provider, and force-pushes one
// branch and opens (or leaves open) one pull request with gh. Least
// privilege: the workflow has no permissions, the job has contents and
// pull-requests write. Cache, the time-dependent report and digest, and the
// Mnema checkout are never committed.
export function renderGithubWorkflow(time, env = process.env) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  if (brand.isAw) {
    return `# aw-memory nightly upkeep: runs \`aw-memory upkeep\` and opens or updates one pull
# request with the memory, projection, and doc-block changes it made.
# Written by \`aw-memory schedule install --ci github\`, which never overwrites this file.
#
# Setup (repository settings):
# - Optional variable AW_WORKSPACE_REPOSITORY: owner/name of the agentic-workspace repository
#   (defaults to AlphaArtrem/agentic-workspace; optional AW_WORKSPACE_REF, default main).
# - Settings > Actions > General > Workflow permissions: allow GitHub Actions to create
#   pull requests.
# Pull requests opened with the default token do not start other workflows; close and
# reopen the pull request to run checks, or use a separate token.
name: aw-memory upkeep

on:
  schedule:
    - cron: "${time.minute} ${time.hour} * * *"
  workflow_dispatch:

permissions: {}

concurrency:
  group: aw-memory-upkeep
  cancel-in-progress: false

jobs:
  upkeep:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    permissions:
      contents: write
      pull-requests: write
    env:
      MNEMA_EMBEDDINGS_PROVIDER: local
      AW_WORKSPACE_REPOSITORY: \${{ vars.AW_WORKSPACE_REPOSITORY || 'AlphaArtrem/agentic-workspace' }}
      UPKEEP_BRANCH: aw-memory/upkeep
    steps:
      - name: Checkout project
        uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - name: Checkout AW CLI
        uses: actions/checkout@v4
        with:
          repository: \${{ vars.AW_WORKSPACE_REPOSITORY || 'AlphaArtrem/agentic-workspace' }}
          ref: \${{ vars.AW_WORKSPACE_REF || 'main' }}
          path: .aw-cli
          submodules: true
          persist-credentials: false

      - name: Setup Node
        uses: actions/setup-node@v4
        with:
          node-version: "22"

      # Exit 1 only when memory is invalid; findings and escalations exit 0.
      - name: Run upkeep
        run: node .aw-cli/scripts/aw-memory.mjs upkeep --root . --time-budget 900

      - name: Open or update the upkeep pull request
        env:
          GH_TOKEN: \${{ github.token }}
        run: |
          set -eu
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git add -A -- . \\
            ':(exclude).aw-cli' \\
            ':(exclude).aw/memory/cache' \\
            ':(exclude).aw/memory/projections/report.html' \\
            ':(exclude).aw/memory/projections/review-digest.md'
          if git diff --cached --quiet; then
            echo "Upkeep changed nothing to commit."
            exit 0
          fi
          git commit -m "chore(memory): nightly aw-memory upkeep"
          git push --force origin "HEAD:refs/heads/$UPKEEP_BRANCH"
          open_pr=$(gh pr list --head "$UPKEEP_BRANCH" --state open --json number --jq '.[0].number // empty')
          if [ -z "$open_pr" ]; then
            gh pr create --head "$UPKEEP_BRANCH" --base "$GITHUB_REF_NAME" \\
              --title "chore(memory): nightly aw-memory upkeep" \\
              --body "Automated \\\`aw-memory upkeep\\\`: accepted or rechecked memory, projections, and aw-memory doc blocks. Review the ledger changes like any other change. Items that need a human are listed by \\\`aw-memory review digest\\\`."
          else
            echo "Updated pull request #$open_pr."
          fi
`;
  }
  return `# mnema nightly upkeep: runs \`mnema upkeep\` and opens or updates one pull
# request with the memory, projection, and doc-block changes it made.
# Written by \`mnema schedule install --ci github\`, which never overwrites this file.
#
# Setup (repository settings):
# - Optional variable MNEMA_REPOSITORY: owner/name of the Mnema repository
#   (defaults to AlphaArtrem/mnema; optional MNEMA_REF, default main).
# - Settings > Actions > General > Workflow permissions: allow GitHub Actions to create
#   pull requests.
# Pull requests opened with the default token do not start other workflows; close and
# reopen the pull request to run checks, or use a separate token.
name: mnema upkeep

on:
  schedule:
    - cron: "${time.minute} ${time.hour} * * *"
  workflow_dispatch:

permissions: {}

concurrency:
  group: mnema-upkeep
  cancel-in-progress: false

jobs:
  upkeep:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    permissions:
      contents: write
      pull-requests: write
    env:
      MNEMA_EMBEDDINGS_PROVIDER: local
      MNEMA_REPOSITORY: \${{ vars.MNEMA_REPOSITORY || 'AlphaArtrem/mnema' }}
      UPKEEP_BRANCH: mnema/upkeep
    steps:
      - name: Checkout project
        uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - name: Checkout Mnema CLI
        uses: actions/checkout@v4
        with:
          repository: \${{ vars.MNEMA_REPOSITORY || 'AlphaArtrem/mnema' }}
          ref: \${{ vars.MNEMA_REF || 'main' }}
          path: .mnema-cli
          persist-credentials: false

      - name: Setup Node
        uses: actions/setup-node@v4
        with:
          node-version: "22"

      # Exit 1 only when memory is invalid; findings and escalations exit 0.
      - name: Run upkeep
        run: node .mnema-cli/bin/mnema.mjs upkeep --root . --time-budget 900

      - name: Open or update the upkeep pull request
        env:
          GH_TOKEN: \${{ github.token }}
        run: |
          set -eu
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git add -A -- . \\
            ':(exclude).mnema-cli' \\
            ':(exclude).mnema/cache' \\
            ':(exclude).mnema/projections/report.html' \\
            ':(exclude).mnema/projections/review-digest.md'
          if git diff --cached --quiet; then
            echo "Upkeep changed nothing to commit."
            exit 0
          fi
          git commit -m "chore(memory): nightly mnema upkeep"
          git push --force origin "HEAD:refs/heads/$UPKEEP_BRANCH"
          open_pr=$(gh pr list --head "$UPKEEP_BRANCH" --state open --json number --jq '.[0].number // empty')
          if [ -z "$open_pr" ]; then
            gh pr create --head "$UPKEEP_BRANCH" --base "$GITHUB_REF_NAME" \\
              --title "chore(memory): nightly mnema upkeep" \\
              --body "Automated \\\`mnema upkeep\\\`: accepted or rechecked memory, projections, and mnema doc blocks. Review the ledger changes like any other change. Items that need a human are listed by \\\`mnema review digest\\\`."
          else
            echo "Updated pull request #$open_pr."
          fi
`;
}

// Writes the CI workflow into the project only when the file is absent.
export async function installCiWorkflow(root, { provider = 'github', dryRun = false, env = process.env } = {}) {
  if (!CI_PROVIDERS.includes(provider)) {
    return { ok: false, diagnostics: [diagnostic('schedule.ci', 'ci', `must be one of: ${CI_PROVIDERS.join(', ')}`)] };
  }
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const workflowPath = brand.githubWorkflowPath;
  const projectRoot = resolve(root);
  const loaded = await upkeepConfig(projectRoot);
  if (!loaded.ok) return loaded;
  const path = join(projectRoot, workflowPath);
  const base = { ok: true, action: 'install', dry_run: dryRun, ci: provider };
  if (await exists(path)) {
    return { ...base, changes: [{ path: workflowPath, result: 'kept', reason: 'the file exists and is never overwritten; delete it to regenerate' }] };
  }
  // CI runs in UTC; the derived time is used as a UTC time.
  const time = scheduleTime(projectRoot, loaded.config);
  if (!dryRun) {
    await mkdir(dirname(path), { recursive: true });
    try {
      await writeFile(path, renderGithubWorkflow(time, env), { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      return { ...base, changes: [{ path: workflowPath, result: 'kept', reason: 'the file exists and is never overwritten' }] };
    }
  }
  return {
    ...base,
    changes: [{ path: workflowPath, result: 'created', reason: `nightly at ${clock(time)} UTC; allow Actions to create pull requests` }],
  };
}

// ---------------------------------------------------------------------------
// Rendering

export function renderScheduleChanges(result, { heading = '## Scheduled Upkeep' } = {}) {
  const lines = [heading, ''];
  if (result.skipped) {
    lines.push(`- not installed: ${result.skipped}`, '');
    return lines.join('\n');
  }
  if (result.changes.length === 0) lines.push(result.action === 'uninstall' ? '- nothing to remove' : '- no changes');
  for (const change of result.changes) {
    const verb = result.dry_run && !['unchanged', 'kept'].includes(change.result) ? `would be ${change.result}` : change.result;
    lines.push(`- \`${change.path}\` ${verb}: ${change.reason}`);
  }
  if (result.scheduler) lines.push(`- ${result.scheduler}: ${result.load}${result.time ? `; runs nightly at ${result.time.local} local time (${result.time.source})` : ''}`);
  if (result.error) lines.push(`- problem: ${result.error}`);
  if (result.remove) lines.push('', `This is user-level configuration outside the project. Remove it with ${result.remove}.`);
  lines.push('');
  return lines.join('\n');
}

export function renderScheduleStatus(status) {
  const lines = ['# Project Memory Upkeep Schedule', ''];
  lines.push(`- job script: \`${status.script.path}\` ${status.script.installed ? (status.script.current ? 'installed' : 'installed (out of date; reinstall)') : 'not installed'}`);
  for (const entry of status.schedulers) {
    const state = entry.installed ? `installed${entry.current ? '' : ' (out of date; reinstall)'}, ${entry.loaded ? 'active' : 'not active'}` : 'not installed';
    lines.push(`- ${entry.scheduler}: \`${entry.path}\` ${state}${entry.detail ? `; ${entry.detail}` : ''}`);
  }
  if (status.schedulers.length === 0) lines.push(`- no local scheduler is supported on ${status.platform}`);
  if (status.time) lines.push(`- time: ${status.time.local} local (${status.time.source})`);
  lines.push(`- CLI: ${status.bin}${status.bin_exists ? '' : ` (MISSING: scheduled runs do nothing until ${BRAND.binEnvVar} or a reinstall fixes it)`}`);
  if (Array.isArray(status.projects)) {
    lines.push(`- registered projects (${status.projects.length}):${status.projects.length === 0 ? ' none' : ''}`);
    for (const project of status.projects) lines.push(`  - ${project.root}`);
  }
  lines.push(`- CI workflow \`${status.ci.path}\`: ${status.ci.installed ? 'present' : `not installed (opt-in: ${BRAND.cli} schedule install --ci github)`}`);
  const last = status.last_run;
  lines.push(last
    ? `- last run: ${last.status}, finished ${last.finished_at} in ${last.duration_ms} ms; ${last.errors.length} error(s); ${last.needs_review} item(s) need review`
    : '- last run: none recorded');
  lines.push('');
  return lines.join('\n');
}
