// Upkeep, store and watchdog faults found by the seventh review: one failed upgrade
// step stopping the rest, inactive records kept forever, a merged-back candidate,
// a schedule status about the wrong CLI, stale coverage gaps, and warnings that a
// small context window never reached.
import { execFile as execFileCallback } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { projectStatus } from '../lib/memory/auto-init.mjs';
import * as contextConfig from '../lib/memory/context-config.mjs';
import * as contextUsage from '../lib/memory/context-usage.mjs';
import { DEFAULT_SHARED_STORE } from '../lib/memory/federation.mjs';
import { runHook } from '../lib/memory/hooks.mjs';
import { defaultPolicy } from '../lib/memory/policy.mjs';
import { runReconcile } from '../lib/memory/reconcile.mjs';
import { memoryGapNote, readReconcileState, writeReconcileState } from '../lib/memory/reconcile-state.mjs';
import { compactApply } from '../lib/memory/retention.mjs';
import { installCiWorkflow, renderUpkeepScript, scheduleContext, scheduleStatus } from '../lib/memory/schedule.mjs';
import { ensureSsotMigration, markSsotCompactDone } from '../lib/memory/ssot-migration.mjs';
import { initMemoryProject, memoryPaths, readMemoryCorpus } from '../lib/memory/store.mjs';

process.env.MNEMA_DISCOVERY = 'off';
process.env.MNEMA_SCHEDULE = 'off';
process.env.MNEMA_USER_SETTINGS = '/nonexistent/mnema-user-settings.json';

const execFile = promisify(execFileCallback);
const T0 = '2026-01-01T10:00:00Z';
const NOW = new Date('2026-06-01T12:00:00Z');
const later = (minutes) => new Date(NOW.getTime() + minutes * 60_000);

async function tempDir(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'mnema-upkeep-fixes-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function record(id, overrides = {}) {
  return {
    schema_version: 'project-memory.event.v1', id, type: 'decision', scope: 'project',
    subject: `subject ${id}`, statement: `Statement of ${id}.`, status: 'accepted',
    valid_from: T0, valid_until: null, supersedes: [], superseded_by: [],
    evidence: [{ kind: 'file', ref: 'README.md:1', quote: 'project', observed_at: T0 }],
    confidence: 'high', review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 },
    tags: [], created_by: 'human', created_at: T0, ...overrides,
  };
}

const jsonl = (records) => records.map((item) => `${JSON.stringify(item)}\n`).join('');

async function project(t, { records = [], inbox = [], policy = null } = {}) {
  const root = await tempDir(t);
  await initMemoryProject(root, { now: NOW });
  const paths = memoryPaths(root);
  await writeFile(join(root, 'README.md'), '# project\n');
  await writeFile(paths.events, jsonl(records));
  await writeFile(paths.inbox, jsonl(inbox));
  if (policy) await writeFile(paths.policy, JSON.stringify({ ...defaultPolicy(), ...policy }, null, 2));
  return { root, paths };
}

const readPolicy = async (paths) => JSON.parse((await readFile(paths.policy, 'utf8')).split('\n').filter((line) => !line.startsWith('#')).join('\n'));

// ---------------------------------------------------------------------------
// Store upgrade

const LEGACY_AGENTS = '# Agents\n\nAt the start of a session, read `docs/handoff.md` first.\n\n## Project Memory Protocol\n\nLegacy protocol text.\n';

test('a failed upgrade step is reported, does not stop the others, and runs again an hour later', async (t) => {
  const { root, paths } = await project(t, { policy: { doc_sync_mode: undefined, doc_import: { upkeep: true }, context: { docs_access: 'warn' } } });
  await writeFile(join(root, 'AGENTS.md'), LEGACY_AGENTS);
  await writeFile(join(paths.dir, 'doc-coverage.json'), JSON.stringify({ schema: 'mnema.doc-coverage.v1', docs: {} }));
  // The policy step writes through a temporary file beside it, which a read-only folder refuses.
  await chmod(paths.dir, 0o555);
  const run = (now) => ensureSsotMigration(root, { skipCompact: true, now });

  const first = await run(NOW).finally(() => chmod(paths.dir, 0o755));
  assert.deepEqual(first.sync_errors.map((item) => item.split(':')[0]), ['policy', 'doc coverage']);
  assert.equal(first.state.step_sync_done, false);
  assert.doesNotMatch(await readFile(join(root, 'AGENTS.md'), 'utf8'), /Legacy protocol text/, 'the later step still ran');

  assert.equal((await run(later(30))).skipped, true);
  assert.equal((await readPolicy(paths)).context.docs_access, 'warn');
  const stamped = await markSsotCompactDone(root, { now: later(31) });
  assert.equal(stamped.step_sync_done, false, 'finishing the compaction does not mark the failed steps as done');

  const retried = await run(later(61));
  assert.equal(retried.sync_errors, undefined);
  assert.equal(retried.state.step_sync_done, true);
  assert.equal(retried.state.sync_errors, undefined);
  assert.equal((await readPolicy(paths)).context.docs_access, 'block');
  assert.equal((await run(later(62))).reason, 'already migrated');
});

