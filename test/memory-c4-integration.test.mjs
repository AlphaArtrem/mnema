import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { appendMemoryRecords, initMemoryProject, memoryPaths } from '../lib/memory/store.mjs';
import { runHook } from '../lib/memory/hooks.mjs';
import { parsePolicyText, policyPath } from '../lib/memory/policy.mjs';
import { readProjectsRegistry } from '../lib/memory/projects.mjs';
import { machineContext } from '../lib/memory/ai-config.mjs';
import { resolveAiReviewer } from '../lib/memory/ai-resolve.mjs';
import { normalizeAutoReviewConfig } from '../lib/memory/auto-review-config.mjs';

const execFile = promisify(execFileCallback);
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = join(REPO_ROOT, 'bin', 'mnema.mjs');
const noopSpawn = () => ({ on() {}, unref() {} });
process.env.MNEMA_DISCOVERY = 'off';

function baseEnv(home, extra = {}) {
  return {
    ...process.env,
    HOME: home,
    MNEMA_HOME: home,
    MNEMA_SCHEDULE: 'off',
    MNEMA_DISCOVERY: 'off',
    MNEMA_AI_PROVIDER: 'none',
    MNEMA_EMBEDDINGS_PROVIDER: 'local',
    ...extra,
  };
}

async function runCli(args, { cwd = REPO_ROOT, env = process.env } = {}) {
  try {
    const { stdout, stderr } = await execFile(process.execPath, [CLI_PATH, ...args], { cwd, env });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return {
      code: typeof error.code === 'number' ? error.code : 1,
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? '',
    };
  }
}

async function initGitRepo(dir, env) {
  await execFile('git', ['init', '-q'], { cwd: dir, env });
  await execFile('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, env });
  await execFile('git', ['config', 'user.name', 'Test User'], { cwd: dir, env });
  await writeFile(join(dir, 'README.md'), '# test repo\n', 'utf8');
  await execFile('git', ['add', 'README.md'], { cwd: dir, env });
  await execFile('git', ['commit', '-q', '-m', 'init'], { cwd: dir, env });
}

function sampleAcceptedRecord(id = 'mem_c4_int_1') {
  return {
    schema_version: 'project-memory.event.v1',
    id,
    type: 'decision',
    scope: 'project',
    subject: 'C4 integration record',
    statement: 'Keep existing store records active during C4 integration checks.',
    status: 'accepted',
    valid_from: '2026-12-13T00:00:00Z',
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'README.md', quote: 'test repo', observed_at: '2026-12-13T00:00:00Z' }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: '2026-12-13T00:00:00Z' },
    tags: [],
    created_by: 'human',
    created_at: '2026-12-13T00:00:00Z',
  };
}

