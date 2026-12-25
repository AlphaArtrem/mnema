import { execFile as execFileCallback } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import {
  SUPPORTED_HARNESSES,
  renderHarnessDoctorText,
  runAntigravityDoctor,
  runClaudeDoctor,
  runCodexDoctor,
  runCopilotDoctor,
  runCursorDoctor,
  runOpenCodeDoctor,
  runHarnessDoctor,
} from '../lib/memory/harness-doctor.mjs';
import { applyHooks, applyUserHooks, hookCommand } from '../lib/memory/hook-install.mjs';
import { encodeClaudeProjectSlug, isOffLimitsSlug } from '../lib/memory/importers/claude-auto.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');

const CLAUDE_HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'Stop',
  'SessionEnd',
  'PreCompact',
  'SubagentStart',
  'SubagentStop',
];

async function tempDir(prefix = 'mnema-harness-doctor-') {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}

async function runCli(args, { cwd = fromRepoRoot(), env, cleanEnv = false } = {}) {
  try {
    const mergedEnv = cleanEnv
      ? { MNEMA_DISCOVERY: 'off', ...env }
      : { ...process.env, MNEMA_DISCOVERY: 'off', ...env };
    const { stdout, stderr } = await execFile(process.execPath, [cliPath, ...args], {
      cwd,
      env: mergedEnv,
    });
    return { stdout, stderr, code: 0 };
  } catch (error) {
    if (typeof error.code !== 'number') throw error;
    return { stdout: error.stdout, stderr: error.stderr, code: error.code };
  }
}

async function createMemoryStore(root, { storeDir = '.mnema', eventsContent = '{"id":"rec-1"}\n', policy = null, upkeepLast = null, upkeepAttempt = null, hookLog = null } = {}) {
  const store = join(root, storeDir);
  const cache = join(store, 'cache');
  await mkdir(cache, { recursive: true });
  await writeFile(join(store, 'events.jsonl'), eventsContent, 'utf8');
  await writeFile(join(store, 'inbox.jsonl'), '', 'utf8');
  if (policy !== null) {
    await writeFile(join(store, 'policy.yaml'), `${JSON.stringify(policy, null, 2)}\n`, 'utf8');
  }
  if (upkeepLast !== null) {
    await writeFile(join(cache, 'upkeep-last.json'), `${JSON.stringify(upkeepLast, null, 2)}\n`, 'utf8');
  }
  if (upkeepAttempt !== null) {
    await writeFile(join(cache, 'upkeep-attempt.json'), `${JSON.stringify(upkeepAttempt, null, 2)}\n`, 'utf8');
  }
  if (hookLog !== null) {
    await writeFile(join(cache, 'hook.log'), hookLog, 'utf8');
  }
}

async function createHealthyFixture(base, { now = new Date('2026-12-13T12:00:00Z'), storeDir = '.mnema' } = {}) {
  const home = join(base, 'home');
  const claudeDir = join(home, '.claude');
  const agentsDir = join(claudeDir, 'agents');
  const rulesDir = join(claudeDir, 'rules');
  const sharedAgentsDir = join(home, '.agents', 'claude-agents');
  const sharedRulesDir = join(home, '.agents', 'rules');
  const projectRoot = join(base, 'repo');
  const binScript = join(base, 'bin', 'mnema.mjs');

  await mkdir(agentsDir, { recursive: true });
  await mkdir(rulesDir, { recursive: true });
  await mkdir(sharedAgentsDir, { recursive: true });
  await mkdir(sharedRulesDir, { recursive: true });
  await mkdir(dirname(binScript), { recursive: true });
  await writeFile(binScript, '#!/usr/bin/env node\n', 'utf8');

  await createMemoryStore(projectRoot, {
    storeDir,
    upkeepLast: {
      schema: 'mnema.upkeep-run.v1',
      finished_at: new Date(now.getTime() - 2 * 3_600_000).toISOString(),
      status: 'ok',
    },
    hookLog: `${new Date(now.getTime() - 3_600_000).toISOString()} session-start info ok\n`,
  });

  const hooks = {};
  const eventMap = [
    ['SessionStart', 'session-start'],
    ['UserPromptSubmit', 'user-prompt-submit'],
    ['PreToolUse', 'pre-tool-use'],
    ['Stop', 'stop'],
    ['SessionEnd', 'session-end'],
    ['PreCompact', 'pre-compact'],
    ['SubagentStart', 'subagent-start'],
    ['SubagentStop', 'subagent-stop'],
  ];
  for (const [eventName, hookEvent] of eventMap) {
    hooks[eventName] = [{ hooks: [{ type: 'command', command: hookCommand(hookEvent, binScript, { gate: true }) }] }];
  }

  const settings = {
    autoMemoryEnabled: false,
    autoDreamEnabled: false,
    modelSettings: {
      opus: { autoCompactWindow: 400000 },
    },
    hooks,
  };
  const settingsPath = join(claudeDir, 'settings.json');
  await writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');

  await writeFile(join(claudeDir, 'CLAUDE.md'), '# Global rules\nSee ~/.agents/global/rules.md and ~/.claude/settings.json.\n', 'utf8');
  for (const name of ['advisor.md', 'implementer.md', 'runner.md', 'scout.md']) {
    await writeFile(join(agentsDir, name), `# ${name}\n`, 'utf8');
  }
  await writeFile(join(sharedAgentsDir, 'helper.md'), '# Helper agent\n', 'utf8');
  await symlink(join(sharedAgentsDir, 'helper.md'), join(agentsDir, 'helper.md'));
  await writeFile(join(rulesDir, 'aw-core.md'), '# AW rule\n', 'utf8');
  await writeFile(join(sharedRulesDir, 'custom-shared.md'), '# Shared rule\n', 'utf8');
  await symlink(join(sharedRulesDir, 'custom-shared.md'), join(rulesDir, 'custom-shared.md'));

  const env = { ...process.env, HOME: home, MNEMA_USER_SETTINGS: settingsPath, MNEMA_DISCOVERY: 'off' };
  const hookStatusFn = async () => ({
    ok: true,
    targets: [{
      target: 'claude',
      user_installed: true,
      user_path: settingsPath,
      user_events: [...CLAUDE_HOOK_EVENTS],
      user_missing: [],
      user_bins: [binScript],
      user_bin: binScript,
      user_bin_exists: true,
    }],
  });
  const scheduleStatusFn = async () => ({
    ok: true,
    installed: true,
    bin: binScript,
    bin_exists: true,
    schedulers: [{ scheduler: 'launchd', installed: true, loaded: true }],
    projects: [{ root: projectRoot, registered_at: new Date(now.getTime() - 48 * 3_600_000).toISOString() }],
  });
  const importClaudeAutoFn = async () => ({
    ok: true,
    totals: { projects_scanned: 0, imported_notes: 0, errors: 0, off_limits: 0 },
    projects: [],
  });

  return {
    home,
    claudeDir,
    settingsPath,
    projectRoot,
    binScript,
    env,
    now,
    hookStatusFn,
    scheduleStatusFn,
    importClaudeAutoFn,
  };
}

test('SUPPORTED_HARNESSES lists claude, codex, cursor, copilot, antigravity, opencode and runHarnessDoctor rejects unknown harness', async () => {
  assert.deepEqual(SUPPORTED_HARNESSES, ['claude', 'codex', 'cursor', 'copilot', 'antigravity', 'opencode']);
  await assert.rejects(
    () => runHarnessDoctor({ harness: 'unknown-harness' }),
    /unsupported harness/i,
  );
});

test('runClaudeDoctor passes on a healthy Claude reference fixture', async () => {
  const base = await tempDir();
  const fx = await createHealthyFixture(base);
  const report = await runClaudeDoctor({
    root: fx.projectRoot,
    env: fx.env,
    home: fx.home,
    claudeDir: fx.claudeDir,
    settingsPath: fx.settingsPath,
    now: fx.now,
    hookStatusFn: fx.hookStatusFn,
    scheduleStatusFn: fx.scheduleStatusFn,
    importClaudeAutoFn: fx.importClaudeAutoFn,
  });

  assert.equal(report.ok, true);
  assert.equal(report.harness, 'claude');
  assert.equal(report.healthy, true, JSON.stringify(report.issues));
  assert.equal(report.summary.total, 7);
  assert.equal(report.summary.passed, 7);
  assert.equal(report.summary.failed, 0);
  assert.equal(report.summary.issues, 0);
  assert.deepEqual(report.issues, []);
  for (const key of ['hooks', 'auto_memory', 'auto_compact_window', 'scheduler', 'unmigrated_notes', 'global_files', 'hook_errors']) {
    assert.equal(report.checks[key].ok, true, `expected ${key} to pass`);
  }

  const text = renderHarnessDoctorText(report);
  assert.match(text, /Harness doctor \(claude\): healthy/);
  assert.match(text, /7\/7 checks passed/);
});