test('session start logs a failed upgrade step', async (t) => {
  const { root, paths } = await project(t, { policy: { doc_sync_mode: undefined, upkeep: { catch_up_hours: 0 } } });
  await writeFile(join(paths.dir, 'doc-coverage.json'), JSON.stringify({ schema: 'mnema.doc-coverage.v1', docs: {} }));
  await chmod(paths.dir, 0o555);
  try {
    await runHook('session-start', JSON.stringify({ session_id: 's', cwd: root, source: 'startup' }), { root, now: NOW, spawnImpl: () => ({ unref() {} }) });
  } finally {
    await chmod(paths.dir, 0o755);
  }
  assert.match(await readFile(join(paths.cache, 'hook.log'), 'utf8'), /store upgrade incomplete, retried later: .*doc coverage: /);
});

test('a policy that was upgraded before keeps the choices its owner made since', async (t) => {
  const { root, paths } = await project(t, { policy: { doc_sync_mode: 'explicit-only', doc_import: { upkeep: true }, context: { docs_access: 'warn' } } });
  await ensureSsotMigration(root, { skipCompact: true, now: NOW });
  const policy = await readPolicy(paths);
  assert.deepEqual([policy.doc_import.upkeep, policy.context.docs_access], [true, 'warn']);
});

// ---------------------------------------------------------------------------
// Store

test('an upgraded project whose owner turned document upkeep on keeps it, also without the cache stamp', async (t) => {
  const { root, paths } = await project(t, { policy: { doc_sync_mode: 'explicit-only', doc_import: { upkeep: true } } });
  const coverage = join(paths.dir, 'doc-coverage.json');
  await writeFile(coverage, JSON.stringify({ schema: 'mnema.doc-coverage.v1', docs: {} }));
  await ensureSsotMigration(root, { background: false, now: NOW });
  assert.equal(JSON.parse(await readFile(coverage, 'utf8')).retired_from_loop, undefined);
});

test('a document step that failed is done on the retry, although the policy is upgraded by then', async (t) => {
  const { root, paths } = await project(t, { policy: { doc_sync_mode: undefined, doc_import: { upkeep: true } } });
  const coverage = join(paths.dir, 'doc-coverage.json');
  await writeFile(coverage, JSON.stringify({ schema: 'mnema.doc-coverage.v1', docs: {} }));
  await ensureSsotMigration(root, { background: false, now: NOW });
  const state = join(paths.cache, 'ssot-migration.json');
  await writeFile(state, JSON.stringify({ ...JSON.parse(await readFile(state, 'utf8')), step_sync_done: false, sync_errors: ['doc coverage: EACCES'], sync_failed_at: NOW.toISOString() }));
  await writeFile(coverage, JSON.stringify({ schema: 'mnema.doc-coverage.v1', docs: {} }));
  await ensureSsotMigration(root, { background: false, now: later(61) });
  assert.equal(JSON.parse(await readFile(coverage, 'utf8')).retired_from_loop, true);
});

test('compaction keeps a retired script that the guard still warns about', async (t) => {
  const retired = (id, overrides) => record(id, { type: 'script', status: 'retired', ...overrides });
  const { root, paths } = await project(t, { records: [retired('mem_retired_open'), retired('mem_retired_closed', { valid_until: T0 }), record('mem_current')] });
  assert.equal((await compactApply(root, { now: NOW })).ok, true);
  const hot = (await readFile(paths.events, 'utf8')).trim().split('\n').map((line) => JSON.parse(line).id);
  assert.deepEqual(hot, ['mem_retired_open', 'mem_current']);
});