test('mnema policy upgrade CLI and SessionStart fail-open upgrade preserve custom values and handle invalid JSON', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'mnema-c4-policy-cli-'));
  const home = await mkdtemp(join(tmpdir(), 'mnema-c4-policy-home-'));
  t.after(async () => {
    await rm(work, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });

  const env = baseEnv(home);
  const repoCli = join(work, 'cli-repo');
  await mkdir(repoCli, { recursive: true });
  await initMemoryProject(repoCli);

  const initialPolicy = [
    '# Project policy header',
    JSON.stringify({
      version: 1,
      mode: 'block-capable',
      context: { docs_access: 'off', human_docs: ['docs/**', 'README.md'] },
      upkeep: { catch_up_hours: 12 },
    }, null, 2),
    '',
  ].join('\n');
  await writeFile(policyPath(repoCli), initialPolicy, 'utf8');

  // Dry-run reports what would be added without touching disk.
  const dryRes = await runCli(['policy', 'upgrade', '--root', repoCli, '--dry-run', '--json'], { env });
  assert.equal(dryRes.code, 0, dryRes.stderr);
  const dryJson = JSON.parse(dryRes.stdout);
  assert.equal(dryJson.action, 'upgraded');
  assert.equal(dryJson.changed, true);
  assert.equal(dryJson.dry_run, true);
  assert.deepEqual(dryJson.added, ['freshness']);
  assert.equal(await readFile(policyPath(repoCli), 'utf8'), initialPolicy);

  // Headless reviewer refuses non-dry-run policy upgrade, allows --dry-run.
  const refused = await runCli(['policy', 'upgrade', '--root', repoCli], {
    env: { ...env, MNEMA_HEADLESS_REVIEWER: '1' },
  });
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /review\.headless_refused/);
  const allowedDry = await runCli(['policy', 'upgrade', '--root', repoCli, '--dry-run'], {
    env: { ...env, MNEMA_HEADLESS_REVIEWER: '1' },
  });
  assert.equal(allowedDry.code, 0, allowedDry.stderr);

  // Real upgrade adds only missing section and preserves custom values; re-run is idempotent.
  const upgradeRes = await runCli(['policy', 'upgrade', '--root', repoCli, '--json'], { env });
  assert.equal(upgradeRes.code, 0, upgradeRes.stderr);
  const upgradeJson = JSON.parse(upgradeRes.stdout);
  assert.equal(upgradeJson.action, 'upgraded');
  assert.equal(upgradeJson.changed, true);
  assert.deepEqual(upgradeJson.added, ['freshness']);

  const afterText = await readFile(policyPath(repoCli), 'utf8');
  assert.ok(afterText.startsWith('# Project policy header\n{'));
  const parsedAfter = parsePolicyText(afterText);
  assert.equal(parsedAfter.diagnostics.length, 0);
  assert.equal(parsedAfter.policy.mode, 'block-capable');
  assert.equal(parsedAfter.policy.context.docs_access, 'off');
  assert.deepEqual(parsedAfter.policy.context.human_docs, ['docs/**', 'README.md']);
  assert.equal(parsedAfter.policy.upkeep.catch_up_hours, 12);
  assert.equal(parsedAfter.policy.freshness.enabled, true);

  const secondRes = await runCli(['policy', 'upgrade', '--root', repoCli, '--json'], { env });
  assert.equal(secondRes.code, 0, secondRes.stderr);
  const secondJson = JSON.parse(secondRes.stdout);
  assert.equal(secondJson.action, 'unchanged');
  assert.equal(secondJson.changed, false);
  assert.deepEqual(secondJson.added, []);
  assert.equal(await readFile(policyPath(repoCli), 'utf8'), afterText);

  // Help/usage supports `mnema policy --help`.
  const helpRes = await runCli(['policy', '--help'], { env });
  assert.equal(helpRes.code, 0, helpRes.stderr);
  assert.match(helpRes.stdout, /mnema policy upgrade/);

  // SessionStart upgrades an older policy fail-open without altering stdout.
  const repoHook = join(work, 'hook-repo');
  await mkdir(repoHook, { recursive: true });
  await initMemoryProject(repoHook);
  await writeFile(policyPath(repoHook), `${JSON.stringify({ version: 1, mode: 'warn-only' }, null, 2)}\n`, 'utf8');

  const hookRes = await runHook('session-start', JSON.stringify({ session_id: 's-c4-upgrade', cwd: repoHook, source: 'startup' }), {
    root: repoHook,
    env,
    spawnImpl: noopSpawn,
  });
  assert.equal(hookRes.exitCode, 0);
  const hookOut = JSON.parse(hookRes.stdout);
  assert.match(hookOut.hookSpecificOutput.additionalContext, /memory empty/);
  const hookPolicy = parsePolicyText(await readFile(policyPath(repoHook), 'utf8'));
  assert.equal(hookPolicy.policy.context.docs_access, 'block');
  assert.equal(hookPolicy.policy.upkeep.catch_up_hours, 36);
  assert.equal(hookPolicy.policy.freshness.enabled, true);
  const hookLog = await readFile(join(repoHook, '.mnema', 'cache', 'hook.log'), 'utf8');
  assert.match(hookLog, /policy upgraded \(upgraded\): added context, upkeep, freshness/);

  // SessionStart fails open on invalid JSON policy.yaml and logs warning without touching file.
  const repoBad = join(work, 'bad-policy-repo');
  await mkdir(repoBad, { recursive: true });
  await initMemoryProject(repoBad);
  await writeFile(policyPath(repoBad), '{ bad json\n', 'utf8');

  const badHookRes = await runHook('session-start', JSON.stringify({ session_id: 's-c4-bad', cwd: repoBad, source: 'startup' }), {
    root: repoBad,
    env,
    spawnImpl: noopSpawn,
  });
  assert.equal(badHookRes.exitCode, 0);
  assert.equal(await readFile(policyPath(repoBad), 'utf8'), '{ bad json\n');
  const badLog = await readFile(join(repoBad, '.mnema', 'cache', 'hook.log'), 'utf8');
  assert.match(badLog, /policy not upgraded:/);
});