test('the Claude hooks check names a versioned Homebrew Node path', async () => {
  const fx = await createHealthyFixture(await tempDir());
  const settings = JSON.parse(await readFile(fx.settingsPath, 'utf8'));
  settings.hooks.PostToolUse = [{ hooks: [{ type: 'command', command: `'/opt/homebrew/Cellar/node/26.15.0/bin/node' '${fx.settingsPath}'` }] }];
  await writeFile(fx.settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  const report = await runClaudeDoctor({
    root: fx.projectRoot, env: fx.env, home: fx.home, claudeDir: fx.claudeDir, settingsPath: fx.settingsPath, now: fx.now,
    hookStatusFn: fx.hookStatusFn, scheduleStatusFn: fx.scheduleStatusFn, importClaudeAutoFn: fx.importClaudeAutoFn,
  });
  assert.ok(report.checks.hooks.cellar_node_paths.some((item) => item.path.includes('/Cellar/node/26.15.0/')));
  assert.equal(report.checks.hooks.ok, false);
});

test('hooks check detects missing hooks, non-executable binary, and broken literal script paths', async () => {
  const base = await tempDir();
  const fx = await createHealthyFixture(base);

  // 1. Direct non-.mjs binary without X_OK on Unix.
  const directBin = join(base, 'bin', 'mnema-bin');
  await writeFile(directBin, '#!/bin/sh\necho ok\n', 'utf8');
  await chmod(directBin, 0o644);
  const brokenHookScript = join(base, 'missing-hook.mjs');

  const settings = JSON.parse(await (await import('node:fs/promises')).readFile(fx.settingsPath, 'utf8'));
  settings.hooks.PostToolUse = [
    {
      hooks: [
        { type: 'command', command: `node "${brokenHookScript}"` },
        { type: 'command', command: '[ -f "$MNEMA_BIN" ] && echo ok' },
      ],
    },
  ];
  await writeFile(fx.settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');

  const report = await runClaudeDoctor({
    root: fx.projectRoot,
    env: fx.env,
    home: fx.home,
    claudeDir: fx.claudeDir,
    settingsPath: fx.settingsPath,
    now: fx.now,
    hookStatusFn: async () => ({
      ok: true,
      targets: [{
        target: 'claude',
        user_installed: false,
        user_path: fx.settingsPath,
        user_events: CLAUDE_HOOK_EVENTS.slice(0, 6),
        user_missing: ['SubagentStart'],
        user_bins: [directBin],
        user_bin: directBin,
        user_bin_exists: true,
      }],
    }),
    scheduleStatusFn: fx.scheduleStatusFn,
    importClaudeAutoFn: fx.importClaudeAutoFn,
  });

  assert.equal(report.healthy, false);
  assert.equal(report.checks.hooks.ok, false);
  assert.deepEqual(report.checks.hooks.missing, ['SubagentStart']);
  if (process.platform !== 'win32') {
    assert.equal(report.checks.hooks.bin_executable, false);
  }
  assert.ok(report.checks.hooks.broken_targets.some((item) => item.path === brokenHookScript));
});

test('auto_memory check fails when autoMemoryEnabled or autoDreamEnabled is not false', async () => {
  const base = await tempDir();
  const fx = await createHealthyFixture(base);
  await writeFile(fx.settingsPath, `${JSON.stringify({
    autoMemoryEnabled: true,
    modelSettings: { opus: { autoCompactWindow: 400000 } },
    hooks: {},
  }, null, 2)}\n`, 'utf8');

  const check = (env) => runClaudeDoctor({
    root: fx.projectRoot,
    env,
    home: fx.home,
    claudeDir: fx.claudeDir,
    settingsPath: fx.settingsPath,
    now: fx.now,
    hookStatusFn: fx.hookStatusFn,
    scheduleStatusFn: fx.scheduleStatusFn,
    importClaudeAutoFn: fx.importClaudeAutoFn,
  });

  // The AW installer sets both, so there an unset one is a fault; standalone it is advice.
  const standalone = await check(fx.env);
  assert.equal(standalone.checks.auto_memory.ok, true);
  assert.equal(standalone.checks.auto_memory.notices.length, 2);
  const report = await check({ ...fx.env, MNEMA_CLI_NAME: 'aw-memory' });
  assert.equal(report.checks.auto_memory.ok, false);
  assert.equal(report.checks.auto_memory.autoMemoryEnabled, true);
  assert.equal(report.checks.auto_memory.autoDreamEnabled, null);
});

test('auto_compact_window check handles missing, invalid, settings.env, and process env overrides', async () => {
  const base = await tempDir();
  const fx = await createHealthyFixture(base);

  // Missing completely
  await writeFile(fx.settingsPath, `${JSON.stringify({
    autoMemoryEnabled: false,
    autoDreamEnabled: false,
    hooks: {},
  }, null, 2)}\n`, 'utf8');
  const missingReport = await runClaudeDoctor({
    root: fx.projectRoot,
    env: fx.env,
    home: fx.home,
    claudeDir: fx.claudeDir,
    settingsPath: fx.settingsPath,
    now: fx.now,
    hookStatusFn: fx.hookStatusFn,
    scheduleStatusFn: fx.scheduleStatusFn,
    importClaudeAutoFn: fx.importClaudeAutoFn,
  });
  assert.equal(missingReport.checks.auto_compact_window.ok, true);
  assert.match(missingReport.checks.auto_compact_window.notices[0].message, /No positive autoCompactWindow/);

  // Configured via settings.env
  await writeFile(fx.settingsPath, `${JSON.stringify({
    autoMemoryEnabled: false,
    autoDreamEnabled: false,
    env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '350000' },
    hooks: {},
  }, null, 2)}\n`, 'utf8');
  const settingsEnvReport = await runClaudeDoctor({
    root: fx.projectRoot,
    env: fx.env,
    home: fx.home,
    claudeDir: fx.claudeDir,
    settingsPath: fx.settingsPath,
    now: fx.now,
    hookStatusFn: fx.hookStatusFn,
    scheduleStatusFn: fx.scheduleStatusFn,
    importClaudeAutoFn: fx.importClaudeAutoFn,
  });
  assert.equal(settingsEnvReport.checks.auto_compact_window.ok, true);

  // Configured via env but invalid non-positive modelSettings value present
  await writeFile(fx.settingsPath, `${JSON.stringify({
    autoMemoryEnabled: false,
    autoDreamEnabled: false,
    modelSettings: { sonnet: { autoCompactWindow: -5 } },
    hooks: {},
  }, null, 2)}\n`, 'utf8');
  const invalidReport = await runClaudeDoctor({
    root: fx.projectRoot,
    env: { ...fx.env, CLAUDE_CODE_AUTO_COMPACT_WINDOW: '350000' },
    home: fx.home,
    claudeDir: fx.claudeDir,
    settingsPath: fx.settingsPath,
    now: fx.now,
    hookStatusFn: fx.hookStatusFn,
    scheduleStatusFn: fx.scheduleStatusFn,
    importClaudeAutoFn: fx.importClaudeAutoFn,
  });
  assert.equal(invalidReport.checks.auto_compact_window.ok, false);
  assert.equal(invalidReport.checks.auto_compact_window.invalid.length, 1);
});

test('scheduler check verifies loaded scheduler, project store non-empty, staleness, grace period, and disabled/backoff cases', async () => {
  const base = await tempDir();
  const fx = await createHealthyFixture(base);

  // Grace period project (no upkeep-last.json yet, registered 2h ago)
  const freshRepo = join(base, 'fresh-repo');
  await createMemoryStore(freshRepo);

  // Stale project (upkeep-last.json 72h old > 36h default)
  const staleRepo = join(base, 'stale-repo');
  await createMemoryStore(staleRepo, {
    upkeepLast: { schema: 'mnema.upkeep-run.v1', finished_at: new Date(fx.now.getTime() - 72 * 3_600_000).toISOString(), status: 'ok' },
  });

  // Empty store project
  const emptyRepo = join(base, 'empty-repo');
  await createMemoryStore(emptyRepo, { eventsContent: '' });

  // Registered project whose ledger file is gone
  const lostRepo = join(base, 'lost-repo');
  await mkdir(join(lostRepo, '.mnema'), { recursive: true });

  // Disabled upkeep project (old/no record but enabled: false)
  const disabledRepo = join(base, 'disabled-repo');
  await createMemoryStore(disabledRepo, { policy: { version: 1, upkeep: { enabled: false } } });

  // Backoff project (unfinished attempt 1h ago)
  const backoffRepo = join(base, 'backoff-repo');
  await createMemoryStore(backoffRepo, {
    upkeepAttempt: { started_at: new Date(fx.now.getTime() - 3_600_000).toISOString(), finished: false },
  });

  const report = await runClaudeDoctor({
    root: fx.projectRoot,
    env: fx.env,
    home: fx.home,
    claudeDir: fx.claudeDir,
    settingsPath: fx.settingsPath,
    now: fx.now,
    hookStatusFn: fx.hookStatusFn,
    scheduleStatusFn: async () => ({
      ok: true,
      installed: true,
      bin_exists: true,
      schedulers: [{ scheduler: 'launchd', installed: true, loaded: false }],
      projects: [
        { root: freshRepo, registered_at: new Date(fx.now.getTime() - 2 * 3_600_000).toISOString() },
        { root: staleRepo, registered_at: new Date(fx.now.getTime() - 96 * 3_600_000).toISOString() },
        { root: emptyRepo, registered_at: new Date(fx.now.getTime() - 2 * 3_600_000).toISOString() },
        { root: lostRepo, registered_at: new Date(fx.now.getTime() - 2 * 3_600_000).toISOString() },
        { root: disabledRepo, registered_at: new Date(fx.now.getTime() - 96 * 3_600_000).toISOString() },
        { root: backoffRepo, registered_at: new Date(fx.now.getTime() - 96 * 3_600_000).toISOString() },
      ],
    }),
    importClaudeAutoFn: fx.importClaudeAutoFn,
  });

  assert.equal(report.checks.scheduler.ok, false);
  assert.equal(report.checks.scheduler.scheduler_active, false);
  const byRoot = new Map(report.checks.scheduler.projects.map((p) => [p.root, p]));
  assert.equal(byRoot.get(freshRepo).ok, true);
  assert.equal(byRoot.get(freshRepo).grace_period, true);
  assert.equal(byRoot.get(staleRepo).ok, false);
  assert.equal(byRoot.get(emptyRepo).ok, true);
  assert.equal(byRoot.get(emptyRepo).skipped, 'empty memory store');
  assert.equal(byRoot.get(lostRepo).ok, false, 'a missing ledger file is still a fault');
  assert.equal(byRoot.get(disabledRepo).ok, true);
  assert.equal(byRoot.get(backoffRepo).ok, true);
});

test('unmigrated_notes reports counts without note text and skips off-limits slugs/paths', async () => {
  const base = await tempDir();
  const fx = await createHealthyFixture(base);

  // Create an off-limits slug under claudeDir/projects that must never be read or counted.
  const offLimitsNoteDir = join(fx.claudeDir, 'projects', '-Users-vault-secret-project', 'memory');
  await mkdir(offLimitsNoteDir, { recursive: true });
  await writeFile(join(offLimitsNoteDir, 'MEMORY.md'), '# Secret note content DO NOT LEAK\n', 'utf8');

  const dryRunReport = await runClaudeDoctor({
    root: fx.projectRoot,
    env: fx.env,
    home: fx.home,
    claudeDir: fx.claudeDir,
    settingsPath: fx.settingsPath,
    now: fx.now,
    hookStatusFn: fx.hookStatusFn,
    scheduleStatusFn: fx.scheduleStatusFn,
    importClaudeAutoFn: async () => ({
      ok: true,
      totals: { projects_scanned: 1, imported_notes: 2, errors: 0, off_limits: 1 },
      projects: [
        { slug: '-tmp-demo', repo_root: fx.projectRoot, status: 'imported', imported_notes: 2 },
        { slug: '-Users-vault-secret-project', repo_root: null, status: 'off_limits', imported_notes: 0 },
      ],
    }),
  });

  assert.equal(dryRunReport.checks.unmigrated_notes.ok, false);
  assert.equal(dryRunReport.checks.unmigrated_notes.total_notes, 2);
  assert.deepEqual(dryRunReport.checks.unmigrated_notes.pending, [
    { slug: '-tmp-demo', repo_root: fx.projectRoot, unmigrated_notes: 2 },
  ]);

  // Also test with the real importClaudeAuto against only the off-limits directory.
  const realOffLimitsReport = await runClaudeDoctor({
    root: fx.projectRoot,
    env: fx.env,
    home: fx.home,
    claudeDir: fx.claudeDir,
    settingsPath: fx.settingsPath,
    now: fx.now,
    hookStatusFn: fx.hookStatusFn,
    scheduleStatusFn: fx.scheduleStatusFn,
  });
  assert.equal(realOffLimitsReport.checks.unmigrated_notes.ok, true);
  assert.doesNotMatch(JSON.stringify(realOffLimitsReport), /DO NOT LEAK/);
});

test('global_files flags non-AW agents/rules, outside-.agents symlinks, and project path leaks while ignoring backups and benign dirs', async () => {
  const base = await tempDir();
  const fx = await createHealthyFixture(base);
  const externalRepo = join(base, 'external-project');
  await mkdir(externalRepo, { recursive: true });
  await writeFile(join(externalRepo, 'agent.md'), '# External\n', 'utf8');

  // Backup file (not .md) must be ignored.
  await writeFile(join(fx.claudeDir, 'agents', 'advisor.md.bak'), 'old backup', 'utf8');
  // Non-AW agent
  await writeFile(join(fx.claudeDir, 'agents', 'custom-agent.md'), '# Custom\n', 'utf8');
  // Non-AW rule
  await mkdir(join(fx.claudeDir, 'rules', 'nested'), { recursive: true });
  await writeFile(join(fx.claudeDir, 'rules', 'nested', 'custom-rule.md'), '# Rule\n', 'utf8');
  // Symlink pointing outside .agents/
  await symlink(join(externalRepo, 'agent.md'), join(fx.claudeDir, 'agents', 'scout.md').replace('scout.md', 'leaked-link.md'));
  // CLAUDE.md with project leak and benign/placeholder paths
  await writeFile(
    join(fx.claudeDir, 'CLAUDE.md'),
    [
      '# Global',
      'Benign: ~/.agents/global/rules.md ~/.codex/config.toml ~/.mnema/projects.json ~/.aw-memory/projects.json ~/.gemini/settings.json ~/.cursor/hooks.json ~/.config/tool',
      'Placeholder: /Users/<user>/workspace/app and ~/path/to/repo',
      'Leak: /Users/devuser/Desktop/my-app/src',
      'Leak2: ~/projects/secret-app',
    ].join('\n'),
    'utf8',
  );

  const report = await runClaudeDoctor({
    root: fx.projectRoot,
    env: fx.env,
    home: fx.home,
    claudeDir: fx.claudeDir,
    settingsPath: fx.settingsPath,
    now: fx.now,
    hookStatusFn: fx.hookStatusFn,
    scheduleStatusFn: fx.scheduleStatusFn,
    importClaudeAutoFn: fx.importClaudeAutoFn,
  });

  assert.equal(report.checks.global_files.ok, false);
  const findings = report.checks.global_files.findings;
  const { notices } = report.checks.global_files;
  assert.ok(notices.some((f) => f.kind === 'non_aw_agent' && f.file === 'agents/custom-agent.md'));
  assert.ok(!findings.some((f) => f.file.endsWith('.bak')));
  assert.ok(notices.some((f) => f.kind === 'non_aw_rule' && f.file === 'rules/nested/custom-rule.md'));
  assert.ok(findings.some((f) => f.kind === 'symlink_outside_agents' && f.file === 'agents/leaked-link.md'));
  const pathLeaks = findings.filter((f) => f.kind === 'project_path_leak');
  assert.equal(pathLeaks.length, 2);
  assert.ok(pathLeaks.some((f) => f.path.includes('/Users/devuser/Desktop/my-app/src')));
  assert.ok(pathLeaks.some((f) => f.path.includes('~/projects/secret-app')));
});

test('hook_errors reads recent hook.log errors and transcript hook_non_blocking_error while skipping off-limits and old entries', async () => {
  const base = await tempDir();
  const fx = await createHealthyFixture(base);
  const recentIso = new Date(fx.now.getTime() - 2 * 3_600_000).toISOString();
  const oldIso = new Date(fx.now.getTime() - 10 * 86_400_000).toISOString();

  await writeFile(
    join(fx.projectRoot, '.mnema', 'cache', 'hook.log'),
    [
      `${oldIso} pre-tool-use error old error should be ignored`,
      `${recentIso} stop warn warning should be ignored`,
      `${recentIso} session-start error recent hook failure`,
    ].join('\n') + '\n',
    'utf8',
  );

  // Off-limits transcript that must be skipped even though recent.
  const offLimitsSlugDir = join(fx.claudeDir, 'projects', encodeClaudeProjectSlug('/Users/vault/private'));
  await mkdir(offLimitsSlugDir, { recursive: true });
  await writeFile(
    join(offLimitsSlugDir, 'session.jsonl'),
    `${JSON.stringify({ type: 'system', subtype: 'hook_non_blocking_error', command: 'mnema hook stop', error: 'OFFLIMITS_ERROR', timestamp: recentIso })}\n`,
    'utf8',
  );

  // Normal project transcript with one matching memory hook error, one unrelated hook error, one old error, and private prompt text.
  const normalSlugDir = join(fx.claudeDir, 'projects', encodeClaudeProjectSlug(fx.projectRoot));
  await mkdir(normalSlugDir, { recursive: true });
  await writeFile(
    join(normalSlugDir, 'session.jsonl'),
    [
      JSON.stringify({ type: 'user', message: { content: 'PRIVATE USER PROMPT DO NOT OUTPUT' }, timestamp: recentIso }),
      JSON.stringify({ type: 'system', subtype: 'hook_non_blocking_error', command: 'echo custom-unrelated-hook', error: 'unrelated', timestamp: recentIso }),
      JSON.stringify({ type: 'system', subtype: 'hook_non_blocking_error', command: 'aw-memory hook pre-tool-use', error: 'old transcript error', timestamp: oldIso }),
      JSON.stringify({ type: 'system', subtype: 'hook_non_blocking_error', command: 'aw-memory hook stop', error: 'non-blocking failure', timestamp: recentIso }),
    ].join('\n') + '\n',
    'utf8',
  );

  const report = await runClaudeDoctor({
    root: fx.projectRoot,
    env: fx.env,
    home: fx.home,
    claudeDir: fx.claudeDir,
    settingsPath: fx.settingsPath,
    now: fx.now,
    hookStatusFn: fx.hookStatusFn,
    scheduleStatusFn: fx.scheduleStatusFn,
    importClaudeAutoFn: fx.importClaudeAutoFn,
  });

  assert.equal(report.checks.hook_errors.ok, false);
  assert.equal(report.checks.hook_errors.hook_log_errors.length, 1);
  assert.equal(report.checks.hook_errors.hook_log_errors[0].event, 'session-start');
  assert.equal(report.checks.hook_errors.transcript_errors.length, 1);
  assert.match(report.checks.hook_errors.transcript_errors[0].error, /non-blocking failure/);
  const serialized = JSON.stringify(report);
  assert.doesNotMatch(serialized, /PRIVATE USER PROMPT DO NOT OUTPUT/);
  assert.doesNotMatch(serialized, /OFFLIMITS_ERROR/);
});

test('runClaudeDoctor honors AW store layout (MNEMA_STORE_DIR=.aw/memory) and MNEMA_CLI_NAME=aw-memory', async () => {
  const base = await tempDir();
  const fx = await createHealthyFixture(base, { storeDir: '.aw/memory' });
  const awEnv = {
    ...fx.env,
    MNEMA_STORE_DIR: '.aw/memory',
    MNEMA_CLI_NAME: 'aw-memory',
  };

  const report = await runClaudeDoctor({
    root: fx.projectRoot,
    env: awEnv,
    home: fx.home,
    claudeDir: fx.claudeDir,
    settingsPath: fx.settingsPath,
    now: fx.now,
    hookStatusFn: fx.hookStatusFn,
    scheduleStatusFn: fx.scheduleStatusFn,
    importClaudeAutoFn: fx.importClaudeAutoFn,
  });

  assert.equal(report.healthy, true, JSON.stringify(report.issues));
  assert.equal(report.checks.scheduler.ok, true);
  assert.equal(report.checks.hook_errors.ok, true);

  // Break scheduler to verify cliName(env) appears in remediation issue.
  const badReport = await runClaudeDoctor({
    root: fx.projectRoot,
    env: awEnv,
    home: fx.home,
    claudeDir: fx.claudeDir,
    settingsPath: fx.settingsPath,
    now: fx.now,
    hookStatusFn: fx.hookStatusFn,
    scheduleStatusFn: async () => ({ ok: true, installed: false, schedulers: [], projects: [] }),
    importClaudeAutoFn: fx.importClaudeAutoFn,
  });
  assert.equal(badReport.checks.scheduler.ok, false);
  assert.ok(badReport.issues.some((i) => i.message.includes('aw-memory schedule install')));
});

test('CLI: mnema doctor --harness claude (--json and text) and rejects unknown harness', async () => {
  const base = await tempDir();
  const fx = await createHealthyFixture(base);
  const emptyCwd = join(base, 'no-store-cwd');
  await mkdir(emptyCwd, { recursive: true });

  // Run outside any .mnema directory with MNEMA_HOME pointing to empty home so scheduleStatus stays isolated.
  const cliEnv = {
    HOME: fx.home,
    MNEMA_HOME: join(base, 'mnema-home'),
    MNEMA_USER_SETTINGS: fx.settingsPath,
  };

  const jsonRes = await runCli(['doctor', '--harness', 'claude', '--claude-dir', fx.claudeDir, '--json'], {
    cwd: emptyCwd,
    env: cliEnv,
  });
  assert.equal(jsonRes.code, 0, jsonRes.stderr);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.equal(parsed.harness, 'claude');
  assert.equal(parsed.summary.total, 7);

  const textRes = await runCli(['doctor', '--harness', 'claude', '--claude-dir', fx.claudeDir], {
    cwd: emptyCwd,
    env: cliEnv,
  });
  assert.equal(textRes.code, 0, textRes.stderr);
  assert.match(textRes.stdout, /Harness doctor \(claude\)/);

  const badRes = await runCli(['doctor', '--harness', 'invalid'], { cwd: emptyCwd, env: cliEnv });
  assert.notEqual(badRes.code, 0);
  assert.match(badRes.stderr, /Unsupported harness/i);

  const emptyHarnessRes = await runCli(['doctor', '--harness', ''], { cwd: emptyCwd, env: cliEnv });
  assert.notEqual(emptyHarnessRes.code, 0);
  assert.match(emptyHarnessRes.stderr, /--harness requires a value/i);

  const helpRes = await runCli(['doctor', '--help'], { cwd: emptyCwd, env: cliEnv });
  assert.equal(helpRes.code, 0);
  assert.match(helpRes.stdout, /--harness claude/);
});

test('off-limits guards skip symlinked CLAUDE.md/rules, -utm slugs, and transcript entry.cwd without reading', async () => {
  const base = await tempDir();
  const fx = await createHealthyFixture(base);

  // Off-limits temp target simulating tor_vm/shared and MyVM.utm
  const offLimitsDir = join(base, 'tor_vm', 'shared');
  const offLimitsRulesDir = join(base, 'VMs', 'MyVM.utm', 'rules');
  await mkdir(offLimitsDir, { recursive: true });
  await mkdir(offLimitsRulesDir, { recursive: true });
  await writeFile(join(offLimitsDir, 'secret-claude.md'), '/Users/devuser/Desktop/should-never-read\n', 'utf8');
  await writeFile(join(offLimitsRulesDir, 'aw-secret.md'), '/Users/devuser/Desktop/should-never-read-rule\n', 'utf8');

  // Replace CLAUDE.md with symlink to off-limits file, and symlink rules/nested-offlimits -> MyVM.utm/rules
  const { rm } = await import('node:fs/promises');
  await rm(join(fx.claudeDir, 'CLAUDE.md'));
  await symlink(join(offLimitsDir, 'secret-claude.md'), join(fx.claudeDir, 'CLAUDE.md'));
  await symlink(offLimitsRulesDir, join(fx.claudeDir, 'rules', 'offlimits-sub'));

  // Encoded *.utm slug in claudeDir/projects
  assert.equal(isOffLimitsSlug('-Users-a-VMs-MyVM-utm'), true);
  const utmSlugDir = join(fx.claudeDir, 'projects', '-Users-a-VMs-MyVM-utm');
  await mkdir(join(utmSlugDir, 'memory'), { recursive: true });
  await writeFile(join(utmSlugDir, 'memory', 'MEMORY.md'), '# UTM_SECRET_NOTE\n', 'utf8');
  await writeFile(
    join(utmSlugDir, 'session.jsonl'),
    `${JSON.stringify({ type: 'system', subtype: 'hook_non_blocking_error', command: 'mnema hook stop', error: 'UTM_HOOK_ERR', timestamp: fx.now.toISOString() })}\n`,
    'utf8',
  );

  // Normal slug whose JSONL contains entry.cwd pointing into off-limits path
  const normalSlugDir = join(fx.claudeDir, 'projects', '-tmp-normal-proj');
  await mkdir(normalSlugDir, { recursive: true });
  await writeFile(
    join(normalSlugDir, 'session.jsonl'),
    [
      JSON.stringify({ type: 'user', cwd: join(base, 'tor_vm', 'shared'), timestamp: fx.now.toISOString() }),
      JSON.stringify({ type: 'system', subtype: 'hook_non_blocking_error', command: 'mnema hook stop', error: 'SHOULD_SKIP_CWD', timestamp: fx.now.toISOString() }),
    ].join('\n') + '\n',
    'utf8',
  );

  const report = await runClaudeDoctor({
    root: fx.projectRoot,
    env: fx.env,
    home: fx.home,
    claudeDir: fx.claudeDir,
    settingsPath: fx.settingsPath,
    now: fx.now,
    hookStatusFn: fx.hookStatusFn,
    scheduleStatusFn: fx.scheduleStatusFn,
  });

  assert.equal(report.checks.global_files.ok, false);
  assert.ok(report.checks.global_files.findings.some((f) => f.kind === 'symlink_off_limits' && f.file === 'CLAUDE.md'));
  assert.ok(report.checks.global_files.findings.some((f) => f.kind === 'symlink_off_limits' && f.file === 'rules/offlimits-sub'));
  assert.equal(report.checks.unmigrated_notes.ok, true);
  assert.equal(report.checks.hook_errors.ok, true);

  const serialized = JSON.stringify(report);
  assert.doesNotMatch(serialized, /should-never-read/);
  assert.doesNotMatch(serialized, /UTM_SECRET_NOTE/);
  assert.doesNotMatch(serialized, /UTM_HOOK_ERR/);
  assert.doesNotMatch(serialized, /SHOULD_SKIP_CWD/);
});

test('MNEMA_HOME !== HOME isolation and custom settingsPath forwarding to hookStatus', async () => {
  const base = await tempDir();
  const fx = await createHealthyFixture(base);
  const altMnemaHome = join(base, 'alt-mnema-home');
  await mkdir(altMnemaHome, { recursive: true });

  let seenScheduleContext = null;
  let seenHookEnv = null;
  let seenHookHome = 'UNSET';

  const envWithoutHomeOverride = {
    ...fx.env,
    MNEMA_HOME: altMnemaHome,
  };
  delete envWithoutHomeOverride.MNEMA_USER_SETTINGS;

  const report = await runClaudeDoctor({
    root: fx.projectRoot,
    env: envWithoutHomeOverride,
    claudeDir: fx.claudeDir,
    settingsPath: fx.settingsPath,
    now: fx.now,
    hookStatusFn: async (_root, opts) => {
      seenHookEnv = opts.env;
      seenHookHome = opts.home;
      return fx.hookStatusFn();
    },
    scheduleStatusFn: async (_root, opts) => {
      seenScheduleContext = opts.context;
      return fx.scheduleStatusFn();
    },
    importClaudeAutoFn: fx.importClaudeAutoFn,
  });

  assert.equal(report.healthy, true, JSON.stringify(report.issues));
  assert.equal(seenScheduleContext.home, undefined);
  assert.equal(seenScheduleContext.env.MNEMA_HOME, altMnemaHome);
  assert.equal(seenHookHome, undefined);
  assert.equal(seenHookEnv.MNEMA_USER_SETTINGS, fx.settingsPath);
  assert.equal(seenHookEnv.AW_USER_SETTINGS, fx.settingsPath);
});

test('wrapped attachment/data hook errors, empty-store hook.log, mixed .aw/memory/.mnema projects, and word-boundary cmdName', async () => {
  const base = await tempDir();
  const fx = await createHealthyFixture(base);

  // Empty store at root that still has cache/hook.log error
  const emptyRoot = join(base, 'empty-root');
  await createMemoryStore(emptyRoot, {
    eventsContent: '',
    hookLog: `${new Date(fx.now.getTime() - 1000).toISOString()} pre-tool-use error empty store error\n`,
  });

  // Mixed registered projects: one .aw/memory, one .mnema
  const awRepo = join(base, 'aw-repo');
  await createMemoryStore(awRepo, {
    storeDir: '.aw/memory',
    upkeepLast: { schema: 'mnema.upkeep-run.v1', finished_at: new Date(fx.now.getTime() - 3600_000).toISOString(), status: 'ok' },
  });
  const mnemaRepo = join(base, 'mnema-repo');
  await createMemoryStore(mnemaRepo, {
    storeDir: '.mnema',
    upkeepLast: { schema: 'mnema.upkeep-run.v1', finished_at: new Date(fx.now.getTime() - 3600_000).toISOString(), status: 'ok' },
  });

  // Transcript with attachment-wrapped and data-wrapped errors, plus unrelated hook mentioning substring "aw" inside "awesome"
  const slugDir = join(fx.claudeDir, 'projects', encodeClaudeProjectSlug(emptyRoot));
  await mkdir(slugDir, { recursive: true });
  const recentIso = new Date(fx.now.getTime() - 2000).toISOString();
  await writeFile(
    join(slugDir, 'session.jsonl'),
    [
      JSON.stringify({ type: 'attachment', attachment: { type: 'hook_non_blocking_error', hookName: 'Stop', command: 'aw hook stop', error: 'attachment failure' }, timestamp: recentIso }),
      JSON.stringify({ type: 'progress', data: { type: 'hook_non_blocking_error', hookName: 'SessionStart', command: 'mnema hook session-start', error: 'data failure' }, timestamp: recentIso }),
      JSON.stringify({ type: 'attachment', attachment: { type: 'hook_non_blocking_error', hookName: 'Other', command: 'awesome-linter --check', error: 'unrelated substring' }, timestamp: recentIso }),
    ].join('\n') + '\n',
    'utf8',
  );

  const report = await runClaudeDoctor({
    root: emptyRoot,
    env: { ...fx.env, MNEMA_CLI_NAME: 'aw' },
    home: fx.home,
    claudeDir: fx.claudeDir,
    settingsPath: fx.settingsPath,
    now: fx.now,
    hookStatusFn: fx.hookStatusFn,
    scheduleStatusFn: async () => ({
      ok: true,
      installed: true,
      bin_exists: true,
      schedulers: [{ scheduler: 'launchd', installed: true, loaded: true }],
      projects: [
        { root: awRepo, registered_at: new Date(fx.now.getTime() - 48 * 3600_000).toISOString() },
        { root: mnemaRepo, registered_at: new Date(fx.now.getTime() - 48 * 3600_000).toISOString() },
      ],
    }),
    importClaudeAutoFn: fx.importClaudeAutoFn,
  });

  assert.equal(report.checks.scheduler.ok, true, JSON.stringify(report.checks.scheduler));
  assert.equal(report.checks.scheduler.projects.length, 2);
  assert.equal(report.checks.hook_errors.ok, false);
  assert.equal(report.checks.hook_errors.hook_log_errors.length, 1);
  assert.match(report.checks.hook_errors.hook_log_errors[0].message, /empty store error/);
  assert.equal(report.checks.hook_errors.transcript_errors.length, 2);
  assert.ok(report.checks.hook_errors.transcript_errors.some((e) => e.error === 'attachment failure'));
  assert.ok(report.checks.hook_errors.transcript_errors.some((e) => e.error === 'data failure'));
});

test('extractHookScriptTargets detects f="${VAR:-<path>}" hooks and AW_HOME/AW_USER_SETTINGS resolve claudeDir', async (t) => {
  const base = await tempDir('mnema-doctor-aw-env-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const fx = await createHealthyFixture(base);
  const awHome = join(base, 'aw-home');
  const awClaudeDir = join(awHome, '.claude');
  const awSettingsPath = join(awClaudeDir, 'settings.json');
  await mkdir(awClaudeDir, { recursive: true });
  await mkdir(join(awClaudeDir, 'agents'), { recursive: true });
  await mkdir(join(awClaudeDir, 'rules'), { recursive: true });
  await writeFile(join(awClaudeDir, 'CLAUDE.md'), '# Global\n', 'utf8');
  await writeFile(join(awClaudeDir, 'agents', 'custom-project.md'), '# Leak agent\n', 'utf8');

  const missingHook = join(base, 'missing-aw-health-hook.mjs');
  const settingsDoc = JSON.parse(await readFile(fx.settingsPath, 'utf8'));
  settingsDoc.hooks.SessionStart.push({
    hooks: [{ type: 'command', command: `f="\${AW_HEALTH_HOOK:-${missingHook}}"; [ -f "$f" ] || exit 0; exec node "$f"`, timeout: 5 }],
  });
  await writeFile(awSettingsPath, `${JSON.stringify(settingsDoc, null, 2)}\n`, 'utf8');

  let seenHookEnv = null;
  const report = await runClaudeDoctor({
    root: fx.projectRoot,
    env: { HOME: fx.home, AW_HOME: awHome, AW_USER_SETTINGS: awSettingsPath, MNEMA_DISCOVERY: 'off' },
    now: fx.now,
    hookStatusFn: async (root, opts) => {
      seenHookEnv = opts.env;
      return fx.hookStatusFn(root, opts);
    },
    scheduleStatusFn: fx.scheduleStatusFn,
    importClaudeAutoFn: async ({ claudeDir: dir }) => ({
      ok: true,
      claude_dir: dir,
      totals: { projects_scanned: 0, imported_notes: 0, off_limits: 0, errors: 0 },
      projects: [],
    }),
  });

  assert.equal(seenHookEnv.AW_HOME, awHome);
  assert.equal(seenHookEnv.AW_USER_SETTINGS, awSettingsPath);
  assert.equal(report.checks.global_files.claude_dir, awClaudeDir);
  assert.equal(report.checks.hooks.ok, false);
  assert.ok(report.checks.hooks.broken_targets.some((t) => t.path === missingHook && t.reason === 'missing'));
  assert.ok(report.checks.global_files.notices.some((f) => f.kind === 'non_aw_agent' && f.file === 'agents/custom-project.md'));
});

async function createCodexFixture(base, { now = new Date('2026-12-13T12:00:00Z'), storeDir = '.mnema', cliName = 'mnema', withRtk = false } = {}) {
  const home = join(base, 'home');
  const codexDir = join(home, '.codex');
  const agentsDir = join(codexDir, 'agents');
  const sharedAgentsDir = join(home, '.agents');
  const projectRoot = join(base, 'repo');
  const binScript = join(base, 'bin', 'mnema.mjs');
  const rtkBinDir = join(base, 'rtk-bin');
  const rtkBin = join(rtkBinDir, process.platform === 'win32' ? 'rtk.exe' : 'rtk');

  await mkdir(agentsDir, { recursive: true });
  await mkdir(join(sharedAgentsDir, 'skills'), { recursive: true });
  await mkdir(join(sharedAgentsDir, 'references'), { recursive: true });
  await mkdir(dirname(binScript), { recursive: true });
  await writeFile(binScript, '#!/usr/bin/env node\n', 'utf8');

  if (withRtk) {
    await mkdir(rtkBinDir, { recursive: true });
    await writeFile(rtkBin, '#!/bin/sh\nexit 0\n', 'utf8');
    if (process.platform !== 'win32') await chmod(rtkBin, 0o755);
  }

  await createMemoryStore(projectRoot, {
    storeDir,
    upkeepLast: {
      schema: 'mnema.upkeep-run.v1',
      finished_at: new Date(now.getTime() - 2 * 3_600_000).toISOString(),
      status: 'ok',
    },
    hookLog: `${new Date(now.getTime() - 3_600_000).toISOString()} session-start info ok\n`,
  });

  const settingsPath = join(codexDir, 'hooks.json');
  await applyUserHooks({ action: 'install', target: 'codex', settingsPath, bin: binScript, env: process.env, home });
  if (withRtk) {
    const parsed = JSON.parse(await readFile(settingsPath, 'utf8'));
    parsed.hooks.PreToolUse.push({
      matcher: 'Bash',
      hooks: [{ type: 'command', command: `"${rtkBin}" hook codex`, timeout: 5 }],
    });
    await writeFile(settingsPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
  }

  await writeFile(join(codexDir, 'AGENTS.md'), '# Global Codex rules\nSee ~/.agents/global/AGENTS.md.\n', 'utf8');
  for (const role of ['advisor', 'implementer', 'runner', 'scout']) {
    await writeFile(join(agentsDir, `${role}.toml`), `name = "${role}"\nsandbox_mode = "read-only"\n`, 'utf8');
  }

  const env = {
    ...process.env,
    HOME: home,
    CODEX_HOME: codexDir,
    MNEMA_DISCOVERY: 'off',
    PATH: withRtk ? `${rtkBinDir}:${process.env.PATH ?? ''}` : '/usr/bin:/bin',
    ...(storeDir === '.aw/memory' ? { MNEMA_STORE_DIR: '.aw/memory' } : {}),
    ...(cliName !== 'mnema' ? { MNEMA_CLI_NAME: cliName } : {}),
  };

  const scheduleStatusFn = async () => ({
    ok: true,
    installed: true,
    bin: binScript,
    bin_exists: true,
    schedulers: [{ scheduler: 'launchd', installed: true, loaded: true }],
    projects: [{ root: projectRoot, registered_at: new Date(now.getTime() - 48 * 3_600_000).toISOString() }],
  });

  return { home, codexDir, settingsPath, projectRoot, binScript, rtkBin, env, now, scheduleStatusFn };
}

async function createAntigravityFixture(base, { now = new Date('2026-12-13T12:00:00Z'), storeDir = '.mnema', cliName = 'mnema', withRtk = false } = {}) {
  const home = join(base, 'home');
  const antigravityDir = join(home, '.gemini', 'config');
  const agentsDir = join(antigravityDir, 'agents');
  const rulesDir = join(antigravityDir, 'rules');
  const sharedAgents = join(home, '.agents');
  const sharedSkills = join(sharedAgents, 'skills');
  const sharedRefs = join(sharedAgents, 'references');
  const sharedRules = join(sharedAgents, 'antigravity-rules');
  const projectRoot = join(base, 'repo');
  const binScript = join(base, 'bin', 'mnema.mjs');
  const rtkBinDir = join(base, 'rtk-bin');
  const rtkBin = join(rtkBinDir, process.platform === 'win32' ? 'rtk.exe' : 'rtk');

  await mkdir(agentsDir, { recursive: true });
  await mkdir(rulesDir, { recursive: true });
  await mkdir(sharedSkills, { recursive: true });
  await mkdir(sharedRefs, { recursive: true });
  await mkdir(sharedRules, { recursive: true });
  await mkdir(dirname(binScript), { recursive: true });
  await writeFile(binScript, '#!/usr/bin/env node\n', 'utf8');

  if (withRtk) {
    await mkdir(rtkBinDir, { recursive: true });
    await writeFile(rtkBin, '#!/bin/sh\nexit 0\n', 'utf8');
    if (process.platform !== 'win32') await chmod(rtkBin, 0o755);
  }

  await createMemoryStore(projectRoot, {
    storeDir,
    upkeepLast: {
      schema: 'mnema.upkeep-run.v1',
      finished_at: new Date(now.getTime() - 2 * 3_600_000).toISOString(),
      status: 'ok',
    },
    hookLog: `${new Date(now.getTime() - 3_600_000).toISOString()} session-start info ok\n`,
  });

  const settingsPath = join(antigravityDir, 'hooks.json');
  await applyUserHooks({ action: 'install', target: 'antigravity', settingsPath, bin: binScript, env: process.env, home });
  if (withRtk) {
    const parsed = JSON.parse(await readFile(settingsPath, 'utf8'));
    parsed['aw-rtk'] = {
      PreToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: `"${rtkBin}" hook antigravity`, timeout: 5 }] }],
    };
    await writeFile(settingsPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
  }

  await writeFile(join(antigravityDir, 'AGENTS.md'), '# Global Gemini rules\nSee ~/.agents/references/guide.md.\n', 'utf8');
  for (const name of ['advisor.md', 'implementer.md', 'runner.md', 'scout.md']) {
    await writeFile(join(agentsDir, name), `# ${name}\n`, 'utf8');
  }
  await writeFile(join(sharedRules, 'aw-core.md'), '# AW rule\n', 'utf8');
  await symlink(join(sharedRules, 'aw-core.md'), join(rulesDir, 'aw-core.md'));
  await symlink(sharedRefs, join(antigravityDir, 'references'));
  await writeFile(join(antigravityDir, 'skills.json'), `${JSON.stringify({ entries: [{ path: sharedSkills }] }, null, 2)}\n`, 'utf8');

  const env = {
    ...process.env,
    HOME: home,
    GEMINI_CONFIG_DIR: antigravityDir,
    MNEMA_DISCOVERY: 'off',
    PATH: withRtk ? `${rtkBinDir}:${process.env.PATH ?? ''}` : '/usr/bin:/bin',
    ...(storeDir === '.aw/memory' ? { MNEMA_STORE_DIR: '.aw/memory' } : {}),
    ...(cliName !== 'mnema' ? { MNEMA_CLI_NAME: cliName } : {}),
  };

  const scheduleStatusFn = async () => ({
    ok: true,
    installed: true,
    bin: binScript,
    bin_exists: true,
    schedulers: [{ scheduler: 'launchd', installed: true, loaded: true }],
    projects: [{ root: projectRoot, registered_at: new Date(now.getTime() - 48 * 3_600_000).toISOString() }],
  });

  return { home, antigravityDir, settingsPath, projectRoot, binScript, rtkBin, env, now, scheduleStatusFn };
}

test('runCodexDoctor and runAntigravityDoctor pass on healthy standalone and aw-memory fixtures (with and without rtk)', async (t) => {
  for (const cfg of [
    { storeDir: '.mnema', cliName: 'mnema', withRtk: false },
    { storeDir: '.aw/memory', cliName: 'aw-memory', withRtk: true },
  ]) {
    const base = await tempDir('mnema-doctor-codex-ok-');
    t.after(() => rm(base, { recursive: true, force: true }));
    const cx = await createCodexFixture(base, cfg);
    const codexReport = await runHarnessDoctor({
      harness: 'codex',
      root: cx.projectRoot,
      env: cx.env,
      home: cx.home,
      now: cx.now,
      scheduleStatusFn: cx.scheduleStatusFn,
    });
    assert.equal(codexReport.harness, 'codex');
    assert.equal(codexReport.healthy, true, JSON.stringify(codexReport.issues));
    assert.deepEqual(Object.keys(codexReport.checks), ['hooks', 'rtk', 'scheduler', 'global_files', 'hook_errors']);
    assert.equal(codexReport.summary.total, 5);
    assert.equal(codexReport.summary.passed, 5);
    assert.equal(codexReport.checks.rtk.rtk_available, cfg.withRtk);
    const codexText = renderHarnessDoctorText(codexReport);
    assert.match(codexText, /Harness doctor \(codex\): healthy \(5\/5 checks passed\)/);
    assert.match(codexText, /\[pass\] rtk:/);

    const base2 = await tempDir('mnema-doctor-agy-ok-');
    t.after(() => rm(base2, { recursive: true, force: true }));
    const agy = await createAntigravityFixture(base2, cfg);
    const agyReport = await runHarnessDoctor({
      harness: 'antigravity',
      root: agy.projectRoot,
      env: agy.env,
      home: agy.home,
      now: agy.now,
      scheduleStatusFn: agy.scheduleStatusFn,
    });
    assert.equal(agyReport.harness, 'antigravity');
    assert.equal(agyReport.healthy, true, JSON.stringify(agyReport.issues));
    assert.deepEqual(Object.keys(agyReport.checks), ['hooks', 'rtk', 'scheduler', 'global_files', 'hook_errors']);
    assert.equal(agyReport.summary.total, 5);
    assert.equal(agyReport.summary.passed, 5);
    assert.equal(agyReport.checks.rtk.rtk_available, cfg.withRtk);
    const agyText = renderHarnessDoctorText(agyReport);
    assert.match(agyText, /Harness doctor \(antigravity\): healthy \(5\/5 checks passed\)/);
    assert.match(agyText, /\[pass\] rtk:/);
  }
});

test('runCodexDoctor detects missing/broken hooks, missing RTK hook, Cellar Node path, broken/leaked global files, off-limits symlinks, and hook.log errors', async (t) => {
  const base = await tempDir('mnema-doctor-codex-fail-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const cx = await createCodexFixture(base, { storeDir: '.aw/memory', cliName: 'aw-memory', withRtk: true });

  // Break hooks: remove Stop, add broken script, and inject Cellar node path in PreToolUse
  const settings = JSON.parse(await readFile(cx.settingsPath, 'utf8'));
  delete settings.hooks.Stop;
  // Remove RTK hook even though rtk is on PATH
  settings.hooks.PreToolUse = settings.hooks.PreToolUse.filter((g) => !JSON.stringify(g).includes('rtk'));
  settings.hooks.PreToolUse.push({
    hooks: [{ type: 'command', command: `'/opt/homebrew/Cellar/node/26.15.0/bin/node' '${join(base, 'missing-codex-hook.mjs')}'` }],
  });
  await writeFile(cx.settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');

  // Break global files: project path leak in advisor.toml, missing scout.toml, off-limits symlink in AGENTS.md, broken ~/.agents/skills symlink
  await writeFile(join(cx.codexDir, 'agents', 'advisor.toml'), 'prompt = "Read /Users/devuser/Desktop/secret/file.md"\n', 'utf8');
  await rm(join(cx.codexDir, 'agents', 'scout.toml'));
  const offLimits = join(base, 'tor_vm', 'shared');
  await mkdir(offLimits, { recursive: true });
  await writeFile(join(offLimits, 'AGENTS.md'), '/Users/devuser/Desktop/OFFLIMITS_CODEX_SECRET\n', 'utf8');
  await rm(join(cx.codexDir, 'AGENTS.md'));
  await symlink(join(offLimits, 'AGENTS.md'), join(cx.codexDir, 'AGENTS.md'));
  await rm(join(cx.home, '.agents', 'skills'), { recursive: true, force: true });
  await symlink(join(base, 'missing-skills-target'), join(cx.home, '.agents', 'skills'));

  // Add hook.log error
  await writeFile(
    join(cx.projectRoot, '.aw', 'memory', 'cache', 'hook.log'),
    `${new Date(cx.now.getTime() - 1000).toISOString()} pre-tool-use error codex hook failed\n`,
    'utf8',
  );

  const report = await runCodexDoctor({
    root: cx.projectRoot,
    env: cx.env,
    home: cx.home,
    now: cx.now,
    scheduleStatusFn: cx.scheduleStatusFn,
  });

  assert.equal(report.healthy, false);
  assert.equal(report.checks.hooks.ok, false);
  assert.ok(report.checks.hooks.missing.includes('Stop'));
  assert.ok(report.checks.hooks.broken_targets.some((item) => item.path.endsWith('missing-codex-hook.mjs')));
  assert.ok(report.checks.hooks.cellar_node_paths.some((item) => item.path.includes('/Cellar/node/26.15.0/')));
  assert.ok(report.checks.hooks.problems.some((msg) => /stableNodePath|installer|hooks install/i.test(msg)));

  assert.equal(report.checks.rtk.ok, false);
  assert.equal(report.checks.rtk.rtk_available, true);
  assert.equal(report.checks.rtk.hook_configured, false);

  assert.equal(report.checks.global_files.ok, false);
  assert.ok(report.checks.global_files.findings.some((f) => f.kind === 'project_path_leak' && f.file === 'agents/advisor.toml'));
  assert.ok(report.checks.global_files.findings.some((f) => f.kind === 'missing_global_file' && f.file === 'agents/scout.toml'));
  assert.ok(report.checks.global_files.findings.some((f) => f.kind === 'symlink_off_limits' && f.file === 'AGENTS.md'));
  assert.ok(report.checks.global_files.findings.some((f) => f.kind === 'broken_symlink' && f.file === '.agents/skills'));
  assert.doesNotMatch(JSON.stringify(report), /OFFLIMITS_CODEX_SECRET/);

  assert.equal(report.checks.hook_errors.ok, false);
  assert.equal(report.checks.hook_errors.hook_log_errors.length, 1);
  assert.equal(report.checks.hook_errors.hook_log_errors[0].message, 'unattributed legacy hook error');
  assert.equal(report.checks.hook_errors.hook_log_errors[0].harness, 'unknown');
});

test('runAntigravityDoctor detects Cellar Node paths in sibling bundles, missing/broken RTK, and invalid agents/rules/references/skills.json', async (t) => {
  const base = await tempDir('mnema-doctor-agy-fail-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const agy = await createAntigravityFixture(base, { storeDir: '.aw/memory', cliName: 'aw-memory', withRtk: false });

  // Inject Cellar Node path in aw-skill-nudge and missing RTK hook target when rtk is NOT on PATH
  const settings = JSON.parse(await readFile(agy.settingsPath, 'utf8'));
  const skillScript = join(base, 'aw-skill-nudge.mjs');
  await writeFile(skillScript, 'console.log("{}");\n', 'utf8');
  settings['aw-skill-nudge'] = {
    PostInvocation: [{ type: 'command', command: `'/opt/homebrew/Cellar/node/26.15.0/bin/node' '${skillScript}'`, timeout: 5 }],
  };
  settings['aw-rtk'] = {
    PreToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: `"${join(base, 'missing-rtk')}" hook antigravity`, timeout: 5 }] }],
  };
  await writeFile(agy.settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');

  // Corrupt agents, rules, references, and skills.json
  await writeFile(join(agy.antigravityDir, 'agents', 'custom.md'), '# Non-AW agent\n', 'utf8');
  await rm(join(agy.antigravityDir, 'agents', 'runner.md'));
  await writeFile(join(agy.antigravityDir, 'rules', 'custom-rule.md'), '# Non-AW rule\n', 'utf8');
  await rm(join(agy.antigravityDir, 'references'));
  await symlink(join(base, 'outside-refs'), join(agy.antigravityDir, 'references'));
  await writeFile(join(agy.antigravityDir, 'skills.json'), JSON.stringify({
    entries: [{ path: join(base, 'nonexistent-skills-dir') }],
  }));

  const report = await runAntigravityDoctor({
    root: agy.projectRoot,
    env: agy.env,
    home: agy.home,
    now: agy.now,
    scheduleStatusFn: agy.scheduleStatusFn,
  });

  assert.equal(report.healthy, false);
  assert.equal(report.checks.hooks.ok, false);
  assert.ok(report.checks.hooks.cellar_node_paths.some((item) => item.event === 'aw-skill-nudge.PostInvocation' && item.path.includes('/Cellar/node/26.15.0/')));

  assert.equal(report.checks.rtk.ok, false);
  assert.equal(report.checks.rtk.rtk_available, false);
  assert.ok(report.checks.rtk.broken_targets.some((item) => item.path.endsWith('missing-rtk')));

  assert.equal(report.checks.global_files.ok, false);
  assert.ok(report.checks.global_files.notices.some((f) => f.kind === 'non_aw_agent' && f.file === 'agents/custom.md'));
  assert.ok(report.checks.global_files.findings.some((f) => f.kind === 'missing_global_file' && f.file === 'agents/runner.md'));
  assert.ok(report.checks.global_files.notices.some((f) => f.kind === 'non_aw_rule' && f.file === 'rules/custom-rule.md'));
  assert.ok(report.checks.global_files.findings.some((f) => f.kind === 'symlink_outside_agents' && f.file === 'references'));
  assert.ok(report.checks.global_files.findings.some((f) => f.kind === 'broken_symlink' && f.file === 'references'));
  assert.ok(report.checks.global_files.findings.some((f) => f.kind === 'missing_skills_entry' && f.file === 'skills.json'));
});

test('CLI: mnema doctor --harness codex and --harness antigravity (--json and text)', async (t) => {
  const base = await tempDir('mnema-doctor-cli-multi-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const emptyCwd = join(base, 'no-store-cwd');
  await mkdir(emptyCwd, { recursive: true });

  const cx = await createCodexFixture(join(base, 'cx'));
  const cxEnv = { ...cx.env, MNEMA_HOME: join(base, 'mnema-home-cx') };
  const cxJson = await runCli(['doctor', '--harness', 'codex', '--json'], { cwd: emptyCwd, env: cxEnv });
  assert.equal(cxJson.code, 0, cxJson.stderr);
  const cxParsed = JSON.parse(cxJson.stdout);
  assert.equal(cxParsed.harness, 'codex');
  assert.equal(cxParsed.summary.total, 5);
  assert.equal(cxParsed.checks.hooks.ok, true);
  assert.equal(cxParsed.checks.global_files.ok, true);

  const cxText = await runCli(['doctor', '--harness', 'codex'], { cwd: emptyCwd, env: cxEnv });
  assert.equal(cxText.code, 0, cxText.stderr);
  assert.match(cxText.stdout, /Harness doctor \(codex\)/);

  const agy = await createAntigravityFixture(join(base, 'agy'));
  const agyEnv = { ...agy.env, MNEMA_HOME: join(base, 'mnema-home-agy') };
  const agyJson = await runCli(['doctor', '--harness', 'antigravity', '--json'], { cwd: emptyCwd, env: agyEnv });
  assert.equal(agyJson.code, 0, agyJson.stderr);
  const agyParsed = JSON.parse(agyJson.stdout);
  assert.equal(agyParsed.harness, 'antigravity');
  assert.equal(agyParsed.summary.total, 5);
  assert.equal(agyParsed.checks.hooks.ok, true);
  assert.equal(agyParsed.checks.global_files.ok, true);

  const agyText = await runCli(['doctor', '--harness', 'antigravity'], { cwd: emptyCwd, env: agyEnv });
  assert.equal(agyText.code, 0, agyText.stderr);
  assert.match(agyText.stdout, /Harness doctor \(antigravity\)/);

  const helpRes = await runCli(['doctor', '--help'], { cwd: emptyCwd, env: cxEnv });
  assert.equal(helpRes.code, 0);
  assert.match(helpRes.stdout, /--harness claude\|codex\|cursor\|copilot\|antigravity\|opencode/);
});

test('runCodexDoctor and runAntigravityDoctor resolve default ~/.codex/hooks.json and ~/.gemini/config/hooks.json when CODEX_HOME and GEMINI_CONFIG_DIR are unset', async (t) => {
  const base = await tempDir('mnema-doctor-defaults-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const emptyCwd = join(base, 'empty-cwd');
  await mkdir(emptyCwd, { recursive: true });

  const cx = await createCodexFixture(join(base, 'cx'));
  const cxEnv = { ...cx.env };
  delete cxEnv.CODEX_HOME;
  const cxReport = await runCodexDoctor({
    root: cx.projectRoot,
    env: cxEnv,
    now: cx.now,
    scheduleStatusFn: cx.scheduleStatusFn,
  });
  assert.equal(cxReport.healthy, true, JSON.stringify(cxReport.issues));
  assert.equal(cxReport.checks.hooks.path, join(cx.home, '.codex', 'hooks.json'));

  const cxCli = await runCli(['doctor', '--harness', 'codex', '--json'], {
    cwd: emptyCwd,
    env: { ...cxEnv, MNEMA_HOME: join(base, 'mnema-home-cx') },
  });
  assert.equal(cxCli.code, 0, cxCli.stderr);
  const cxCliJson = JSON.parse(cxCli.stdout);
  assert.equal(cxCliJson.checks.hooks.ok, true);
  assert.equal(cxCliJson.checks.hooks.path, join(cx.home, '.codex', 'hooks.json'));

  const agy = await createAntigravityFixture(join(base, 'agy'));
  const agyEnv = { ...agy.env };
  delete agyEnv.GEMINI_CONFIG_DIR;
  const agyReport = await runAntigravityDoctor({
    root: agy.projectRoot,
    env: agyEnv,
    now: agy.now,
    scheduleStatusFn: agy.scheduleStatusFn,
  });
  assert.equal(agyReport.healthy, true, JSON.stringify(agyReport.issues));
  assert.equal(agyReport.checks.hooks.path, join(agy.home, '.gemini', 'config', 'hooks.json'));

  const agyCli = await runCli(['doctor', '--harness', 'antigravity', '--json'], {
    cwd: emptyCwd,
    env: { ...agyEnv, MNEMA_HOME: join(base, 'mnema-home-agy') },
  });
  assert.equal(agyCli.code, 0, agyCli.stderr);
  const agyCliJson = JSON.parse(agyCli.stdout);
  assert.equal(agyCliJson.checks.hooks.ok, true);
  assert.equal(agyCliJson.checks.hooks.path, join(agy.home, '.gemini', 'config', 'hooks.json'));
});

test('Codex and Antigravity doctors isolate MNEMA_HOME !== HOME, preserve custom --settings filename, support AW_MEMORY_CLI_NAME, and allow guarded Windows RTK hooks', async (t) => {
  const base = await tempDir('mnema-doctor-isolation-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const emptyCwd = join(base, 'empty-cwd');
  await mkdir(emptyCwd, { recursive: true });

  // 1. MNEMA_HOME !== HOME isolation for Codex & Antigravity (including ~/.agents and ~/ skills.json expansion)
  const altMnemaHome = join(base, 'alt-mnema-home');
  await mkdir(altMnemaHome, { recursive: true });

  const cx = await createCodexFixture(join(base, 'cx'));
  const cxEnv = { ...cx.env, MNEMA_HOME: altMnemaHome };
  delete cxEnv.CODEX_HOME;
  let cxScheduleCtx = null;
  let cxHookHome = 'UNSET';
  const cxReport = await runCodexDoctor({
    root: cx.projectRoot,
    env: cxEnv,
    now: cx.now,
    hookStatusFn: async (r, opts) => {
      cxHookHome = opts.home;
      const { hookStatus } = await import('../lib/memory/hook-install.mjs');
      return hookStatus(r, opts);
    },
    scheduleStatusFn: async (_r, opts) => {
      cxScheduleCtx = opts.context;
      return cx.scheduleStatusFn();
    },
  });
  assert.equal(cxReport.healthy, true, JSON.stringify(cxReport.issues));
  assert.equal(cxScheduleCtx.home, undefined);
  assert.equal(cxScheduleCtx.env.MNEMA_HOME, altMnemaHome);
  assert.equal(cxHookHome, undefined);
  assert.equal(cxReport.checks.global_files.codex_dir, join(cx.home, '.codex'));

  const agy = await createAntigravityFixture(join(base, 'agy'));
  // Use ~/ in skills.json to verify ~ expands against HOME, not MNEMA_HOME
  await writeFile(join(agy.antigravityDir, 'skills.json'), `${JSON.stringify({ entries: [{ path: '~/.agents/skills' }] })}\n`, 'utf8');
  const agyEnv = { ...agy.env, MNEMA_HOME: altMnemaHome };
  delete agyEnv.GEMINI_CONFIG_DIR;
  let agyHookHome = 'UNSET';
  const agyReport = await runAntigravityDoctor({
    root: agy.projectRoot,
    env: agyEnv,
    now: agy.now,
    hookStatusFn: async (r, opts) => {
      agyHookHome = opts.home;
      const { hookStatus } = await import('../lib/memory/hook-install.mjs');
      return hookStatus(r, opts);
    },
    scheduleStatusFn: agy.scheduleStatusFn,
  });
  assert.equal(agyReport.healthy, true, JSON.stringify(agyReport.issues));
  assert.equal(agyHookHome, undefined);
  assert.equal(agyReport.checks.global_files.antigravity_dir, join(agy.home, '.gemini', 'config'));

  // 2. Custom --settings /path/to/custom.json filename preservation + guarded Windows RTK hooks when rtk absent
  const customCodexSettings = join(cx.codexDir, 'custom-codex.json');
  await applyUserHooks({ action: 'install', target: 'codex', settingsPath: customCodexSettings, bin: cx.binScript, env: process.env, home: cx.home });
  const customCxDoc = JSON.parse(await readFile(customCodexSettings, 'utf8'));
  customCxDoc.hooks.PreToolUse.push({
    matcher: 'Bash',
    hooks: [{ type: 'command', command: 'if (Get-Command rtk -ErrorAction SilentlyContinue) { rtk hook codex }' }],
  });
  await writeFile(customCodexSettings, `${JSON.stringify(customCxDoc, null, 2)}\n`, 'utf8');

  const customCxCli = await runCli(['doctor', '--harness', 'codex', '--settings', customCodexSettings, '--json'], {
    cwd: emptyCwd,
    env: { ...cxEnv, AW_MEMORY_CLI_NAME: 'aw-memory' },
  });
  assert.equal(customCxCli.code, 0, customCxCli.stderr);
  const customCxParsed = JSON.parse(customCxCli.stdout);
  assert.equal(customCxParsed.checks.hooks.ok, true, JSON.stringify(customCxParsed.issues));
  assert.equal(customCxParsed.checks.hooks.path, customCodexSettings);
  assert.equal(customCxParsed.checks.rtk.ok, true, JSON.stringify(customCxParsed.issues));

  const customAgySettings = join(agy.antigravityDir, 'custom-agy.json');
  await applyUserHooks({ action: 'install', target: 'antigravity', settingsPath: customAgySettings, bin: agy.binScript, env: process.env, home: agy.home });
  const customAgyDoc = JSON.parse(await readFile(customAgySettings, 'utf8'));
  customAgyDoc['aw-rtk'] = {
    PreToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: 'where rtk >nul 2>nul && rtk.exe hook antigravity' }] }],
  };
  await writeFile(customAgySettings, `${JSON.stringify(customAgyDoc, null, 2)}\n`, 'utf8');

  const customAgyCli = await runCli(['doctor', '--harness', 'antigravity', '--settings', customAgySettings, '--json'], {
    cwd: emptyCwd,
    env: { ...agyEnv, AW_MEMORY_CLI_NAME: 'aw-memory' },
  });
  assert.equal(customAgyCli.code, 0, customAgyCli.stderr);
  const customAgyParsed = JSON.parse(customAgyCli.stdout);
  assert.equal(customAgyParsed.checks.hooks.ok, true, JSON.stringify(customAgyParsed.issues));
  assert.equal(customAgyParsed.checks.hooks.path, customAgySettings);
  assert.equal(customAgyParsed.checks.rtk.ok, true, JSON.stringify(customAgyParsed.issues));

  // 3. AW_MEMORY_CLI_NAME triggers aw-memory remediation when scheduler fails
  const awNameReport = await runCodexDoctor({
    root: cx.projectRoot,
    env: { ...cx.env, AW_MEMORY_CLI_NAME: 'aw-memory' },
    home: cx.home,
    now: cx.now,
    scheduleStatusFn: async () => ({ ok: true, installed: false, schedulers: [], projects: [] }),
  });
  assert.ok(awNameReport.issues.some((item) => item.message.includes('aw-memory schedule install')));
});