test('an inbox line of a record that is already in the ledger is not read twice', async (t) => {
  const candidate = (id) => record(id, { status: 'candidate', review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null } });
  const { root } = await project(t, { records: [record('mem_both')], inbox: [candidate('mem_both'), candidate('mem_new')] });
  const { records } = await readMemoryCorpus(root);
  assert.deepEqual(records.map((item) => [item.id, item.status]), [['mem_both', 'accepted'], ['mem_new', 'candidate']]);
});

test('the status of a linked worktree in an excluded folder is about the main checkout', async (t) => {
  const base = await tempDir(t);
  const home = join(base, 'home');
  const repo = join(base, 'repo');
  const worktree = join(home, '.cache', 'worktrees', 'one');
  await mkdir(dirname(worktree), { recursive: true });
  await mkdir(repo);
  const git = (...args) => execFile('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo });
  await git('init', '-q');
  await git('commit', '-q', '--allow-empty', '-m', 'one');
  await initMemoryProject(repo, { now: NOW });
  await git('worktree', 'add', '-q', worktree, '-b', 'side');
  const env = { ...process.env, HOME: home, MNEMA_HOME: home, MNEMA_AUTO_INIT_ALLOW_TMP: '1' };
  const status = await projectStatus(worktree, { env, now: NOW });
  assert.deepEqual([status.root, status.status, status.excluded], [repo, 'initialized', false]);
  await assert.rejects(stat(join(worktree, '.mnema')), { code: 'ENOENT' });

  const plain = join(home, '.cache', 'plain');
  await mkdir(plain);
  assert.equal((await projectStatus(plain, { env, now: NOW })).status, 'excluded');
});

test('the default shared store is not inside a project store', () => {
  assert.equal(DEFAULT_SHARED_STORE, join(homedir(), '.mnema-shared-memory'));
});

// ---------------------------------------------------------------------------
// Schedule

async function scheduled(t, bin, platform = process.platform) {
  const home = await tempDir(t);
  const context = scheduleContext({ env: { HOME: home, PATH: process.env.PATH }, home, bin, platform, bins: { launchctl: 'false', crontab: 'false', systemctl: 'false', schtasks: 'false' } });
  const { path } = (await scheduleStatus(null, { context })).script;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, renderUpkeepScript(context));
  return { home, context, path };
}

test('schedule status names the CLI the installed job runs, not the one that asks', async (t) => {
  for (const platform of ['darwin', 'win32']) {
    const { context } = await scheduled(t, '/gone/with "$pace%/mnema.mjs'.replace(platform === 'win32' ? '"' : '', ''), platform);
    const status = await scheduleStatus(null, { context: { ...context, bin: process.execPath } });
    assert.equal(status.bin, context.bin, platform);
    assert.equal(status.bin_exists, false);
  }
});

test('a scheduled run whose CLI is gone says so in its log', { skip: process.platform === 'win32' }, async (t) => {
  const { home, path } = await scheduled(t, '/gone/mnema.mjs');
  await execFile('/bin/sh', [path], { env: { HOME: home, PATH: process.env.PATH } });
  const log = await readFile(join(dirname(path), 'upkeep.log'), 'utf8');
  assert.match(log, /^\S+Z upkeep skipped: CLI not found at \/gone\/mnema\.mjs\n$/);
});

test('the AW upkeep workflow checks out the submodule its CLI needs', async (t) => {
  const { root } = await project(t);
  const env = { ...process.env, MNEMA_CLI_NAME: 'aw-memory', MNEMA_STORE_DIR: '.aw/memory' };
  const { changes } = await installCiWorkflow(root, { env });
  assert.match(await readFile(join(root, changes[0].path), 'utf8'), /path: \.aw-cli\n\s+submodules: true\n/);
});

// ---------------------------------------------------------------------------
// Coverage gaps

const gap = (doc) => ({ doc, heading: 'Launcher startup floor', topic: 'launcher startup floor', start: 1, end: 9 });
const covered = { sha256: 'sha256:x', lines: 1, ai: { sections_done: [] }, fact_ids: [], complete: true };

async function gapProject(t, coverage = {}) {
  const { root, paths } = await project(t, { policy: { auto_review: { ai: { provider: 'command', command: [process.execPath, '-e', 'process.stdout.write("{}")'] } } } });
  await mkdir(join(root, 'docs'));
  for (const name of ['a', 'b']) await writeFile(join(root, 'docs', `${name}.md`), '# Notes\n');
  await writeFile(join(paths.dir, 'doc-coverage.json'), JSON.stringify({ schema: 'mnema.doc-coverage.v1', docs: { 'docs/a.md': covered, 'docs/b.md': covered }, ...coverage }));
  await writeReconcileState(root, { facts: {}, gaps: [gap('docs/a.md'), gap('docs/b.md'), gap('docs/removed.md')] });
  return root;
}