test('initMemoryProject and SessionStart register projects in projects.json, prune gone paths, and respect MNEMA_DISCOVERY=off', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'mnema-c4-reg-work-'));
  const home = await mkdtemp(join(tmpdir(), 'mnema-c4-reg-home-'));
  const prevHome = process.env.HOME;
  const prevMnemaHome = process.env.MNEMA_HOME;
  const prevDiscovery = process.env.MNEMA_DISCOVERY;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevMnemaHome === undefined) delete process.env.MNEMA_HOME;
    else process.env.MNEMA_HOME = prevMnemaHome;
    if (prevDiscovery === undefined) delete process.env.MNEMA_DISCOVERY;
    else process.env.MNEMA_DISCOVERY = prevDiscovery;
    await rm(work, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });

  const goneDir = join(work, 'gone-repo');
  const repoInit = join(work, 'init-repo');
  const repoOff = join(work, 'off-repo');
  await mkdir(repoInit, { recursive: true });
  await mkdir(repoOff, { recursive: true });

  // Seed registry with a gone path.
  await mkdir(join(home, '.mnema'), { recursive: true });
  await writeFile(
    join(home, '.mnema', 'projects.json'),
    `${JSON.stringify({
      version: 1,
      projects: [{ root: goneDir, registered_at: '2026-12-01T00:00:00Z', last_seen_at: '2026-12-01T00:00:00Z' }],
    }, null, 2)}\n`,
    'utf8',
  );

  // 1) initMemoryProject with MNEMA_DISCOVERY=off does NOT touch projects.json or prune.
  process.env.HOME = home;
  process.env.MNEMA_HOME = home;
  process.env.MNEMA_DISCOVERY = 'off';
  await initMemoryProject(repoOff);
  const regOff = await readProjectsRegistry(machineContext({ home, env: { HOME: home, MNEMA_HOME: home } }));
  assert.deepEqual(regOff.projects, []);
  const rawAfterOff = JSON.parse(await readFile(join(home, '.mnema', 'projects.json'), 'utf8'));
  assert.equal(rawAfterOff.projects[0].root, goneDir);

  // 2) initMemoryProject with discovery enabled registers repoInit and prunes goneDir.
  delete process.env.MNEMA_DISCOVERY;
  await initMemoryProject(repoInit);
  const ctx = machineContext({ home, env: { HOME: home, MNEMA_HOME: home } });
  const regAfterInit = await readProjectsRegistry(ctx);
  assert.deepEqual(regAfterInit.projects.map((p) => p.root), [repoInit]);

  // 3) SessionStart with MNEMA_DISCOVERY=off skips registration.
  const repoHookOnly = join(work, 'hook-only-repo');
  await mkdir(repoHookOnly, { recursive: true });
  process.env.MNEMA_DISCOVERY = 'off';
  await initMemoryProject(repoHookOnly);

  const hookEnvOff = baseEnv(home, { MNEMA_DISCOVERY: 'off' });
  const hookOff = await runHook('session-start', JSON.stringify({ session_id: 's-off', cwd: repoHookOnly, source: 'startup' }), {
    root: repoHookOnly,
    env: hookEnvOff,
    spawnImpl: noopSpawn,
  });
  assert.equal(hookOff.exitCode, 0);
  let regNow = await readProjectsRegistry(ctx);
  assert.equal(regNow.projects.some((p) => p.root === repoHookOnly), false);

  // 4) SessionStart with discovery enabled registers repoHookOnly.
  const hookEnvOn = baseEnv(home);
  delete hookEnvOn.MNEMA_DISCOVERY;
  const hookOn = await runHook('session-start', JSON.stringify({ session_id: 's-on', cwd: repoHookOnly, source: 'startup' }), {
    root: repoHookOnly,
    env: hookEnvOn,
    spawnImpl: noopSpawn,
  });
  assert.equal(hookOn.exitCode, 0);
  regNow = await readProjectsRegistry(ctx);
  assert.equal(regNow.projects.some((p) => p.root === repoHookOnly), true);

  // 5) `mnema schedule status --global --json` works without a project root.
  const statusRes = await runCli(['schedule', 'status', '--global', '--json'], { cwd: work, env: baseEnv(home) });
  assert.equal(statusRes.code, 0, statusRes.stderr);
  const statusJson = JSON.parse(statusRes.stdout);
  assert.equal(statusJson.projects.some((p) => p.root === repoHookOnly), true);
});