async function createCursorFixture(base, { now = new Date('2026-12-13T12:00:00Z'), storeDir = '.mnema', cliName = 'mnema', withRtk = false } = {}) {
  const home = join(base, 'home');
  const cursorDir = join(home, '.cursor');
  const sharedAgents = join(home, '.agents');
  const sharedSkills = join(sharedAgents, 'skills');
  const sharedRefs = join(sharedAgents, 'references');
  const projectRoot = join(base, 'repo');
  const binScript = join(base, 'bin', 'mnema.mjs');
  const rtkBinDir = join(base, 'rtk-bin');
  const rtkBin = join(rtkBinDir, process.platform === 'win32' ? 'rtk.exe' : 'rtk');

  await mkdir(cursorDir, { recursive: true });
  await mkdir(sharedSkills, { recursive: true });
  await mkdir(sharedRefs, { recursive: true });
  await mkdir(dirname(binScript), { recursive: true });
  await writeFile(binScript, '#!/usr/bin/env node\n', 'utf8');

  if (withRtk) {
    await mkdir(rtkBinDir, { recursive: true });
    await writeFile(rtkBin, '#!/bin/sh\nexit 0\n', 'utf8');
    if (process.platform !== 'win32') await chmod(rtkBin, 0o755);
  }

  await createMemoryStore(projectRoot, {
    storeDir,
    upkeepLast: {
      schema: 'mnema.upkeep-run.v1',
      finished_at: new Date(now.getTime() - 2 * 3_600_000).toISOString(),
      status: 'ok',
    },
    hookLog: `${new Date(now.getTime() - 3_600_000).toISOString()} session-start info ok\n`,
  });

  const settingsPath = join(cursorDir, 'hooks.json');
  await applyUserHooks({ action: 'install', target: 'cursor', settingsPath, bin: binScript, env: process.env, home });
  if (withRtk) {
    const parsed = JSON.parse(await readFile(settingsPath, 'utf8'));
    parsed.hooks.preToolUse.push({
      matcher: 'Shell',
      command: `"${rtkBin}" hook cursor`,
      timeout: 5,
    });
    await writeFile(settingsPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
  }

  await symlink(sharedSkills, join(cursorDir, 'skills'));
  await symlink(sharedRefs, join(cursorDir, 'references'));

  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    MNEMA_DISCOVERY: 'off',
    PATH: withRtk ? `${rtkBinDir}${delimiter}${process.env.PATH ?? ''}` : '/usr/bin:/bin',
    ...(storeDir === '.aw/memory' ? { MNEMA_STORE_DIR: '.aw/memory' } : {}),
    ...(cliName !== 'mnema' ? { MNEMA_CLI_NAME: cliName } : {}),
  };

  const scheduleStatusFn = async () => ({
    ok: true,
    installed: true,
    bin: binScript,
    bin_exists: true,
    schedulers: [{ scheduler: 'launchd', installed: true, loaded: true }],
    projects: [{ root: projectRoot, registered_at: new Date(now.getTime() - 48 * 3_600_000).toISOString() }],
  });

  return { home, cursorDir, settingsPath, projectRoot, binScript, rtkBin, env, now, scheduleStatusFn };
}

