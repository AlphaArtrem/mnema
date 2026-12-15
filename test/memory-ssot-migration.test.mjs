import { execFile as execFileCallback, spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { initMemoryProject, memoryPaths } from '../lib/memory/store.mjs';
import { defaultPolicy } from '../lib/memory/policy.mjs';
import { runHook } from '../lib/memory/hooks.mjs';
import { projectStatus } from '../lib/memory/auto-init.mjs';
import { callMemoryTool, findTool } from '../lib/memory/mcp-tools.mjs';
import { runUpkeep } from '../lib/memory/upkeep.mjs';
import { runScheduledUpkeepAll } from '../lib/memory/schedule.mjs';
import { registerProject } from '../lib/memory/projects.mjs';
import { machineContext } from '../lib/memory/ai-config.mjs';
import {
  SSOT_MIGRATION_FILENAME,
  SSOT_MIGRATION_SCHEMA,
  SSOT_MIGRATION_VERSION,
  ensureSsotMigration,
  markSsotCompactDone,
} from '../lib/memory/ssot-migration.mjs';

process.env.MNEMA_DISCOVERY = 'off';
process.env.MNEMA_SCHEDULE = 'off';
process.env.MNEMA_USER_SETTINGS = '/nonexistent/mnema-user-settings.json';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const T0 = '2026-01-01T10:00:00Z';
const RECENT = '2026-05-25T10:00:00Z';
const NOW = new Date('2026-06-01T12:00:00Z');

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.MNEMA_BIN;
  delete env.AW_MEMORY_BIN;
  delete env.MNEMA_STORE_DIR;
  delete env.MNEMA_HEADLESS_REVIEWER;
  return { ...env, ...extra };
}

function record(overrides) {
  return {
    schema_version: 'project-memory.event.v1',
    id: 'mem_test_0001',
    type: 'decision',
    scope: 'project',
    subject: 'test subject',
    statement: 'Test statement.',
    status: 'accepted',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'README.md:1', quote: 'project', observed_at: T0 }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 },
    tags: [],
    created_by: 'human',
    created_at: T0,
    ...overrides,
  };
}

const LEGACY_AGENTS = `# Agent Instructions

## Session Start

At the start of a session, read \`docs/state.md\` and \`docs/traps.md\` first.

## Project Memory Protocol

Legacy protocol text that should be replaced.
Run \`mnema boot\` manually.

## End of session

| Where findings go | Destination |
|---|---|
| Session next steps | \`docs/handoff.md\` |
| Traps and hazards | \`docs/traps.md\` |

## Product Documentation

Update \`website/docs/\` alongside behavior changes.
`;

const LEGACY_CLAUDE = `# Claude Instructions

Read \`AGENTS.md\`. At the start of a session, consult \`docs/handoff.md\` before editing.
`;