test('mnema upkeep --all --json runs non-empty stores, skips 0-byte stores, repairs setup, and prunes missing paths', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'mnema-c4-upkeep-all-'));
  const home = await mkdtemp(join(tmpdir(), 'mnema-c4-upkeep-home-'));
  t.after(async () => {
    await rm(work, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });

  const env = baseEnv(home);
  const activeRepo = join(work, 'active-repo');
  const emptyRepo = join(work, 'empty-repo');
  const missingRepo = join(work, 'missing-repo');
  const neutralCwd = join(work, 'neutral');
  await mkdir(activeRepo, { recursive: true });
  await mkdir(emptyRepo, { recursive: true });
  await mkdir(neutralCwd, { recursive: true });

  await initGitRepo(activeRepo, env);
  await initMemoryProject(activeRepo);
  await appendMemoryRecords(activeRepo, [sampleAcceptedRecord('mem_c4_upkeep_all_1')]);
  // Break pin, .gitattributes, merge driver config, and post-commit hook so upkeep --all repairs them.
  await rm(join(activeRepo, '.git', 'mnema-bin'), { force: true });
  await rm(join(activeRepo, '.gitattributes'), { force: true });
  await rm(join(activeRepo, '.git', 'hooks', 'post-commit'), { force: true });

  await initMemoryProject(emptyRepo);

  await mkdir(join(home, '.mnema'), { recursive: true });
  await writeFile(
    join(home, '.mnema', 'projects.json'),
    `${JSON.stringify({
      version: 1,
      projects: [
        { root: activeRepo, registered_at: '2026-12-01T00:00:00Z', last_seen_at: '2026-12-01T00:00:00Z' },
        { root: emptyRepo, registered_at: '2026-12-01T00:00:00Z', last_seen_at: '2026-12-01T00:00:00Z' },
        { root: missingRepo, registered_at: '2026-12-01T00:00:00Z', last_seen_at: '2026-12-01T00:00:00Z' },
      ],
    }, null, 2)}\n`,
    'utf8',
  );

  const res = await runCli(['upkeep', '--all', '--json'], { cwd: neutralCwd, env });
  assert.equal(res.code, 0, res.stderr);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.ran, 1);
  assert.equal(payload.skipped, 1);
  assert.equal(payload.failed, 0);
  assert.deepEqual(payload.pruned, [missingRepo]);

  const activeResult = payload.results.find((r) => r.root === activeRepo);
  assert.equal(activeResult?.status, 'ok');
  const emptyResult = payload.results.find((r) => r.root === emptyRepo);
  assert.equal(emptyResult?.status, 'skipped');

  // Verify repair restored pin, merge driver (.gitattributes + git config), and post-commit hook.
  assert.equal((await readFile(join(activeRepo, '.git', 'mnema-bin'), 'utf8')).trim(), CLI_PATH);
  const gitattributes = await readFile(join(activeRepo, '.gitattributes'), 'utf8');
  assert.match(gitattributes, /merge=mnema-ledger/);
  const { stdout: mergeDriver } = await execFile('git', ['config', '--get', 'merge.mnema-ledger.driver'], { cwd: activeRepo, env });
  assert.match(mergeDriver, /merge-driver/);
  const postCommit = await readFile(join(activeRepo, '.git', 'hooks', 'post-commit'), 'utf8');
  assert.match(postCommit, /post-commit/);

  // Verify background mode exits 0 even if one registered project has corrupt memory.
  const brokenRepo = join(work, 'broken-repo');
  await mkdir(brokenRepo, { recursive: true });
  await initMemoryProject(brokenRepo);
  await writeFile(memoryPaths(brokenRepo).events, 'not-json\n', 'utf8');
  await writeFile(
    join(home, '.mnema', 'projects.json'),
    `${JSON.stringify({
      version: 1,
      projects: [{ root: brokenRepo, registered_at: '2026-12-01T00:00:00Z', last_seen_at: '2026-12-01T00:00:00Z' }],
    }, null, 2)}\n`,
    'utf8',
  );
  const bgRes = await runCli(['upkeep', '--all', '--background'], { cwd: neutralCwd, env });
  assert.equal(bgRes.code, 0);
  assert.equal(bgRes.stdout, '');
  assert.match(bgRes.stderr, /mnema upkeep --all:/);
});