test('runCursorDoctor passes on healthy standalone and aw-memory fixtures (with and without rtk)', async (t) => {
  for (const cfg of [
    { storeDir: '.mnema', cliName: 'mnema', withRtk: false },
    { storeDir: '.aw/memory', cliName: 'aw-memory', withRtk: true },
  ]) {
    const base = await tempDir('mnema-doctor-cursor-ok-');
    t.after(() => rm(base, { recursive: true, force: true }));
    const cur = await createCursorFixture(base, cfg);
    const report = await runHarnessDoctor({
      harness: 'cursor',
      root: cur.projectRoot,
      env: cur.env,
      home: cur.home,
      now: cur.now,
      scheduleStatusFn: cur.scheduleStatusFn,
    });
    assert.equal(report.harness, 'cursor');
    assert.equal(report.healthy, true, JSON.stringify(report.issues));
    assert.deepEqual(Object.keys(report.checks), ['hooks', 'rtk', 'scheduler', 'global_files', 'hook_errors']);
    assert.equal(report.summary.total, 5);
    assert.equal(report.summary.passed, 5);
    assert.equal(report.checks.rtk.rtk_available, cfg.withRtk);
    assert.equal(report.checks.global_files.cursor_dir, cur.cursorDir);
    const text = renderHarnessDoctorText(report);
    assert.match(text, /Harness doctor \(cursor\): healthy \(5\/5 checks passed\)/);
    assert.match(text, /\[pass\] rtk:/);
  }
});

