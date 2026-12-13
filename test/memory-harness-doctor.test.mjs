import { execFile as execFileCallback } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import {
  SUPPORTED_HARNESSES,
  renderHarnessDoctorText,
  runClaudeDoctor,
  runHarnessDoctor,
} from '../lib/memory/harness-doctor.mjs';
import { hookCommand } from '../lib/memory/hook-install.mjs';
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
];

async function tempDir(prefix = 'mnema-harness-doctor-') {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}

async function runCli(args, { cwd = fromRepoRoot(), env } = {}) {
  try {
    const { stdout, stderr } = await execFile(process.execPath, [cliPath, ...args], {
      cwd,
      env: { ...process.env, MNEMA_DISCOVERY: 'off', ...env },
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

test('SUPPORTED_HARNESSES lists claude and runHarnessDoctor rejects unknown harness', async () => {
  assert.deepEqual(SUPPORTED_HARNESSES, ['claude']);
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
  assert.equal(missingReport.checks.auto_compact_window.ok, false);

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
  assert.equal(byRoot.get(emptyRepo).ok, false);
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
  assert.ok(findings.some((f) => f.kind === 'non_aw_agent' && f.file === 'agents/custom-agent.md'));
  assert.ok(!findings.some((f) => f.file.endsWith('.bak')));
  assert.ok(findings.some((f) => f.kind === 'non_aw_rule' && f.file === 'rules/nested/custom-rule.md'));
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
  assert.equal(report.checks.global_files.ok, false);
  assert.ok(report.checks.global_files.findings.some((f) => f.kind === 'non_aw_agent' && f.file === 'agents/custom-project.md'));
});