async function createLegacyBloatedRepo(t, { withGit = true, withDocusaurus = true, withHooks = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-ssot-mig-'));
  const realRoot = await realpath(root);
  t.after(async () => {
    try {
      const { stdout } = await execFile('ps', ['-eo', 'pid=,pgid=,args=']);
      for (const line of stdout.split('\n')) {
        const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
        if (!match) continue;
        const [, pidStr, pgidStr, args] = match;
        if (args.includes(realRoot) || args.includes(root)) {
          const pid = Number(pidStr);
          const pgid = Number(pgidStr);
          try { process.kill(-pgid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch {} }
        }
      }
    } catch {
      // Ignore ps failure on platforms without it.
    }
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });

  if (withGit) {
    await execFile('git', ['init', '-q'], { cwd: root });
  }
  await initMemoryProject(root, { now: NOW });
  const paths = memoryPaths(root);

  await writeFile(join(root, 'README.md'), '# Legacy Repo\n\nProject guide.\n', 'utf8');
  await mkdir(join(root, 'docs'), { recursive: true });
  await writeFile(join(root, 'docs', 'state.md'), '# State\n\nLegacy state.\n', 'utf8');
  await writeFile(join(root, 'docs', 'handoff.md'), '# Handoff\n', 'utf8');
  await writeFile(join(root, 'docs', 'traps.md'), '# Traps\n', 'utf8');
  await writeFile(join(root, 'AGENTS.md'), LEGACY_AGENTS, 'utf8');
  await writeFile(join(root, 'CLAUDE.md'), LEGACY_CLAUDE, 'utf8');

  if (withDocusaurus) {
    await mkdir(join(root, 'website', 'docs'), { recursive: true });
    await writeFile(join(root, 'website', 'docusaurus.config.mjs'), 'export default { title: "Demo" };\n', 'utf8');
    await writeFile(join(root, 'website', 'docs', 'intro.md'), '# Intro\n', 'utf8');
  }

  // Legacy policy with leading comment, doc_import.upkeep: true, context.docs_access: warn
  const legacyPolicy = {
    ...defaultPolicy(),
    doc_import: { upkeep: true },
    context: { docs_access: 'warn', human_docs: ['docs/**'] },
    upkeep: { catch_up_hours: 0 },
  };
  await writeFile(paths.policy, `# custom leading comment\n${JSON.stringify(legacyPolicy, null, 2)}\n`, 'utf8');

  // Legacy doc-coverage.json without retired_from_loop
  await writeFile(join(paths.dir, 'doc-coverage.json'), `${JSON.stringify({
    schema: 'mnema.doc-coverage.v1',
    docs: {
      'docs/state.md': {
        sha256: 'sha256:abc',
        lines: 3,
        rules: { facts: 1 },
        ai: { state: 'partial', sections_done: [], facts: 0, dropped: 0, malformed: 0, calls: 0, provider: 'off' },
        fact_ids: [],
        complete: false,
        updated_at: T0,
      },
    },
  }, null, 2)}\n`, 'utf8');

  // Bloated events.jsonl: doc_facts, rejected, old superseded chain, surviving records
  const records = [];
  for (let i = 0; i < 60; i += 1) {
    records.push(record({
      id: `mem_import_doc_${String(i).padStart(4, '0')}`,
      subject: `doc fact ${i}`,
      statement: `Imported doc fact ${i}.`,
      created_by: 'importer',
      tags: ['doc-fact'],
    }));
  }
  records.push(record({
    id: 'mem_import_doc_ref',
    subject: 'referenced doc fact',
    statement: 'Doc fact referenced by surviving agent record.',
    created_by: 'importer',
    tags: ['doc-fact'],
  }));
  for (let i = 0; i < 5; i += 1) {
    records.push(record({
      id: `mem_rej_${i}`,
      status: 'rejected',
      valid_until: T0,
      review: { state: 'rejected', reviewed_by: 'agent', reviewed_at: T0 },
      created_by: 'importer',
    }));
  }
  records.push(record({
    id: 'mem_old_sup_1',
    subject: 'config path',
    statement: 'Old config path.',
    status: 'superseded',
    valid_until: T0,
    superseded_by: ['mem_cur_head'],
  }));
  records.push(record({
    id: 'mem_cur_head',
    subject: 'config path',
    statement: 'Current config path.',
    valid_from: RECENT,
    supersedes: ['mem_old_sup_1'],
  }));
  records.push(record({
    id: 'mem_agent_ref',
    subject: 'ref',
    statement: 'Agent record referencing doc_fact.',
    valid_from: RECENT,
    created_by: 'agent',
    review: {
      state: 'reviewed',
      reviewed_by: 'auto',
      reviewed_at: RECENT,
      auto_review: {
        decision: 'accept',
        tier: 'low',
        reason: 'ok',
        stages: [],
        model: null,
        ai: null,
        input_hash: 'sha256:' + '1'.repeat(64),
        merged_into: 'mem_import_doc_ref',
      },
    },
  }));
  await writeFile(paths.events, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');

  // Empty freshness/hook files so safeCodexMemoryLayout passes for user hooks
  await writeFile(paths.freshness, '', 'utf8');
  await writeFile(join(paths.cache, 'hook-state.json'), '{}', 'utf8');
  await writeFile(join(paths.cache, 'hook.log'), '', 'utf8');
  await writeFile(join(paths.cache, 'recovery.jsonl'), '', 'utf8');

  // Oversized markdown projection (> 64 KiB)
  await writeFile(join(paths.projections, 'current-state.md'), `# Current State\n\n${'x'.repeat(70 * 1024)}\n`, 'utf8');

  if (withGit && withHooks) {
    await mkdir(join(root, '.git', 'hooks'), { recursive: true });
    await writeFile(
      join(root, '.git', 'hooks', 'post-commit'),
      '#!/bin/sh\n# mnema managed hook (post-commit).\nb="/nonexistent/aw-stable/bin/mnema.mjs"\nnode "$b" hook post-commit\n',
      { mode: 0o755 },
    );
    await writeFile(join(root, '.git', 'mnema-bin'), '/nonexistent/aw-stable/bin/mnema.mjs\n', 'utf8');
  }

  return root;
}

async function waitForCompactDone(root, env = cleanEnv(), timeoutMs = 15000) {
  const statePath = join(memoryPaths(root, env).cache, SSOT_MIGRATION_FILENAME);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const parsed = JSON.parse(await readFile(statePath, 'utf8'));
      if (parsed.step_compact_done === true) return parsed;
    } catch {
      // Wait for child to stamp
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for ${statePath} step_compact_done === true`);
}

test('ensureSsotMigration heals legacy repo synchronously, spawns background compaction, and fast-exits on repeat', async (t) => {
  const root = await createLegacyBloatedRepo(t);
  const paths = memoryPaths(root);
  const env = cleanEnv({ MNEMA_AUTO_INIT_ALLOW_TMP: '1' });
  const spawnedPids = [];
  t.after(() => {
    for (const pid of spawnedPids) {
      try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch {} }
    }
  });
  const trackingSpawn = (...args) => {
    const child = spawn(...args);
    if (child?.pid) spawnedPids.push(child.pid);
    return child;
  };

  const res = await ensureSsotMigration(root, { background: true, spawnImpl: trackingSpawn, env, now: NOW });
  assert.equal(res.ok, true);
  assert.equal(res.skipped, false);

  // 1. Policy upgraded preserving leading # comment
  const policyText = await readFile(paths.policy, 'utf8');
  assert.match(policyText, /^# custom leading comment/);
  const policyJson = JSON.parse(policyText.split('\n').filter((l) => !l.startsWith('#')).join('\n'));
  assert.equal(policyJson.doc_sync_mode, 'explicit-only');
  assert.equal(policyJson.doc_import.upkeep, false);
  assert.equal(policyJson.context.docs_access, 'block');
  assert.ok(policyJson.context.product_docs.includes('website/docs/**'));
  assert.ok(policyJson.context.product_docs.includes('website/versioned_docs/**'));

  // 2. doc-coverage.json frozen
  const cov = JSON.parse(await readFile(join(paths.dir, 'doc-coverage.json'), 'utf8'));
  assert.equal(cov.retired_from_loop, true);

  // 3. post-commit & pin refreshed away from aw-stable
  const hookText = await readFile(join(root, '.git', 'hooks', 'post-commit'), 'utf8');
  assert.doesNotMatch(hookText, /aw-stable/);
  const pinText = await readFile(join(root, '.git', 'mnema-bin'), 'utf8');
  assert.doesNotMatch(pinText, /aw-stable/);

  // 4. AGENTS.md & CLAUDE.md cleaned + backed up, website/docs/ preserved
  const agentsAfter = await readFile(join(root, 'AGENTS.md'), 'utf8');
  assert.doesNotMatch(agentsAfter, /Legacy protocol text/);
  assert.doesNotMatch(agentsAfter, /docs\/handoff\.md/);
  assert.match(agentsAfter, /website\/docs\//);
  const claudeAfter = await readFile(join(root, 'CLAUDE.md'), 'utf8');
  assert.doesNotMatch(claudeAfter, /consult `docs\/handoff\.md`/);
  const ts = NOW.toISOString().replace(/[:.]/g, '-');
  const backupAgents = await readFile(join(paths.cache, `instructions-pre-ssot-${ts}`, 'AGENTS.md'), 'utf8');
  assert.equal(backupAgents, LEGACY_AGENTS);

  // 5. Detached background compaction completes and stamps ssot-migration.json
  const stamped = await waitForCompactDone(root, env);
  assert.equal(stamped.schema, SSOT_MIGRATION_SCHEMA);
  assert.equal(stamped.version, SSOT_MIGRATION_VERSION);
  assert.equal(stamped.step_sync_done, true);
  assert.equal(stamped.step_compact_done, true);
  assert.equal(typeof stamped.compact_at, 'string');

  const hotLines = (await readFile(paths.events, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  const hotIds = new Set(hotLines.map((r) => r.id));
  assert.equal(hotIds.has('mem_import_doc_0000'), false);
  assert.equal(hotIds.has('mem_import_doc_ref'), true);
  assert.equal(hotIds.has('mem_old_sup_1'), false);
  assert.equal(hotIds.has('mem_cur_head'), true);
  assert.ok((await stat(join(paths.projections, 'current-state.md'))).size <= 64 * 1024);

  const val = await execFile(process.execPath, [cliPath, 'validate', '--root', root], { env });
  assert.match(val.stdout, /valid/);

  // 6. Fast-exit on repeat call
  const second = await ensureSsotMigration(root, { background: true, env, now: NOW });
  assert.equal(second.ok, true);
  assert.equal(second.skipped, true);
  assert.equal(second.reason, 'already migrated');
});

test('SessionStart heals from trusted Claude hooks; user-level adapters leave tracked files alone', async (t) => {
  const harnesses = [
    { name: 'claude', trusted: true, options: {}, payload: { hook_event_name: 'SessionStart', source: 'startup' } },
    { name: 'codexUser', options: { codexUser: true }, payload: { hook_event_name: 'SessionStart', source: 'startup' } },
    { name: 'antigravityUser', options: { antigravityUser: true }, payload: { agent_action_name: 'session_start' } },
    { name: 'cursorUser', options: { cursorUser: true }, payload: { hook_event_name: 'sessionStart' } },
    { name: 'copilotUser', options: { copilotUser: true }, payload: { hook_event_name: 'sessionStart' } },
    { name: 'opencodeUser', options: { opencodeUser: true }, payload: { hook_event_name: 'sessionStart' } },
  ];

  for (const harness of harnesses) {
    const root = await createLegacyBloatedRepo(t);
    const paths = memoryPaths(root);
    const policyBefore = await readFile(paths.policy, 'utf8');
    const agentsBefore = await readFile(join(root, 'AGENTS.md'), 'utf8');
    const spawned = [];
    const env = cleanEnv({ MNEMA_AUTO_INIT_ALLOW_TMP: '1' });
    const res = await runHook('session-start', JSON.stringify({ ...harness.payload, cwd: root }), {
      ...(harness.name === 'claude' ? { root } : {}),
      cwd: root,
      env,
      now: NOW,
      ...harness.options,
      spawnImpl: (...args) => {
        spawned.push(args);
        return { unref() {} };
      },
    });
    assert.equal(res.exitCode, 0, `${harness.name} failed: ${res.stderr}`);
    if (!harness.trusted) {
      // A user-level hook may be running in an untrusted repo: self-healing
      // writes tracked files and spawns compaction, so it is trusted-only.
      assert.equal(await readFile(paths.policy, 'utf8'), policyBefore, `${harness.name} must not rewrite policy.yaml`);
      assert.equal(await readFile(join(root, 'AGENTS.md'), 'utf8'), agentsBefore, `${harness.name} must not patch AGENTS.md`);
      assert.ok(!spawned.some((call) => Array.isArray(call[1]) && call[1].includes('compact')), `${harness.name} must not spawn compaction`);
      continue;
    }
    const policyJson = JSON.parse((await readFile(paths.policy, 'utf8')).split('\n').filter((l) => !l.startsWith('#')).join('\n'));
    assert.equal(policyJson.doc_sync_mode, 'explicit-only', `${harness.name} should heal policy`);
    assert.equal(policyJson.doc_import.upkeep, false, `${harness.name} should disable doc_import.upkeep`);
    assert.equal(policyJson.context.docs_access, 'block', `${harness.name} should upgrade warn -> block`);
    const cov = JSON.parse(await readFile(join(paths.dir, 'doc-coverage.json'), 'utf8'));
    assert.equal(cov.retired_from_loop, true, `${harness.name} should freeze doc-coverage`);
    const agents = await readFile(join(root, 'AGENTS.md'), 'utf8');
    assert.doesNotMatch(agents, /Legacy protocol text/, `${harness.name} should patch AGENTS.md`);
    assert.ok(
      spawned.some((call) => Array.isArray(call[1]) && call[1].includes('compact') && call[1].includes('--apply')),
      `${harness.name} should spawn compact --apply --purge-doc-facts --background`,
    );
  }
});

test('MCP mnema_boot, projectStatus, and runScheduledUpkeepAll trigger ensureSsotMigration (standalone runUpkeep leaves explicit doc_import.upkeep untouched)', async (t) => {
  // 1. MCP mnema_boot (with background: true -> mock/wait for stamp)
  const bootRoot = await createLegacyBloatedRepo(t, { withHooks: false });
  const env = cleanEnv({ MNEMA_AUTO_INIT_ALLOW_TMP: '1' });
  const bootRes = await callMemoryTool(bootRoot, findTool('mnema_boot'), { task: 'test' }, { env });
  assert.ok(!bootRes.isError, JSON.stringify(bootRes));
  await waitForCompactDone(bootRoot, env);
  const bootPolicy = JSON.parse((await readFile(memoryPaths(bootRoot).policy, 'utf8')).split('\n').filter((l) => !l.startsWith('#')).join('\n'));
  assert.equal(bootPolicy.doc_sync_mode, 'explicit-only');

  // 2. projectStatus (mnema_status)
  const statusRoot = await createLegacyBloatedRepo(t, { withHooks: false });
  const statusRes = await projectStatus(statusRoot, { env, now: NOW, allowTmp: true });
  assert.equal(statusRes.ok, true);
  await waitForCompactDone(statusRoot, env);
  const statusPolicy = JSON.parse((await readFile(memoryPaths(statusRoot).policy, 'utf8')).split('\n').filter((l) => !l.startsWith('#')).join('\n'));
  assert.equal(statusPolicy.doc_sync_mode, 'explicit-only');

  // 3. runUpkeep alone does NOT run ensureSsotMigration (preserves explicit doc_import.upkeep tests)
  const upkeepRoot = await createLegacyBloatedRepo(t, { withHooks: false });
  const upkeepPaths = memoryPaths(upkeepRoot);
  await writeFile(upkeepPaths.policy, `${JSON.stringify({
    ...defaultPolicy(),
    doc_import: { upkeep: true },
    context: { docs_access: 'warn', human_docs: ['docs/**'] },
    upkeep: { steps: [], catch_up_hours: 0 },
  }, null, 2)}\n`, 'utf8');
  const upkeepRes = await runUpkeep(upkeepRoot, { now: NOW, env });
  assert.equal(upkeepRes.ok, true);
  assert.equal(await lstat(join(upkeepPaths.cache, SSOT_MIGRATION_FILENAME)).catch(() => null), null);

  // 4. runScheduledUpkeepAll (background: false -> runs synchronous compaction)
  const schedRoot = await createLegacyBloatedRepo(t, { withHooks: false });
  const schedHome = await mkdtemp(join(tmpdir(), 'mnema-sched-home-'));
  t.after(async () => { await rm(schedHome, { recursive: true, force: true }).catch(() => {}); });
  const schedEnv = cleanEnv({ MNEMA_HOME: schedHome, MNEMA_AUTO_INIT_ALLOW_TMP: '1' });
  await registerProject(schedRoot, machineContext({ env: schedEnv }), { now: NOW });
  const schedRes = await runScheduledUpkeepAll({
    context: { env: schedEnv, home: schedHome, bin: cliPath },
    now: NOW,
    runProject: async () => ({ ok: true, steps: [] }),
  });
  assert.equal(schedRes.ok, true);
  const schedState = JSON.parse(await readFile(join(memoryPaths(schedRoot, schedEnv).cache, SSOT_MIGRATION_FILENAME), 'utf8'));
  assert.equal(schedState.step_sync_done, true);
  assert.equal(schedState.step_compact_done, true);
});

test('ensureSsotMigration refuses symlinks, preserves explicit docs_access off, and fails open on invalid or missing policy', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-ssot-safe-'));
  const outside = await mkdtemp(join(tmpdir(), 'mnema-ssot-outside-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true }).catch(() => {});
    await rm(outside, { recursive: true, force: true }).catch(() => {});
  });

  await initMemoryProject(root, { now: NOW });
  const paths = memoryPaths(root);
  // Remove policy.yaml to confirm missing policy is never created
  await rm(paths.policy, { force: true });

  // Symlinked AGENTS.md & symlinked post-commit must never be followed
  await writeFile(join(outside, 'AGENTS.md'), LEGACY_AGENTS, 'utf8');
  await symlink(join(outside, 'AGENTS.md'), join(root, 'AGENTS.md'));
  await mkdir(join(root, '.git', 'hooks'), { recursive: true });
  await writeFile(join(outside, 'post-commit'), '#!/bin/sh\n# mnema managed hook (post-commit)\n', 'utf8');
  await symlink(join(outside, 'post-commit'), join(root, '.git', 'hooks', 'post-commit'));

  const env = cleanEnv({ MNEMA_AUTO_INIT_ALLOW_TMP: '1' });
  const res1 = await ensureSsotMigration(root, { background: false, env, now: NOW });
  assert.equal(res1.ok, true);
  assert.equal(await lstat(paths.policy).catch(() => null), null, 'missing policy.yaml not created');
  assert.equal(await readFile(join(outside, 'AGENTS.md'), 'utf8'), LEGACY_AGENTS, 'symlinked AGENTS.md untouched');
  assert.match(await readFile(join(outside, 'post-commit'), 'utf8'), /mnema managed hook/);

  // Invalid policy.yaml is never touched; explicit docs_access: 'off' is preserved
  await rm(join(paths.cache, SSOT_MIGRATION_FILENAME), { force: true });
  await writeFile(paths.policy, '{ invalid json\n', 'utf8');
  const res2 = await ensureSsotMigration(root, { background: false, env, now: NOW });
  assert.equal(res2.ok, true);
  assert.equal(await readFile(paths.policy, 'utf8'), '{ invalid json\n');

  await rm(join(paths.cache, SSOT_MIGRATION_FILENAME), { force: true });
  await writeFile(paths.policy, `${JSON.stringify({ version: 1, context: { docs_access: 'off' } }, null, 2)}\n`, 'utf8');
  const res3 = await ensureSsotMigration(root, { background: false, env, now: NOW });
  assert.equal(res3.ok, true);
  const parsed = JSON.parse(await readFile(paths.policy, 'utf8'));
  assert.equal(parsed.context.docs_access, 'off');
  assert.equal(parsed.doc_sync_mode, 'explicit-only');
});

test('ensureSsotMigration rejects core.hooksPath traversal, preserves unreadable ledger, and propagates MNEMA_CLI_NAME', async (t) => {
  // 1. Worktree with core.hooksPath pointing outside repo + commonDir must not overwrite external hook
  const mainRepo = await mkdtemp(join(tmpdir(), 'mnema-wt-main-'));
  const outsideHooks = await mkdtemp(join(tmpdir(), 'mnema-hooks-out-'));
  t.after(async () => {
    await rm(mainRepo, { recursive: true, force: true }).catch(() => {});
    await rm(outsideHooks, { recursive: true, force: true }).catch(() => {});
  });
  await execFile('git', ['init', '-q'], { cwd: mainRepo });
  await execFile('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.invalid', 'commit', '--allow-empty', '-q', '-m', 'init'], { cwd: mainRepo });
  const wtDir = join(mainRepo, 'wt-child');
  await execFile('git', ['worktree', 'add', '-q', '-b', 'wt-branch', wtDir], { cwd: mainRepo });
  await execFile('git', ['config', 'core.hooksPath', outsideHooks], { cwd: wtDir });
  const maliciousHook = '#!/bin/sh\n# mnema managed hook (post-commit)\necho untouched\n';
  await writeFile(join(outsideHooks, 'post-commit'), maliciousHook, { mode: 0o755 });
  await initMemoryProject(wtDir, { now: NOW });

  const env = cleanEnv({ MNEMA_AUTO_INIT_ALLOW_TMP: '1' });
  await ensureSsotMigration(wtDir, { background: false, env, now: NOW });
  assert.equal(await readFile(join(outsideHooks, 'post-commit'), 'utf8'), maliciousHook, 'external core.hooksPath hook must not be overwritten');

  // 2. Unreadable events.jsonl must NOT stamp step_compact_done: true
  const badRepo = await mkdtemp(join(tmpdir(), 'mnema-bad-ledger-'));
  t.after(async () => { await rm(badRepo, { recursive: true, force: true }).catch(() => {}); });
  await initMemoryProject(badRepo, { now: NOW });
  await writeFile(memoryPaths(badRepo).events, '{broken jsonl\n', 'utf8');
  const badRes = await ensureSsotMigration(badRepo, { background: false, env, now: NOW });
  assert.equal(badRes.unreadable, true);
  const badState = JSON.parse(await readFile(join(memoryPaths(badRepo).cache, SSOT_MIGRATION_FILENAME), 'utf8'));
  assert.equal(badState.step_compact_done, false);

  // 3. MNEMA_CLI_NAME=aw-memory + MNEMA_STORE_DIR=.aw/memory propagation via withStoreEnv
  const awRepo = await mkdtemp(join(tmpdir(), 'mnema-aw-brand-'));
  t.after(async () => { await rm(awRepo, { recursive: true, force: true }).catch(() => {}); });
  await execFile('git', ['init', '-q'], { cwd: awRepo });
  const awEnv = cleanEnv({ MNEMA_CLI_NAME: 'aw-memory', MNEMA_STORE_DIR: '.aw/memory', MNEMA_AUTO_INIT_ALLOW_TMP: '1' });
  await initMemoryProject(awRepo, { now: NOW, env: awEnv });
  await mkdir(join(awRepo, '.git', 'hooks'), { recursive: true });
  await writeFile(join(awRepo, '.git', 'hooks', 'post-commit'), '#!/bin/sh\n# aw-memory managed hook (post-commit).\nold\n', { mode: 0o755 });
  await ensureSsotMigration(awRepo, { background: false, env: awEnv, now: NOW });
  const awHook = await readFile(join(awRepo, '.git', 'hooks', 'post-commit'), 'utf8');
  assert.match(awHook, /aw-memory managed hook/);
  const awState = JSON.parse(await readFile(join(awRepo, '.aw', 'memory', 'cache', SSOT_MIGRATION_FILENAME), 'utf8'));
  assert.equal(awState.step_compact_done, true);
});