test('runCursorDoctor detects legacy beforeShellExecution, RTK on preToolUse, missing skills/references for aw-memory, Cellar Node, and broken targets', async (t) => {
  const base = await tempDir('mnema-doctor-cursor-fail-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const cur = await createCursorFixture(base, { storeDir: '.aw/memory', cliName: 'aw-memory', withRtk: true });

  // Inject legacy beforeShellExecution, remove RTK from preToolUse, add Cellar node + broken target
  const settings = JSON.parse(await readFile(cur.settingsPath, 'utf8'));
  settings.hooks.beforeShellExecution = [
    { command: `node '${cur.binScript}' hook pre-tool-use --cursor-user # AW_CURSOR_USER_MEMORY_HOOK`, timeout: 10 },
  ];
  settings.hooks.preToolUse = settings.hooks.preToolUse.filter((item) => !String(item.command ?? '').includes('rtk'));
  settings.hooks.preToolUse.push({
    command: `'/opt/homebrew/Cellar/node/26.15.0/bin/node' '${join(base, 'missing-cursor-hook.mjs')}'`,
    timeout: 10,
  });
  await writeFile(cur.settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');

  // Remove ~/.cursor/skills (required for aw-memory) and break ~/.cursor/references symlink
  await rm(join(cur.cursorDir, 'skills'), { recursive: true, force: true });
  await rm(join(cur.cursorDir, 'references'), { recursive: true, force: true });
  await symlink(join(base, 'outside-agents', 'references'), join(cur.cursorDir, 'references'));

  const report = await runCursorDoctor({
    root: cur.projectRoot,
    env: cur.env,
    home: cur.home,
    now: cur.now,
    scheduleStatusFn: cur.scheduleStatusFn,
  });

  assert.equal(report.healthy, false);
  assert.equal(report.checks.hooks.ok, false);
  assert.ok(report.checks.hooks.problems.some((msg) => /beforeShellExecution/i.test(msg)));
  assert.ok(report.checks.hooks.broken_targets.some((item) => item.path.endsWith('missing-cursor-hook.mjs')));
  assert.ok(report.checks.hooks.cellar_node_paths.some((item) => item.path.includes('/Cellar/node/26.15.0/')));

  assert.equal(report.checks.rtk.ok, false);
  assert.equal(report.checks.rtk.rtk_available, true);
  assert.equal(report.checks.rtk.hook_configured, false);

  assert.equal(report.checks.global_files.ok, false);
  assert.ok(report.checks.global_files.findings.some((f) => f.kind === 'missing_global_file' && f.file === 'skills'));
  assert.ok(report.checks.global_files.findings.some((f) => f.kind === 'symlink_outside_agents' && f.file === 'references'));
  assert.ok(report.checks.global_files.findings.some((f) => f.kind === 'broken_symlink' && f.file === 'references'));
  assert.ok(!report.checks.global_files.findings.some((f) => f.file === 'AGENTS.md' || f.file === 'rules'));
});

test('CLI: mnema doctor --harness cursor --json', async (t) => {
  const base = await tempDir('mnema-doctor-cursor-cli-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const emptyCwd = join(base, 'empty-cwd');
  await mkdir(emptyCwd, { recursive: true });
  const cur = await createCursorFixture(join(base, 'cur'));

  const res = await runCli(['doctor', '--harness', 'cursor', '--json'], {
    cwd: emptyCwd,
    env: { ...cur.env, MNEMA_HOME: join(base, 'mnema-home-cur') },
  });
  assert.equal(res.code, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.harness, 'cursor');
  assert.equal(parsed.checks.hooks.ok, true);
  assert.equal(parsed.checks.hooks.path, join(cur.home, '.cursor', 'hooks.json'));
});

async function createCopilotFixture(base, {
  now = new Date('2026-12-13T12:00:00Z'),
  storeDir = '.mnema',
  cliName = 'mnema',
  withRtk = false,
  rtkShell = 'bash',
  agentExt = '.agent.md',
} = {}) {
  const home = join(base, 'home');
  const copilotDir = join(home, '.copilot');
  const hooksDir = join(copilotDir, 'hooks');
  const agentsDir = join(copilotDir, 'agents');
  const vscodeUserDir = join(base, 'vscode-user');
  const sharedAgents = join(home, '.agents');
  const sharedSkills = join(sharedAgents, 'skills');
  const sharedRefs = join(sharedAgents, 'references');
  const projectRoot = join(base, 'repo');
  const binScript = join(base, 'bin', 'mnema.mjs');
  const rtkBinDir = join(base, 'rtk-bin');
  const rtkBin = join(rtkBinDir, process.platform === 'win32' ? 'rtk.exe' : 'rtk');

  await mkdir(hooksDir, { recursive: true });
  await mkdir(agentsDir, { recursive: true });
  await mkdir(vscodeUserDir, { recursive: true });
  await mkdir(sharedSkills, { recursive: true });
  await mkdir(sharedRefs, { recursive: true });
  await mkdir(dirname(binScript), { recursive: true });
  await writeFile(binScript, '#!/usr/bin/env node\n', 'utf8');

  if (withRtk) {
    await mkdir(rtkBinDir, { recursive: true });
    await writeFile(rtkBin, '#!/bin/sh\nexit 0\n', 'utf8');
    if (process.platform !== 'win32') await chmod(rtkBin, 0o755);
  }

  await createMemoryStore(projectRoot, {
    storeDir,
    upkeepLast: {
      schema: 'mnema.upkeep-run.v1',
      finished_at: new Date(now.getTime() - 2 * 3_600_000).toISOString(),
      status: 'ok',
    },
    hookLog: `${new Date(now.getTime() - 3_600_000).toISOString()} session-start info ok\n`,
  });

  const settingsPath = join(hooksDir, 'aw-hooks.json');
  await applyUserHooks({ action: 'install', target: 'copilot', settingsPath, bin: binScript, env: process.env, home });
  if (withRtk) {
    const parsed = JSON.parse(await readFile(settingsPath, 'utf8'));
    const rtkEntry = rtkShell === 'powershell'
      ? { type: 'command', powershell: `if (Get-Command rtk -ErrorAction SilentlyContinue) { rtk hook copilot }`, timeoutSec: 5 }
      : { type: 'command', bash: `"${rtkBin}" hook copilot`, timeoutSec: 5 };
    parsed.hooks.preToolUse.push(rtkEntry);
    await writeFile(settingsPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
  }

  await writeFile(join(copilotDir, 'copilot-instructions.md'), '# Copilot Instructions\nUse project memory first.\n', 'utf8');
  await symlink(sharedSkills, join(copilotDir, 'skills'));
  for (const role of ['advisor', 'implementer', 'runner', 'scout']) {
    await writeFile(join(agentsDir, `${role}${agentExt}`), `# ${role}\n`, 'utf8');
  }

  // Valid JSONC VS Code settings.json (comments + trailing commas) and clean mcp.json
  await writeFile(join(vscodeUserDir, 'settings.json'), '{\n  // User setting\n  "editor.tabSize": 2,\n  /* block */\n  "chat.hooks.enabled": true,\n}\n', 'utf8');
  await writeFile(join(vscodeUserDir, 'mcp.json'), '{\n  // servers\n  "servers": {\n    "other": { "command": "node" },\n  },\n}\n', 'utf8');

  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    MNEMA_DISCOVERY: 'off',
    PATH: withRtk ? `${rtkBinDir}${delimiter}${process.env.PATH ?? ''}` : '/usr/bin:/bin',
    ...(storeDir === '.aw/memory' ? { MNEMA_STORE_DIR: '.aw/memory' } : {}),
    ...(cliName !== 'mnema' ? { MNEMA_CLI_NAME: cliName } : {}),
  };

  const scheduleStatusFn = async () => ({
    ok: true,
    installed: true,
    bin: binScript,
    bin_exists: true,
    schedulers: [{ scheduler: 'launchd', installed: true, loaded: true }],
    projects: [{ root: projectRoot, registered_at: new Date(now.getTime() - 48 * 3_600_000).toISOString() }],
  });

  return { home, copilotDir, vscodeUserDir, settingsPath, projectRoot, binScript, rtkBin, env, now, scheduleStatusFn };
}

test('runCopilotDoctor passes on healthy standalone and aw-memory fixtures (with rtk in bash/powershell and JSONC settings)', async (t) => {
  for (const cfg of [
    { storeDir: '.mnema', cliName: 'mnema', withRtk: false, agentExt: '.md' },
    { storeDir: '.aw/memory', cliName: 'aw-memory', withRtk: true, rtkShell: 'bash', agentExt: '.agent.md' },
    { storeDir: '.aw/memory', cliName: 'aw-memory', withRtk: true, rtkShell: 'powershell', agentExt: '.agent.md' },
  ]) {
    const base = await tempDir('mnema-doctor-copilot-ok-');
    t.after(() => rm(base, { recursive: true, force: true }));
    const cop = await createCopilotFixture(base, cfg);
    const report = await runHarnessDoctor({
      harness: 'copilot',
      root: cop.projectRoot,
      copilotDir: cop.copilotDir,
      vscodeUserDir: cop.vscodeUserDir,
      env: cop.env,
      home: cop.home,
      now: cop.now,
      scheduleStatusFn: cop.scheduleStatusFn,
    });
    assert.equal(report.harness, 'copilot');
    assert.equal(report.healthy, true, JSON.stringify(report.issues));
    assert.deepEqual(Object.keys(report.checks), ['hooks', 'rtk', 'scheduler', 'global_files', 'hook_errors']);
    assert.equal(report.summary.total, 5);
    assert.equal(report.summary.passed, 5);
    assert.equal(report.checks.rtk.rtk_available, cfg.withRtk);
    assert.equal(report.checks.rtk.hook_configured, cfg.withRtk);
    assert.equal(report.checks.global_files.copilot_dir, cop.copilotDir);
    const text = renderHarnessDoctorText(report);
    assert.match(text, /Harness doctor \(copilot\): healthy \(5\/5 checks passed\)/);
  }
});

test('runCopilotDoctor detects invalid hooks JSON, missing RTK, missing aw-memory files, invalid JSONC settings.json, and stale mnema in mcp.json', async (t) => {
  const base = await tempDir('mnema-doctor-copilot-fail-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const cop = await createCopilotFixture(base, { storeDir: '.aw/memory', cliName: 'aw-memory', withRtk: true });

  // Remove RTK hook, add broken hook target + invalid sibling hooks/*.json
  const hooksDoc = JSON.parse(await readFile(cop.settingsPath, 'utf8'));
  hooksDoc.hooks.preToolUse = hooksDoc.hooks.preToolUse.filter((item) => !String(item.bash ?? item.powershell ?? '').includes('rtk'));
  hooksDoc.hooks.preToolUse.push({ type: 'command', bash: `'/opt/homebrew/Cellar/node/26.15.0/bin/node' '${join(base, 'missing-copilot.mjs')}'`, timeoutSec: 10 });
  await writeFile(cop.settingsPath, `${JSON.stringify(hooksDoc, null, 2)}\n`, 'utf8');
  await writeFile(join(cop.copilotDir, 'hooks', 'broken.json'), '{not-json', 'utf8');

  // Remove required agent and instructions
  await rm(join(cop.copilotDir, 'agents', 'scout.agent.md'));
  await rm(join(cop.copilotDir, 'copilot-instructions.md'));

  // Invalid JSONC settings.json and stale mnema in mcp.json
  await writeFile(join(cop.vscodeUserDir, 'settings.json'), '{\n  "bad": [1, 2,\n', 'utf8');
  await writeFile(join(cop.vscodeUserDir, 'mcp.json'), '{\n  "servers": {\n    "mnema": { "command": "npx", "args": [] }\n  }\n}\n', 'utf8');

  const report = await runCopilotDoctor({
    root: cop.projectRoot,
    copilotDir: cop.copilotDir,
    vscodeUserDir: cop.vscodeUserDir,
    env: cop.env,
    home: cop.home,
    now: cop.now,
    scheduleStatusFn: cop.scheduleStatusFn,
  });

  assert.equal(report.healthy, false);
  assert.equal(report.checks.hooks.ok, false);
  assert.ok(report.checks.hooks.broken_targets.some((item) => item.path.endsWith('missing-copilot.mjs')));
  assert.ok(report.checks.hooks.cellar_node_paths.some((item) => item.path.includes('/Cellar/node/26.15.0/')));
  assert.equal(report.checks.rtk.ok, false);
  assert.equal(report.checks.global_files.ok, false);
  assert.ok(report.checks.global_files.findings.some((f) => f.file === 'hooks/broken.json'));
  assert.ok(report.checks.global_files.findings.some((f) => f.kind === 'missing_global_file' && f.file === 'copilot-instructions.md'));
  assert.ok(report.checks.global_files.findings.some((f) => f.kind === 'missing_global_file' && f.file.includes('scout')));
  assert.ok(report.checks.global_files.findings.some((f) => f.file === 'vscode/settings.json'));
  assert.ok(report.checks.global_files.findings.some((f) => f.file === 'vscode/mcp.json' && /mnema/i.test(f.message)));
});

test('CLI: mnema doctor --harness copilot --json', async (t) => {
  const base = await tempDir('mnema-doctor-copilot-cli-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const emptyCwd = join(base, 'empty-cwd');
  await mkdir(emptyCwd, { recursive: true });
  const cop = await createCopilotFixture(join(base, 'cop'));

  const res = await runCli(['doctor', '--harness', 'copilot', '--json'], {
    cwd: emptyCwd,
    env: { ...cop.env, MNEMA_HOME: join(base, 'mnema-home-cop') },
  });
  assert.equal(res.code, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.harness, 'copilot');
  assert.equal(parsed.checks.hooks.ok, true);
  assert.equal(parsed.checks.hooks.path, join(cop.home, '.copilot', 'hooks', 'aw-hooks.json'));
});

async function createOpenCodeFixture(base, {
  now = new Date('2026-12-13T12:00:00Z'),
  storeDir = '.mnema',
  cliName = 'mnema',
  withRtk = false,
} = {}) {
  const home = join(base, 'home');
  const opencodeDir = join(home, '.config', 'opencode');
  const pluginDir = join(opencodeDir, 'plugins', cliName === 'aw-memory' ? 'aw-memory' : 'mnema');
  const agentsDir = join(opencodeDir, 'agents');
  const sharedAgents = join(home, '.agents');
  const sharedSkills = join(sharedAgents, 'skills');
  const sharedRefs = join(sharedAgents, 'references');
  const projectRoot = join(base, 'repo');
  const binScript = join(base, 'bin', 'mnema.mjs');
  const rtkBinDir = join(base, 'rtk-bin');
  const rtkBin = join(rtkBinDir, process.platform === 'win32' ? 'rtk.exe' : 'rtk');

  await mkdir(opencodeDir, { recursive: true });
  await mkdir(agentsDir, { recursive: true });
  await mkdir(sharedSkills, { recursive: true });
  await mkdir(sharedRefs, { recursive: true });
  await mkdir(dirname(binScript), { recursive: true });
  await writeFile(binScript, '#!/usr/bin/env node\n', 'utf8');

  if (withRtk) {
    await mkdir(rtkBinDir, { recursive: true });
    await writeFile(rtkBin, '#!/bin/sh\nexit 0\n', 'utf8');
    if (process.platform !== 'win32') await chmod(rtkBin, 0o755);
  }

  await createMemoryStore(projectRoot, {
    storeDir,
    upkeepLast: {
      schema: 'mnema.upkeep-run.v1',
      finished_at: new Date(now.getTime() - 2 * 3_600_000).toISOString(),
      status: 'ok',
    },
    hookLog: `${new Date(now.getTime() - 3_600_000).toISOString()} session-start info ok\n`,
  });

  await applyUserHooks({
    action: 'install',
    target: 'opencode',
    settingsPath: pluginDir,
    bin: binScript,
    env: cliName !== 'mnema' ? { ...process.env, MNEMA_CLI_NAME: cliName } : process.env,
    home,
  });
  if (withRtk) {
    await writeFile(join(pluginDir, 'rtk.json'), `${JSON.stringify({ enabled: true }, null, 2)}\n`, 'utf8');
  }

  await writeFile(join(opencodeDir, 'AGENTS.md'), '# OpenCode Instructions\nUse project memory first.\n', 'utf8');
  await symlink(sharedSkills, join(opencodeDir, 'skills'));
  await symlink(sharedRefs, join(opencodeDir, 'references'));
  for (const role of ['advisor', 'implementer', 'runner', 'scout']) {
    await writeFile(join(agentsDir, `${role}.md`), `# ${role}\n`, 'utf8');
  }

  // Valid JSONC opencode.jsonc without mnema/aw-memory MCP entries
  await writeFile(join(opencodeDir, 'opencode.jsonc'), '{\n  // OpenCode config\n  "model": "anthropic/claude-sonnet-4-5",\n  "mcp": {\n    "other": { "type": "local", "command": ["node"] },\n  },\n}\n', 'utf8');

  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    MNEMA_DISCOVERY: 'off',
    PATH: withRtk ? `${rtkBinDir}${delimiter}${process.env.PATH ?? ''}` : '/usr/bin:/bin',
    ...(storeDir === '.aw/memory' ? { MNEMA_STORE_DIR: '.aw/memory' } : {}),
    ...(cliName !== 'mnema' ? { MNEMA_CLI_NAME: cliName } : {}),
  };

  const scheduleStatusFn = async () => ({
    ok: true,
    installed: true,
    bin: binScript,
    bin_exists: true,
    schedulers: [{ scheduler: 'launchd', installed: true, loaded: true }],
    projects: [{ root: projectRoot, registered_at: new Date(now.getTime() - 48 * 3_600_000).toISOString() }],
  });

  return { home, opencodeDir, pluginDir, projectRoot, binScript, rtkBin, env, now, scheduleStatusFn };
}

test('runOpenCodeDoctor passes on healthy standalone and aw-memory fixtures (with RTK and JSONC opencode.jsonc)', async (t) => {
  for (const cfg of [
    { storeDir: '.mnema', cliName: 'mnema', withRtk: false },
    { storeDir: '.aw/memory', cliName: 'aw-memory', withRtk: true },
  ]) {
    const base = await tempDir('mnema-doctor-opencode-ok-');
    t.after(() => rm(base, { recursive: true, force: true }));
    const oc = await createOpenCodeFixture(base, cfg);
    const report = await runHarnessDoctor({
      harness: 'opencode',
      root: oc.projectRoot,
      opencodeDir: oc.opencodeDir,
      env: oc.env,
      home: oc.home,
      now: oc.now,
      scheduleStatusFn: oc.scheduleStatusFn,
    });
    assert.equal(report.harness, 'opencode');
    assert.equal(report.healthy, true, JSON.stringify(report.issues));
    assert.deepEqual(Object.keys(report.checks), ['hooks', 'rtk', 'scheduler', 'global_files', 'hook_errors']);
    assert.equal(report.summary.total, 5);
    assert.equal(report.summary.passed, 5);
    assert.equal(report.checks.rtk.rtk_available, cfg.withRtk);
    assert.equal(report.checks.rtk.hook_configured, cfg.withRtk);
    assert.equal(report.checks.global_files.opencode_dir, oc.opencodeDir);
    const text = renderHarnessDoctorText(report);
    assert.match(text, /Harness doctor \(opencode\): healthy \(5\/5 checks passed\)/);
  }
});

test('runOpenCodeDoctor detects Cellar node, missing CLI, missing RTK, missing aw-memory files, invalid JSONC, and stale mnema MCP', async (t) => {
  const base = await tempDir('mnema-doctor-opencode-fail-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const oc = await createOpenCodeFixture(base, { storeDir: '.aw/memory', cliName: 'aw-memory', withRtk: true });

  // Inject Cellar node path and missing CLI into index.mjs, remove rtk.json
  const idxPath = join(oc.pluginDir, 'index.mjs');
  let idxText = await readFile(idxPath, 'utf8');
  idxText = idxText.replace(/const NODE_BIN = .*;/, `const NODE_BIN = "/opt/homebrew/Cellar/node/26.15.0/bin/node";`);
  idxText = idxText.replace(/const CLI_BIN = .*;/, `const CLI_BIN = ${JSON.stringify(join(base, 'missing-opencode-cli.mjs'))};`);
  await writeFile(idxPath, idxText, 'utf8');
  await rm(join(oc.pluginDir, 'rtk.json'));

  // Remove required aw-memory files & add stale mnema MCP + invalid JSON
  await rm(join(oc.opencodeDir, 'AGENTS.md'));
  await rm(join(oc.opencodeDir, 'agents', 'scout.md'));
  await writeFile(join(oc.opencodeDir, 'opencode.jsonc'), '{\n  "mcp": {\n    "aw-memory": { "type": "local", "command": ["node"] }\n  }\n}\n', 'utf8');
  await writeFile(join(oc.opencodeDir, 'opencode.json'), '{bad json', 'utf8');

  const report = await runOpenCodeDoctor({
    root: oc.projectRoot,
    opencodeDir: oc.opencodeDir,
    env: oc.env,
    home: oc.home,
    now: oc.now,
    scheduleStatusFn: oc.scheduleStatusFn,
  });

  assert.equal(report.healthy, false);
  assert.equal(report.checks.hooks.ok, false);
  assert.ok(report.checks.hooks.cellar_node_paths.some((item) => item.path.includes('/Cellar/node/26.15.0/')));
  assert.ok(report.checks.hooks.broken_targets.some((item) => item.path.endsWith('missing-opencode-cli.mjs')));
  assert.equal(report.checks.rtk.ok, false);
  assert.equal(report.checks.global_files.ok, false);
  assert.ok(report.checks.global_files.findings.some((f) => f.kind === 'missing_global_file' && f.file === 'AGENTS.md'));
  assert.ok(report.checks.global_files.findings.some((f) => f.kind === 'missing_global_file' && f.file.includes('scout.md')));
  assert.ok(report.checks.global_files.findings.some((f) => f.kind === 'stale_opencode_mcp' && f.file === 'opencode.jsonc'));
  assert.ok(report.checks.global_files.findings.some((f) => f.file === 'opencode.json'));
});

test('CLI: mnema doctor --harness opencode --json', async (t) => {
  const base = await tempDir('mnema-doctor-opencode-cli-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const emptyCwd = join(base, 'empty-cwd');
  await mkdir(emptyCwd, { recursive: true });
  const oc = await createOpenCodeFixture(join(base, 'oc'));

  const res = await runCli(['doctor', '--harness', 'opencode', '--json'], {
    cwd: emptyCwd,
    env: { ...oc.env, MNEMA_HOME: join(base, 'mnema-home-oc') },
  });
  assert.equal(res.code, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.harness, 'opencode');
  assert.equal(parsed.checks.hooks.ok, true);
  assert.equal(parsed.checks.hooks.path, join(oc.home, '.config', 'opencode', 'plugins', 'mnema'));
});

async function createAllHarnessesFixture(base, {
  now = new Date('2026-12-13T12:00:00Z'),
  storeDir = '.mnema',
  cliName = 'mnema',
} = {}) {
  const realHome = join(base, 'real-home');
  const awHome = join(base, 'aw-home');
  const mnemaHome = join(base, 'mnema-home');
  const projectRoot = join(base, 'repo');
  const binScript = join(base, 'bin', 'mnema.mjs');

  await mkdir(join(realHome, '.claude'), { recursive: true });
  await mkdir(join(realHome, '.config', 'opencode'), { recursive: true });
  // Plant broken canary configs in realHome to prove AW_HOME !== HOME ignores HOME.
  await writeFile(join(realHome, '.claude', 'settings.json'), '{broken json', 'utf8');
  await writeFile(join(realHome, '.config', 'opencode', 'opencode.json'), '{broken json', 'utf8');
  await mkdir(mnemaHome, { recursive: true });
  await mkdir(dirname(binScript), { recursive: true });
  await writeFile(binScript, '#!/usr/bin/env node\n', 'utf8');

  const sharedAgents = join(awHome, '.agents');
  const sharedSkills = join(sharedAgents, 'skills');
  const sharedRefs = join(sharedAgents, 'references');
  const sharedClaudeAgents = join(sharedAgents, 'claude-agents');
  const sharedRules = join(sharedAgents, 'rules');
  const sharedAntigravityRules = join(sharedAgents, 'antigravity-rules');
  await mkdir(sharedSkills, { recursive: true });
  await mkdir(sharedRefs, { recursive: true });
  await mkdir(sharedClaudeAgents, { recursive: true });
  await mkdir(sharedRules, { recursive: true });
  await mkdir(sharedAntigravityRules, { recursive: true });

  await createMemoryStore(projectRoot, {
    storeDir,
    upkeepLast: {
      schema: 'mnema.upkeep-run.v1',
      finished_at: new Date(now.getTime() - 2 * 3_600_000).toISOString(),
      status: 'ok',
    },
    hookLog: `${new Date(now.getTime() - 3_600_000).toISOString()} session-start info ok\n`,
  });

  // 1. Claude
  const claudeDir = join(awHome, '.claude');
  await mkdir(join(claudeDir, 'agents'), { recursive: true });
  await mkdir(join(claudeDir, 'rules'), { recursive: true });
  const claudeSettingsPath = join(claudeDir, 'settings.json');
  const claudeHooks = {};
  for (const [eventName, hookEvent] of [
    ['SessionStart', 'session-start'],
    ['UserPromptSubmit', 'user-prompt-submit'],
    ['PreToolUse', 'pre-tool-use'],
    ['Stop', 'stop'],
    ['SessionEnd', 'session-end'],
    ['PreCompact', 'pre-compact'],
    ['SubagentStart', 'subagent-start'],
    ['SubagentStop', 'subagent-stop'],
  ]) {
    claudeHooks[eventName] = [{ hooks: [{ type: 'command', command: hookCommand(hookEvent, binScript, { gate: true }) }] }];
  }
  await writeFile(claudeSettingsPath, `${JSON.stringify({
    autoMemoryEnabled: false,
    autoDreamEnabled: false,
    modelSettings: { opus: { autoCompactWindow: 400000 } },
    hooks: claudeHooks,
  }, null, 2)}\n`, 'utf8');
  await writeFile(join(claudeDir, 'CLAUDE.md'), '# Global rules\nSee ~/.agents/global/rules.md.\n', 'utf8');
  for (const name of ['advisor.md', 'implementer.md', 'runner.md', 'scout.md']) {
    await writeFile(join(claudeDir, 'agents', name), `# ${name}\n`, 'utf8');
  }
  await writeFile(join(claudeDir, 'rules', 'aw-core.md'), '# AW rule\n', 'utf8');

  // 2. Codex
  const codexDir = join(awHome, '.codex');
  await mkdir(join(codexDir, 'agents'), { recursive: true });
  await applyUserHooks({ action: 'install', target: 'codex', settingsPath: join(codexDir, 'hooks.json'), bin: binScript, env: process.env, home: awHome });
  await writeFile(join(codexDir, 'AGENTS.md'), '# Global Codex rules\n', 'utf8');
  for (const role of ['advisor', 'implementer', 'runner', 'scout']) {
    await writeFile(join(codexDir, 'agents', `${role}.toml`), `name = "${role}"\nsandbox_mode = "read-only"\n`, 'utf8');
  }

  // 3. Cursor
  const cursorDir = join(awHome, '.cursor');
  await mkdir(cursorDir, { recursive: true });
  await applyUserHooks({ action: 'install', target: 'cursor', settingsPath: join(cursorDir, 'hooks.json'), bin: binScript, env: process.env, home: awHome });
  await symlink(sharedSkills, join(cursorDir, 'skills'));
  await symlink(sharedRefs, join(cursorDir, 'references'));

  // 4. Copilot
  const copilotDir = join(awHome, '.copilot');
  await mkdir(join(copilotDir, 'hooks'), { recursive: true });
  await mkdir(join(copilotDir, 'agents'), { recursive: true });
  await applyUserHooks({ action: 'install', target: 'copilot', settingsPath: join(copilotDir, 'hooks', 'aw-hooks.json'), bin: binScript, env: process.env, home: awHome });
  await writeFile(join(copilotDir, 'copilot-instructions.md'), '# Copilot Instructions\n', 'utf8');
  await symlink(sharedSkills, join(copilotDir, 'skills'));
  for (const role of ['advisor', 'implementer', 'runner', 'scout']) {
    await writeFile(join(copilotDir, 'agents', `${role}.agent.md`), `# ${role}\n`, 'utf8');
  }

  // 5. Antigravity
  const antigravityDir = join(awHome, '.gemini', 'config');
  await mkdir(join(antigravityDir, 'agents'), { recursive: true });
  await mkdir(join(antigravityDir, 'rules'), { recursive: true });
  await applyUserHooks({ action: 'install', target: 'antigravity', settingsPath: join(antigravityDir, 'hooks.json'), bin: binScript, env: process.env, home: awHome });
  await writeFile(join(antigravityDir, 'AGENTS.md'), '# Global Gemini rules\n', 'utf8');
  for (const name of ['advisor.md', 'implementer.md', 'runner.md', 'scout.md']) {
    await writeFile(join(antigravityDir, 'agents', name), `# ${name}\n`, 'utf8');
  }
  await writeFile(join(sharedAntigravityRules, 'aw-core.md'), '# AW rule\n', 'utf8');
  await symlink(join(sharedAntigravityRules, 'aw-core.md'), join(antigravityDir, 'rules', 'aw-core.md'));
  await symlink(sharedRefs, join(antigravityDir, 'references'));
  await writeFile(join(antigravityDir, 'skills.json'), `${JSON.stringify({ entries: [{ path: sharedSkills }] }, null, 2)}\n`, 'utf8');

  // 6. OpenCode (under awHome/.config/opencode so AW_HOME !== HOME overrides realHome/XDG_CONFIG_HOME)
  const opencodeDir = join(awHome, '.config', 'opencode');
  await mkdir(join(opencodeDir, 'agents'), { recursive: true });
  await applyUserHooks({ action: 'install', target: 'opencode', settingsPath: join(opencodeDir, 'plugins', 'mnema'), bin: binScript, env: process.env, home: awHome });
  await writeFile(join(opencodeDir, 'AGENTS.md'), '# OpenCode Instructions\n', 'utf8');
  await symlink(sharedSkills, join(opencodeDir, 'skills'));
  await symlink(sharedRefs, join(opencodeDir, 'references'));
  for (const role of ['advisor', 'implementer', 'runner', 'scout']) {
    await writeFile(join(opencodeDir, 'agents', `${role}.md`), `# ${role}\n`, 'utf8');
  }
  await writeFile(join(opencodeDir, 'opencode.jsonc'), '{\n  "model": "anthropic/claude-sonnet-4-5"\n}\n', 'utf8');

  const cleanBaseEnv = { ...process.env };
  for (const key of Object.keys(cleanBaseEnv)) {
    if (
      key === 'CODEX_HOME'
      || key === 'GEMINI_CONFIG_DIR'
      || key === 'OPENCODE_CONFIG_DIR'
      || key === 'AW_OPENCODE_CONFIG_DIR'
      || key === 'MNEMA_OPENCODE_CONFIG_DIR'
      || key === 'XDG_CONFIG_HOME'
      || key === 'CURSOR_HOOKS_PATH'
      || key === 'COPILOT_HOOKS_PATH'
      || key === 'MNEMA_USER_SETTINGS'
      || key === 'AW_USER_SETTINGS'
      || /^MNEMA_.*_USER_SETTINGS$/.test(key)
      || /^AW_.*_USER_SETTINGS$/.test(key)
    ) {
      delete cleanBaseEnv[key];
    }
  }

  const env = {
    ...cleanBaseEnv,
    HOME: realHome,
    AW_HOME: awHome,
    MNEMA_HOME: mnemaHome,
    MNEMA_DISCOVERY: 'off',
    PATH: '/usr/bin:/bin',
    ...(storeDir === '.aw/memory' ? { MNEMA_STORE_DIR: '.aw/memory' } : {}),
    ...(cliName !== 'mnema' ? { MNEMA_CLI_NAME: cliName } : {}),
  };

  const scheduleStatusFn = async () => ({
    ok: true,
    installed: true,
    bin: binScript,
    bin_exists: true,
    schedulers: [{ scheduler: 'launchd', installed: true, loaded: true }],
    projects: [{ root: projectRoot, registered_at: new Date(now.getTime() - 48 * 3_600_000).toISOString() }],
  });

  const importClaudeAutoFn = async () => ({
    ok: true,
    totals: { projects_scanned: 0, imported_notes: 0, errors: 0, off_limits: 0 },
    projects: [],
  });

  return {
    realHome,
    awHome,
    mnemaHome,
    claudeDir,
    codexDir,
    cursorDir,
    copilotDir,
    antigravityDir,
    opencodeDir,
    projectRoot,
    binScript,
    env,
    now,
    scheduleStatusFn,
    importClaudeAutoFn,
  };
}

test('runHarnessDoctor({ harness: "all" }) runs all 6 healthy harnesses and honors AW_HOME !== HOME and MNEMA_HOME !== HOME', async (t) => {
  const base = await tempDir('mnema-doctor-all-ok-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const fx = await createAllHarnessesFixture(base);

  // Also pass single-harness overrides that must be ignored when harness === 'all'.
  const report = await runHarnessDoctor({
    harness: 'all',
    root: fx.projectRoot,
    env: fx.env,
    now: fx.now,
    claudeDir: join(base, 'ignored-claude'),
    opencodeDir: join(base, 'ignored-opencode'),
    settingsPath: join(base, 'ignored-settings.json'),
    scheduleStatusFn: fx.scheduleStatusFn,
    importClaudeAutoFn: fx.importClaudeAutoFn,
  });

  assert.equal(report.ok, true);
  assert.equal(report.harness, 'all');
  assert.equal(report.healthy, true, JSON.stringify(report.issues));
  assert.equal(report.checked_at, fx.now.toISOString());
  assert.deepEqual(Object.keys(report.harnesses), [...SUPPORTED_HARNESSES]);
  assert.deepEqual(report.summary, {
    harnesses: 6,
    healthy: 6,
    unhealthy: 0,
    passed: 32,
    failed: 0,
    total: 32,
    issues: 0,
  });
  assert.deepEqual(report.issues, []);
  assert.equal(report.harnesses.opencode.checks.global_files.opencode_dir, fx.opencodeDir);
  assert.equal(report.harnesses.opencode.checks.hooks.path, join(fx.opencodeDir, 'plugins', 'mnema'));

  const text = renderHarnessDoctorText(report);
  assert.match(text, /^Harness doctor \(all\): healthy \(6\/6 harnesses healthy, 32\/32 checks passed\)\n\n/);
  for (const name of SUPPORTED_HARNESSES) {
    assert.match(text, new RegExp(`Harness doctor \\(${name}\\): healthy`));
  }

  // Verify runOpenCodeDoctor honors AW_HOME without opencodeDir/explicitHome,
  // overrides XDG_CONFIG_HOME when AW_HOME !== HOME, and uses XDG_CONFIG_HOME when AW_HOME is unset or equals HOME.
  const awWithXdgEnv = {
    ...fx.env,
    XDG_CONFIG_HOME: join(fx.realHome, '.config'),
  };
  const ocAwHomeReport = await runOpenCodeDoctor({
    root: fx.projectRoot,
    env: awWithXdgEnv,
    now: fx.now,
    scheduleStatusFn: fx.scheduleStatusFn,
  });
  assert.equal(ocAwHomeReport.healthy, true, JSON.stringify(ocAwHomeReport.issues));
  assert.equal(ocAwHomeReport.checks.global_files.opencode_dir, fx.opencodeDir);

  const ocXdgDir = join(base, 'xdg-config', 'opencode');
  await mkdir(join(ocXdgDir, 'agents'), { recursive: true });
  await applyUserHooks({ action: 'install', target: 'opencode', settingsPath: join(ocXdgDir, 'plugins', 'mnema'), bin: fx.binScript, env: process.env, home: fx.realHome });
  const xdgOnlyEnv = {
    ...fx.env,
    XDG_CONFIG_HOME: join(base, 'xdg-config'),
  };
  delete xdgOnlyEnv.AW_HOME;
  const ocXdgReport = await runOpenCodeDoctor({
    root: fx.projectRoot,
    env: xdgOnlyEnv,
    now: fx.now,
    scheduleStatusFn: fx.scheduleStatusFn,
  });
  assert.equal(ocXdgReport.checks.global_files.opencode_dir, ocXdgDir);
  assert.equal(ocXdgReport.checks.hooks.ok, true);

  const awEqualsHomeEnv = {
    ...xdgOnlyEnv,
    AW_HOME: fx.realHome,
  };
  const ocEqualHomeReport = await runOpenCodeDoctor({
    root: fx.projectRoot,
    env: awEqualsHomeEnv,
    now: fx.now,
    scheduleStatusFn: fx.scheduleStatusFn,
  });
  assert.equal(ocEqualHomeReport.checks.global_files.opencode_dir, ocXdgDir);
  assert.equal(ocEqualHomeReport.checks.hooks.ok, true);
});

test('runHarnessDoctor({ harness: "all" }) aggregates unhealthy harness counts, tagged issues, and text sections', async (t) => {
  const base = await tempDir('mnema-doctor-all-unhealthy-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const fx = await createAllHarnessesFixture(base);

  // Break one harness (OpenCode): inject invalid JSON in opencode.json
  await writeFile(join(fx.opencodeDir, 'opencode.json'), '{bad json', 'utf8');

  const report = await runHarnessDoctor({
    harness: 'all',
    root: fx.projectRoot,
    env: fx.env,
    now: fx.now,
    scheduleStatusFn: fx.scheduleStatusFn,
    importClaudeAutoFn: fx.importClaudeAutoFn,
  });

  assert.equal(report.ok, true);
  assert.equal(report.harness, 'all');
  assert.equal(report.healthy, false);
  assert.equal(report.summary.harnesses, 6);
  assert.equal(report.summary.healthy, 5);
  assert.equal(report.summary.unhealthy, 1);
  assert.equal(report.summary.passed, 31);
  assert.equal(report.summary.failed, 1);
  assert.equal(report.summary.total, 32);
  assert.equal(report.summary.issues, 1);
  assert.equal(report.issues.length, 1);
  assert.equal(report.issues[0].harness, 'opencode');
  assert.equal(report.issues[0].check, 'global_files');

  const text = renderHarnessDoctorText(report);
  assert.match(text, /^Harness doctor \(all\): 1 issue\(s\) \(5\/6 harnesses healthy, 31\/32 checks passed\)\n\n/);
  assert.match(text, /Harness doctor \(claude\): healthy/);
  assert.match(text, /Harness doctor \(opencode\): 1 issue\(s\) \(4\/5 checks passed\)/);
  assert.match(text, /- \[global_files\]/);
});

test('CLI: mnema doctor --harness all (--json, text, rejects single-harness flags, and help mentions all)', async (t) => {
  const base = await tempDir('mnema-doctor-all-cli-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const emptyCwd = join(base, 'empty-cwd');
  await mkdir(emptyCwd, { recursive: true });
  const fx = await createAllHarnessesFixture(join(base, 'fx'));

  const jsonRes = await runCli(['doctor', '--harness', 'all', '--root', fx.projectRoot, '--json'], {
    cwd: emptyCwd,
    env: fx.env,
    cleanEnv: true,
  });
  assert.equal(jsonRes.code, 0, jsonRes.stderr);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.equal(parsed.harness, 'all');
  assert.equal(parsed.summary.harnesses, 6);
  assert.equal(parsed.summary.total, 32);
  assert.deepEqual(Object.keys(parsed.harnesses), [...SUPPORTED_HARNESSES]);
  for (const name of SUPPORTED_HARNESSES) {
    assert.equal(parsed.harnesses[name].checks.hooks.ok, true, `${name} hooks: ${JSON.stringify(parsed.harnesses[name].checks.hooks)}`);
    assert.equal(parsed.harnesses[name].checks.global_files.ok, true, `${name} global_files: ${JSON.stringify(parsed.harnesses[name].checks.global_files)}`);
    assert.equal(parsed.harnesses[name].checks.hook_errors.ok, true, `${name} hook_errors: ${JSON.stringify(parsed.harnesses[name].checks.hook_errors)}`);
    if (name !== 'claude') {
      assert.equal(parsed.harnesses[name].checks.rtk.ok, true, `${name} rtk: ${JSON.stringify(parsed.harnesses[name].checks.rtk)}`);
    }
  }

  const textRes = await runCli(['doctor', '--harness', 'all', '--root', fx.projectRoot], {
    cwd: emptyCwd,
    env: fx.env,
    cleanEnv: true,
  });
  assert.equal(textRes.code, 0, textRes.stderr);
  assert.match(textRes.stdout, /^Harness doctor \(all\): /);
  for (const name of SUPPORTED_HARNESSES) {
    assert.match(textRes.stdout, new RegExp(`Harness doctor \\(${name}\\):`));
  }

  const claudeDirErr = await runCli(['doctor', '--harness', 'all', '--claude-dir', '/tmp'], {
    cwd: emptyCwd,
    env: fx.env,
  });
  assert.notEqual(claudeDirErr.code, 0);
  assert.match(claudeDirErr.stderr, /--claude-dir and --settings cannot be combined with --harness all/);

  const settingsErr = await runCli(['doctor', '--harness', 'all', '--settings', '/tmp/settings.json'], {
    cwd: emptyCwd,
    env: fx.env,
  });
  assert.notEqual(settingsErr.code, 0);
  assert.match(settingsErr.stderr, /--claude-dir and --settings cannot be combined with --harness all/);

  const helpRes = await runCli(['doctor', '--help'], { cwd: emptyCwd, env: fx.env });
  assert.equal(helpRes.code, 0);
  assert.match(helpRes.stdout, /--harness claude\|codex\|cursor\|copilot\|antigravity\|opencode\|all/);
});

test('harness-doctor flags stale/legacy git hooks (aw-stable, missing baked path, non-chain) and passes after reinstall', async (t) => {
  const base = await tempDir('mnema-doctor-githook-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const fx = await createHealthyFixture(base);
  await execFile('git', ['init', '-q'], { cwd: fx.projectRoot });
  const hooksDir = join(fx.projectRoot, '.git', 'hooks');
  await mkdir(hooksDir, { recursive: true });
  const postCommit = join(hooksDir, 'post-commit');

  // 1. Legacy non-chain hook referencing aw-stable and a missing path
  await writeFile(postCommit, [
    '#!/bin/sh',
    '# mnema managed hook (post-commit).',
    'f="${MNEMA_BIN:-/Users/example/.cache/aw-worktrees/aw-stable/bin/mnema.mjs}"',
    'if [ -f "$f" ] && command -v node >/dev/null 2>&1; then',
    '  node "$f" hook post-commit </dev/null >/dev/null 2>&1 || true',
    'fi',
    '',
  ].join('\n'), { mode: 0o755 });

  const staleReport = await runClaudeDoctor({
    root: fx.projectRoot,
    env: fx.env,
    claudeDir: fx.claudeDir,
    settingsPath: fx.settingsPath,
    now: fx.now,
    hookStatusFn: fx.hookStatusFn,
    scheduleStatusFn: fx.scheduleStatusFn,
    importClaudeAutoFn: fx.importClaudeAutoFn,
  });
  assert.equal(staleReport.checks.hooks.ok, false);
  assert.equal(staleReport.checks.hooks.git_hooks.checked, true);
  assert.equal(staleReport.checks.hooks.git_hooks.stale.length, 1);
  assert.ok(staleReport.checks.hooks.problems.some((p) => /Stale git hook\(s\).*hooks install --hooks git/.test(p)));

  // 2. Reinstall with portable renderGitHook using existing binScript -> passes cleanly
  await applyHooks(fx.projectRoot, { action: 'install', targets: ['git'], bin: fx.binScript, env: fx.env });
  const cleanReport = await runClaudeDoctor({
    root: fx.projectRoot,
    env: fx.env,
    claudeDir: fx.claudeDir,
    settingsPath: fx.settingsPath,
    now: fx.now,
    hookStatusFn: fx.hookStatusFn,
    scheduleStatusFn: fx.scheduleStatusFn,
    importClaudeAutoFn: fx.importClaudeAutoFn,
  });
  assert.equal(cleanReport.checks.hooks.ok, true, JSON.stringify(cleanReport.issues));
  assert.equal(cleanReport.checks.hooks.git_hooks.stale.length, 0);
});

// ---------------------------------------------------------------------------
// Unmanaged MCP entries

async function mcpDoctorHome(t) {
  const base = await tempDir('mnema-doctor-mcp-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  await mkdir(join(home, '.cursor'), { recursive: true });
  await mkdir(join(home, '.copilot'), { recursive: true });
  await mkdir(join(home, '.codex'), { recursive: true });
  const env = { HOME: home, AW_HOME: home, CODEX_HOME: join(home, '.codex'), GEMINI_CONFIG_DIR: '', XDG_CONFIG_HOME: join(home, '.config'), MNEMA_DISCOVERY: 'off' };
  return { base, home, env };
}

test('inspectUnmanagedMcp gives advisory notices for unrecorded entries and accepts recorded ones', async (t) => {
  const { inspectUnmanagedMcp } = await import('../lib/memory/harness-doctor.mjs');
  const { applyMcp } = await import('../lib/memory/mcp-install.mjs');
  const { home, env, base } = await mcpDoctorHome(t);
  const cursorFile = join(home, '.cursor', 'mcp.json');
  const claudeFile = join(home, '.claude.json');
  await writeFile(cursorFile, JSON.stringify({ mcpServers: { mnema: { command: 'mnema-mcp' } } }));
  await writeFile(claudeFile, JSON.stringify({ mcpServers: { x: { command: 'aw-memory-mcp' } } }));
  const cursor = await inspectUnmanagedMcp({ app: 'cursor', file: cursorFile, env, home });
  assert.equal(cursor[0].kind, 'unmanaged_mcp');
  assert.match(cursor[0].message, /configured in Cursor .*but not recorded by mnema setup.*nothing to do.*setup --mcp-clients cursor/);
  const claude = await inspectUnmanagedMcp({ app: 'claude-code', file: claudeFile, env, home });
  assert.match(claude[0].message, /claude mcp/);
  assert.doesNotMatch(claude[0].message, /--mcp-clients/);
  await applyMcp(join(base, 'p'), { action: 'install', clients: ['cursor'], scope: 'user', env, home });
  assert.deepEqual(await inspectUnmanagedMcp({ app: 'cursor', file: cursorFile, env, home }), []);
});

test('runCursorDoctor reports an unmanaged MCP entry as a notice and stays healthy', async (t) => {
  const base = await tempDir('mnema-doctor-cursor-mcp-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const cur = await createCursorFixture(base);
  await writeFile(join(cur.cursorDir, 'mcp.json'), JSON.stringify({ mcpServers: { mnema: { command: 'mnema-mcp' } } }));
  const report = await runHarnessDoctor({ harness: 'cursor', root: cur.projectRoot, env: cur.env, home: cur.home, now: cur.now, scheduleStatusFn: cur.scheduleStatusFn });
  const gf = report.checks.global_files;
  assert.equal(gf.ok, true);
  assert.equal(gf.findings.some((f) => f.kind === 'unmanaged_mcp'), false);
  assert.equal(gf.problems.length, 0);
  const hit = gf.notices.find((f) => f.kind === 'unmanaged_mcp');
  assert.equal(hit.app, 'cursor');
  assert.equal(hit.file, join(cur.cursorDir, 'mcp.json'));
  assert.equal(report.healthy, true, JSON.stringify(report.issues));
  assert.match(renderHarnessDoctorText(report), /Notices \(advisory\):/);
});

test('a hand-added Claude Code user entry is a notice, not a problem', async (t) => {
  const base = await tempDir('mnema-doctor-claude-mcp-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const cl = await createHealthyFixture(base);
  await writeFile(join(cl.home, '.claude.json'), JSON.stringify({ mcpServers: { mnema: { command: 'mnema-mcp' } } }));
  const report = await runClaudeDoctor({ root: cl.projectRoot, env: cl.env, home: cl.home, claudeDir: cl.claudeDir, settingsPath: cl.settingsPath, now: cl.now, hookStatusFn: cl.hookStatusFn, scheduleStatusFn: cl.scheduleStatusFn, importClaudeAutoFn: cl.importClaudeAutoFn });
  const gf = report.checks.global_files;
  assert.equal(gf.ok, true);
  assert.equal(gf.problems.length, 0);
  assert.equal(gf.notices[0].app, 'claude-code');
});

test('a corrupt mcp-clients.json gives one notice naming the file and does not flag entries', async (t) => {
  const base = await tempDir('mnema-doctor-cursor-badrec-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const cur = await createCursorFixture(base);
  await writeFile(join(cur.cursorDir, 'mcp.json'), JSON.stringify({ mcpServers: { mnema: { command: 'mnema-mcp' } } }));
  const recordFile = join(cur.home, '.mnema', 'mcp-clients.json');
  await mkdir(dirname(recordFile), { recursive: true });
  await writeFile(recordFile, 'nope');
  const report = await runHarnessDoctor({ harness: 'cursor', root: cur.projectRoot, env: cur.env, home: cur.home, now: cur.now, scheduleStatusFn: cur.scheduleStatusFn });
  const notices = report.checks.global_files.notices;
  assert.equal(notices.length, 1);
  assert.equal(notices[0].kind, 'invalid_mcp_record');
  assert.equal(notices[0].file, recordFile);
  assert.equal(report.checks.global_files.ok, true);
});

test('a recorded OpenCode MCP entry is not reported as stale; an unrecorded one still is', async (t) => {
  const base = await tempDir('mnema-doctor-oc-mcp-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const oc = await createOpenCodeFixture(base);
  const env = { ...oc.env, AW_HOME: oc.home };
  const cfg = join(oc.opencodeDir, 'opencode.json');
  await writeFile(cfg, JSON.stringify({ mcp: { mnema: { type: 'local', command: ['mnema-mcp'] } } }));
  const run = () => runOpenCodeDoctor({ root: oc.projectRoot, opencodeDir: oc.opencodeDir, env, home: oc.home, now: oc.now, scheduleStatusFn: oc.scheduleStatusFn });
  const stale = (report) => report.checks.global_files.findings.some((f) => f.kind === 'stale_opencode_mcp');
  assert.equal(stale(await run()), true, 'unrecorded entry stays stale');
  const recordDir = join(oc.home, '.mnema');
  await mkdir(recordDir, { recursive: true });
  await writeFile(join(recordDir, 'mcp-clients.json'), JSON.stringify({ version: 1, clients: { opencode: { user: { path: cfg } } } }));
  assert.equal(stale(await run()), false, 'recorded entry is wanted');
});