test('a gap that closed is cleared, and a run for one document keeps the gaps of the others', async (t) => {
  const root = await gapProject(t);
  const gaps = async () => (await readReconcileState(root)).gaps.map((item) => item.doc);
  const scoped = await runReconcile(root, { paths: ['docs/a.md'], now: NOW });
  assert.equal(scoped.live_state?.ran, true, JSON.stringify(scoped.live_state ?? scoped));
  assert.deepEqual(await gaps(), ['docs/b.md']);
  await runReconcile(root, { now: NOW });
  assert.deepEqual(await gaps(), []);
});

test('no gap is noted once the documents left the loop', async (t) => {
  assert.match(await memoryGapNote(await gapProject(t), 'launcher startup floor'), /Coverage gap/);
  assert.equal(await memoryGapNote(await gapProject(t, { retired_from_loop: true }), 'launcher startup floor'), null);
});

// ---------------------------------------------------------------------------
// Context warnings

test('default warning thresholds fit the context window, and chosen ones stay', () => {
  const defaults = contextConfig.defaultContextConfig().watchdog;
  assert.deepEqual(contextConfig.watchdogThresholds(defaults, null), { warn: 150_000, handoff: 200_000 });
  assert.deepEqual(contextConfig.watchdogThresholds(defaults, 1_000_000), { warn: 150_000, handoff: 200_000 });
  assert.deepEqual(contextConfig.watchdogThresholds(defaults, 200_000), { warn: 150_000, handoff: 170_000 });
  assert.deepEqual(contextConfig.watchdogThresholds(defaults, 100_000), { warn: 75_000, handoff: 85_000 });
  assert.deepEqual(contextConfig.watchdogThresholds({ warn: 90_000, handoff: 120_000 }, 100_000), { warn: 90_000, handoff: 120_000 });
  assert.deepEqual(contextConfig.watchdogThresholds({ warn: 90_000, handoff: 200_000 }, 100_000), { warn: 85_000, handoff: 85_000 });
});

test('the window of a Claude session is where the app compacts', async (t) => {
  const dir = await tempDir(t);
  const settings = join(dir, 'settings.json');
  const usage = { app: 'claude', window: null, model: 'model-a' };
  const env = { CLAUDE_CONFIG_DIR: dir };
  assert.equal(await contextUsage.contextWindow(usage, { env }), null);
  await writeFile(settings, JSON.stringify({ autoCompactWindow: 300_000, modelSettings: { 'model-a': { autoCompactWindow: 120_000 } } }));
  assert.equal(await contextUsage.contextWindow(usage, { env }), 120_000);
  assert.equal(await contextUsage.contextWindow({ ...usage, model: 'model-b' }, { env }), 300_000);
  assert.equal(await contextUsage.contextWindow(usage, { env: { ...env, CLAUDE_CODE_AUTO_COMPACT_WINDOW: '90000' } }), 90_000);
  assert.equal(await contextUsage.contextWindow({ ...usage, window: 80_000 }, { env }), 80_000);
  assert.equal(await contextUsage.contextWindow({ app: 'codex', window: 256_000 }, { env }), 256_000);
  await writeFile(settings, 'not json');
  assert.equal(await contextUsage.contextWindow(usage, { env }), null);
});

test('the handoff reminder comes before a 200K window is full', async (t) => {
  const { root } = await project(t);
  const transcript = join(root, 'transcript.jsonl');
  const line = { type: 'assistant', message: { role: 'assistant', model: 'model-a', content: [], usage: { input_tokens: 175_000 } } };
  await writeFile(transcript, `${JSON.stringify(line)}\n`);
  assert.equal((await contextUsage.readContextUsage(transcript)).model, 'model-a');
  const prompt = async (session, env) => (await runHook('user-prompt-submit', JSON.stringify({
    session_id: session, transcript_path: transcript, cwd: root, prompt: 'go on',
  }), { root, env: { ...process.env, ...env } })).stdout;
  assert.match(await prompt('small', { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000' }), /run `mnema handoff` now/);
  assert.doesNotMatch(await prompt('large', { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000' }), /run `mnema handoff` now/);
});