test('boot, boot --lite, and SessionStart emit memory empty once on 0-byte ledgers without deleting files', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'mnema-c4-empty-cli-'));
  const home = await mkdtemp(join(tmpdir(), 'mnema-c4-empty-home-'));
  t.after(async () => {
    await rm(work, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });

  const env = baseEnv(home);
  const repo = join(work, 'empty-store');
  await mkdir(repo, { recursive: true });
  const paths = await initMemoryProject(repo);

  const bootRes = await runCli(['boot', '--root', repo], { env });
  assert.equal(bootRes.code, 0, bootRes.stderr);
  assert.equal(bootRes.stdout.match(/\bmemory empty\b/g)?.length ?? 0, 1);

  const liteRes = await runCli(['boot', '--lite', '--root', repo], { env });
  assert.equal(liteRes.code, 0, liteRes.stderr);
  assert.equal(liteRes.stdout.match(/\bmemory empty\b/g)?.length ?? 0, 1);
  assert.doesNotMatch(liteRes.stdout, /Stage: none recorded/);

  const liteJsonRes = await runCli(['boot', '--lite', '--json', '--root', repo], { env });
  assert.equal(liteJsonRes.code, 0, liteJsonRes.stderr);
  const liteJson = JSON.parse(liteJsonRes.stdout);
  assert.equal(liteJson.empty, true);

  const hookLite = await runHook('session-start', JSON.stringify({ session_id: 's-empty-lite', cwd: repo, source: 'startup' }), {
    root: repo,
    env,
    spawnImpl: noopSpawn,
  });
  assert.equal(hookLite.exitCode, 0);
  const hookLiteCtx = JSON.parse(hookLite.stdout).hookSpecificOutput.additionalContext;
  assert.equal(hookLiteCtx.match(/\bmemory empty\b/g)?.length ?? 0, 1);

  // Full boot mode on SessionStart also emits 'memory empty' once.
  await writeFile(policyPath(repo), `${JSON.stringify({ version: 1, context: { boot: 'full' } }, null, 2)}\n`, 'utf8');
  const hookFull = await runHook('session-start', JSON.stringify({ session_id: 's-empty-full', cwd: repo, source: 'startup' }), {
    root: repo,
    env,
    spawnImpl: noopSpawn,
  });
  assert.equal(hookFull.exitCode, 0);
  const hookFullCtx = JSON.parse(hookFull.stdout).hookSpecificOutput.additionalContext;
  assert.equal(hookFullCtx.match(/\bmemory empty\b/g)?.length ?? 0, 1);

  assert.equal((await stat(paths.events)).size, 0);
  assert.equal((await stat(paths.inbox)).size, 0);
});

test('anthropic provider maps short CLI aliases haiku/opus to full model IDs while claude-cli keeps aliases', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'mnema-c4-ai-models-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const context = machineContext({ home, env: { HOME: home, MNEMA_HOME: home, MNEMA_DISCOVERY: 'off' }, systemDirs: [] });
  const defaults = normalizeAutoReviewConfig({}).ai;

  const anthropicDefault = await resolveAiReviewer({ ...defaults, provider: 'anthropic' }, { context });
  assert.equal(anthropicDefault.models.model, 'claude-haiku-5-5');
  assert.equal(anthropicDefault.models.escalation_model, 'claude-opus-5-6');

  const anthropicExplicit = await resolveAiReviewer({
    ...defaults,
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    escalation_model: 'claude-opus-4-1',
  }, { context });
  assert.equal(anthropicExplicit.models.model, 'claude-sonnet-4-5');
  assert.equal(anthropicExplicit.models.escalation_model, 'claude-opus-4-1');

  const anthropicSonnet = await resolveAiReviewer({ ...defaults, provider: 'anthropic', model: 'sonnet' }, { context });
  assert.equal(anthropicSonnet.models.model, 'claude-sonnet-5-6');

  const claudeCliDefault = await resolveAiReviewer({ ...defaults, provider: 'claude-cli' }, { context });
  assert.equal(claudeCliDefault.models.model, 'haiku');
  assert.equal(claudeCliDefault.models.escalation_model, 'opus');
});
