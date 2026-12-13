// Phase 20 regressions for the bugs the Phase 19 pilot setup found (B1-B12 in
// the pilot setup log). Each test names its bug. Hermetic: discovery is off,
// AI providers are scripted commands, HOME and scheduler binaries are fakes.
import { execFile as execFileCallback, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { withAiOff } from './helpers/policy.mjs';
import { fromRepoRoot } from './helpers/paths.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { defaultPolicy, validatePolicy } from '../lib/memory/policy.mjs';
import { evaluateGuard } from '../lib/memory/guard.mjs';
import { normalizePolicy } from '../lib/memory/policy.mjs';
import { runAutoReview } from '../lib/memory/auto-review.mjs';
import { candidateSource, compareReviewPriority, defaultAutoReviewConfig } from '../lib/memory/auto-review-config.mjs';
import { runHook } from '../lib/memory/hooks.mjs';
import { applyHooks, DEFAULT_MEMORY_BIN, SHIM_PATH } from '../lib/memory/hook-install.mjs';
import { renderLaunchdPlist, renderUpkeepScript, scheduleContext, stableNodePath } from '../lib/memory/schedule.mjs';
import { embeddingsReserveMs, runUpkeep } from '../lib/memory/upkeep.mjs';
import { inspectProject } from '../lib/memory/scaffold.mjs';
import { runDocImport } from '../lib/memory/doc-import.mjs';

process.env.MNEMA_DISCOVERY = 'off';
// Keep project-level installs independent of any real user-level hooks.
process.env.MNEMA_USER_SETTINGS = '/nonexistent/mnema-user-settings.json';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const T0 = '2026-09-01T10:00:00Z';
const NOW = new Date('2026-09-19T12:00:00Z');

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.MNEMA_BIN;
  return { ...env, ...extra };
}

async function git(cwd, args) {
  const { stdout } = await execFile('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, env: cleanEnv() });
  return stdout.trim();
}

async function readJsonl(path) {
  const text = await readFile(path, 'utf8').catch((error) => (error.code === 'ENOENT' ? '' : Promise.reject(error)));
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function candidate(id, overrides = {}) {
  return {
    schema_version: 'project-memory.event.v1',
    id,
    type: 'script',
    scope: 'command',
    subject: id.replace(/^mem_/, '').replace(/_/g, ' '),
    statement: `Statement for ${id}.`,
    status: 'candidate',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'docs/ops.md:3', quote: 'Run the job nightly.', observed_at: T0 }],
    confidence: 'medium',
    review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
    tags: [],
    created_by: 'agent',
    created_at: T0,
    ...overrides,
  };
}

const AI_STUB = `
import { appendFileSync, readFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
appendFileSync(new URL('./ai-requests.jsonl', import.meta.url), JSON.stringify(input.request.candidate ?? {}) + '\\n');
const mode = readFileSync(new URL('./ai-mode.txt', import.meta.url), 'utf8').trim();
if (mode === 'slow') await new Promise((resolve) => setTimeout(resolve, 8000));
process.stdout.write(JSON.stringify({ verdict: 'supports', confidence: 0.95, reason: 'The excerpt states it.' }));
`;

async function project({ inbox = [], policy = {}, aiMode = null, files = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-pilot-'));
  await mkdir(join(root, 'docs'), { recursive: true });
  await writeFile(join(root, 'docs', 'ops.md'), '# Ops\n\nRun the job nightly.\n', 'utf8');
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), contents, 'utf8');
  }
  await initMemoryProject(root, { now: new Date(T0) });
  const full = { ...defaultPolicy(), ...policy };
  if (aiMode) {
    full.auto_review = { ...(policy.auto_review ?? {}), ai: { provider: 'command', command: ['node', 'ai-stub.mjs'], batch_size: 1, ...(policy.auto_review?.ai ?? {}) } };
    await writeFile(join(root, 'ai-stub.mjs'), AI_STUB, 'utf8');
    await writeFile(join(root, 'ai-mode.txt'), aiMode, 'utf8');
  }
  await writeFile(join(root, '.mnema', 'policy.yaml'), `${JSON.stringify(withAiOff(full), null, 2)}\n`, 'utf8');
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), inbox.map((item) => JSON.stringify(item)).join('\n') + (inbox.length > 0 ? '\n' : ''), 'utf8');
  return root;
}

// ---------------------------------------------------------------------------
// B1: guard bypass through command wrappers

test('B1: wrappers, shell -c, substitutions, and ssh payloads cannot hide a human-only command', () => {
  const policy = normalizePolicy({
    version: 1,
    mode: 'warn-only',
    human_only_commands: ['ssh', 'node *--send', 'systemctl start', 'pkill', 'curl *-X POST*'],
  });
  const guard = (command) => evaluateGuard([], policy, { command }).outcome;
  for (const command of [
    'ssh host',
    'env FOO=1 ssh host',
    'env -i PATH=/usr/bin ssh host',
    'time ssh host',
    'time -p ssh host',
    'nohup node scripts/close-positions.mjs --send',
    'command ssh host',
    'exec ssh host',
    'exec -a name ssh host',
    'ls hosts | xargs -I{} ssh {} uptime',
    'sudo -u deploy systemctl start worker',
    'sudo systemctl start worker',
    'nice -n 10 timeout 30s ssh host',
    "bash -c 'cd /srv && systemctl start worker'",
    'sh -lc "node scripts/withdraw.mjs --send"',
    'echo "$(ssh host date)"',
    'FOO=1 env BAR=2 nohup time ssh host',
    "ssh-agent true; ssh -i key.pem host 'pkill -f bot'",
    "ssh -p 2222 ops@host 'curl -s -X POST http://127.0.0.1:3000/api/run'",
  ]) {
    assert.equal(guard(command), 'needs_human', command);
  }
  // Quoted text and look-alikes stay allowed.
  for (const command of [
    'git commit -m "docs: the operator runs node x --send"',
    'grep -rn -- --send docs',
    'echo "ssh host"',
    'ssh-keygen -t ed25519',
    'systemctl status worker',
    'node scripts/simulate.mjs',
  ]) {
    assert.equal(guard(command), 'allow', command);
  }
});

// ---------------------------------------------------------------------------
// B2: README subject collisions

test('B2: README.md and docs/README.md facts never conflict by subject', async () => {
  const root = await project({
    files: {
      'README.md': '# Service\n\n## Rules\n\n- Always run the linter before pushing.\n',
      'docs/README.md': '# Docs\n\n## Rules\n\n- Always update the changelog with each release.\n',
    },
  });
  const imported = await runDocImport(root, { now: NOW });
  assert.equal(imported.appended, 2);
  const inbox = await readJsonl(join(root, '.mnema', 'inbox.jsonl'));
  assert.notEqual(inbox[0].subject, inbox[1].subject);
  // Accept one; the other is not escalated as a same-subject conflict.
  const [first, second] = inbox;
  const accepted = spawnSync(process.execPath, [cliPath, 'review', 'accept', first.id, '--root', root, '--reviewer', 'human'], { encoding: 'utf8', env: cleanEnv() });
  assert.equal(accepted.status, 0, accepted.stderr);
  const result = await runAutoReview(root, { now: NOW, env: cleanEnv() });
  const item = result.items.find((entry) => entry.id === second.id);
  assert.doesNotMatch(item.reason, /conflicts with/);
});

// ---------------------------------------------------------------------------
// B4: review order and cheap inventory

test('B4: a trap recorded after a large script inventory is reviewed first', async () => {
  const scripts = Array.from({ length: 30 }, (_, index) => candidate(`mem_import_script_${String(index).padStart(12, '0')}`, {
    created_by: 'importer',
    tags: ['imported', 'script'],
    created_at: '2026-09-01T09:00:00Z',
  }));
  const trap = candidate('mem_recorded_trap', { type: 'trap', scope: 'project', statement: 'Never run the nightly job twice.', created_at: '2026-09-02T09:00:00Z' });
  const root = await project({ inbox: [...scripts, trap] });
  const result = await runAutoReview(root, { now: NOW, env: cleanEnv(), limit: 3 });
  assert.equal(result.items[0].id, 'mem_recorded_trap');
  assert.equal(result.counts.deferred, 28);
  // With no reviewer configured nothing costs a call, so `--limit` means
  // exactly itself and the Phase 26 free sweep does not split the run.
  assert.deepEqual(result.free_path, { queued: 0, pending: 0 });

  // Ordering is tier, then source, then age.
  const config = defaultAutoReviewConfig();
  const order = [
    candidate('mem_c', { type: 'script', created_by: 'importer', tags: ['script'] }),
    candidate('mem_b', { type: 'invariant', created_by: 'importer', tags: ['docs'] }),
    candidate('mem_a', { type: 'invariant', created_at: '2026-09-05T00:00:00Z' }),
    candidate('mem_d', { type: 'open_question' }),
  ].sort(compareReviewPriority(config.priority)).map((item) => item.id);
  assert.deepEqual(order, ['mem_a', 'mem_b', 'mem_d', 'mem_c']);
  assert.equal(candidateSource(candidate('x', { created_by: 'importer', tags: ['git'] })), 'commits');

  // The order is configurable, and validated.
  assert.deepEqual(validatePolicy({ version: 1, auto_review: { priority: { types: [['script'], ['trap']], sources: ['scripts', 'recorded'] } } }), []);
  assert.equal(validatePolicy({ version: 1, auto_review: { priority: { types: [['trap', 'trap']], sources: ['nowhere'] } } }).length, 2);
});

test('B4: machine-verified script inventory is accepted without a reviewer call', async () => {
  const inventory = candidate('mem_import_script_000000000001', { created_by: 'importer', tags: ['imported', 'script'] });
  const retired = candidate('mem_import_script_000000000002', { created_by: 'importer', tags: ['imported', 'script', 'retired-tool'] });
  const recorded = candidate('mem_recorded_script', { statement: 'The job runs nightly.' });
  const root = await project({ inbox: [inventory, retired, recorded], aiMode: 'fast' });
  const result = await runAutoReview(root, { now: NOW, env: cleanEnv() });
  const byId = Object.fromEntries(result.items.map((item) => [item.id, item]));
  assert.equal(byId[inventory.id].decision, 'accept');
  assert.match(byId[inventory.id].reason, /no reviewer call/);
  assert.equal(byId[inventory.id].ai_ms, null);
  const calls = (await readJsonl(join(root, 'ai-requests.jsonl'))).map((item) => item.id).sort();
  assert.deepEqual(calls, [retired.id, recorded.id].sort(), 'only non-inventory and retired scripts reach the reviewer');

  // The flag turns it off.
  const strict = await project({ inbox: [inventory], aiMode: 'fast', policy: { auto_review: { inventory_without_ai: false } } });
  await runAutoReview(strict, { now: NOW, env: cleanEnv() });
  assert.equal((await readJsonl(join(strict, 'ai-requests.jsonl'))).length, 1);
});

// ---------------------------------------------------------------------------
// B5: doctor candidate count

test('B5: doctor counts the inbox candidates', async () => {
  const root = await project({ inbox: [candidate('mem_doctor_one'), candidate('mem_doctor_two')] });
  const json = spawnSync(process.execPath, [cliPath, 'doctor', '--root', root, '--json'], { encoding: 'utf8', env: cleanEnv() });
  assert.equal(json.status, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).candidates.length, 2);
  const text = spawnSync(process.execPath, [cliPath, 'doctor', '--root', root], { encoding: 'utf8', env: cleanEnv() });
  assert.match(text.stdout, /candidate records: 2/);
});

// ---------------------------------------------------------------------------
// B6: per-call review timing

test('B6: each decision records its own time and reviewer call duration', async () => {
  const root = await project({ inbox: [candidate('mem_timing_one', { statement: 'Run the job nightly.' }), candidate('mem_timing_two', { statement: 'The job runs nightly.' })], aiMode: 'fast' });
  const result = await runAutoReview(root, { now: NOW, env: cleanEnv() });
  assert.equal(result.timing.ai_calls, 2);
  assert.ok(Number.isInteger(result.timing.ai_ms));
  assert.match(result.text, /2 reviewer call\(s\)/);
  const ledger = await readJsonl(join(root, '.mnema', 'events.jsonl'));
  assert.equal(ledger.length, 2);
  for (const record of ledger) {
    assert.ok(Number.isInteger(record.review.auto_review.ai_ms), record.id);
    assert.ok(record.review.auto_review.elapsed_ms >= record.review.auto_review.ai_ms, record.id);
    assert.ok(record.review.reviewed_at >= '2026-09-19T12:00:00Z', record.id);
  }
  const validate = spawnSync(process.execPath, [cliPath, 'validate', '--root', root], { encoding: 'utf8', env: cleanEnv() });
  assert.equal(validate.status, 0, validate.stderr);
});

// ---------------------------------------------------------------------------
// B7: the time budget defers instead of escalating, and embeddings still run

test('B7: a reviewer call cut short by the run time box defers the candidate', async () => {
  const root = await project({ inbox: [candidate('mem_cut_short')], aiMode: 'slow' });
  const started = Date.now();
  const result = await runAutoReview(root, { now: NOW, env: cleanEnv(), deadline: Date.now() + 3500 });
  assert.ok(Date.now() - started < 6000);
  assert.equal(result.counts.escalated, 0);
  assert.equal(result.counts.deferred, 1);
  const [pending] = await readJsonl(join(root, '.mnema', 'inbox.jsonl'));
  assert.equal(pending.review.state, 'unreviewed', 'retried next run, not sent to a human');

  // The reviewer's own timeout (no run deadline) still escalates.
  const own = await project({ inbox: [candidate('mem_own_timeout')], aiMode: 'slow', policy: { auto_review: { ai: { timeout_ms: 1000 } } } });
  const escalated = await runAutoReview(own, { now: NOW, env: cleanEnv() });
  assert.equal(escalated.items[0].decision, 'escalate');
  assert.match(escalated.items[0].reason, /timed out|AI reviewer failed/);
});

test('B7: upkeep keeps the end of its budget for embeddings', async () => {
  assert.equal(embeddingsReserveMs(30), 5000);
  assert.equal(embeddingsReserveMs(600), 60000);
  assert.equal(embeddingsReserveMs(120), 12000);
  const root = await project({ policy: { retrieval: { adapters: { embeddings: { enabled: true, provider: 'local' } } } } });
  const result = await runUpkeep(root, { now: NOW, env: cleanEnv(), timeBudget: 30 });
  const embeddings = result.steps.find((step) => step.name === 'embeddings');
  assert.notEqual(embeddings.status, 'skipped');
});

// ---------------------------------------------------------------------------
// B8: the scheduled job survives a node upgrade and logs its runs

test('B8: the job uses a stable node path, sets PATH, and logs to the project cache', async () => {
  const prefix = await mkdtemp(join(tmpdir(), 'mnema-brew-'));
  const cellar = join(prefix, 'Cellar', 'node', '23.7.0', 'bin', 'node');
  await mkdir(join(prefix, 'Cellar', 'node', '23.7.0', 'bin'), { recursive: true });
  await mkdir(join(prefix, 'bin'), { recursive: true });
  await writeFile(cellar, '', 'utf8');
  await writeFile(join(prefix, 'bin', 'node'), '', 'utf8');
  assert.equal(stableNodePath(cellar), join(prefix, 'bin', 'node'));
  assert.equal(stableNodePath(join(prefix, 'Cellar', 'node@20', '20.1.0', 'bin', 'node')), join(prefix, 'Cellar', 'node@20', '20.1.0', 'bin', 'node'), 'no stable link: unchanged');
  assert.equal(stableNodePath('/usr/local/bin/node'), '/usr/local/bin/node');

  const home = await mkdtemp(join(tmpdir(), 'mnema-home-'));
  // The fake CLI records that the job ran it; node is gone at run time, so
  // the job must find one on its own PATH.
  const bin = join(home, 'fake-mnema.mjs');
  const ranFile = join(home, '.mnema', 'schedule', 'ran.txt');
  await writeFile(bin, `import { mkdirSync, writeFileSync } from 'node:fs';\nmkdirSync(${JSON.stringify(join(home, '.mnema', 'schedule'))}, { recursive: true });\nwriteFileSync(${JSON.stringify(ranFile)}, process.argv.slice(2).join(' '));\n`, 'utf8');
  const context = scheduleContext({ home, env: cleanEnv({ HOME: home }), node: join(prefix, 'Cellar', 'node', '1.0.0', 'bin', 'node'), bin });
  const script = renderUpkeepScript(context);
  assert.doesNotMatch(script, /upkeep --all .*\/dev\/null/, 'the run output is logged, not discarded');
  assert.match(script, /PATH='\/opt\/homebrew\/bin:\/usr\/local\/bin:/);
  assert.match(script, /command -v node/);
  assert.match(script, /\.mnema\/schedule\/upkeep\.log/);
  const plist = renderLaunchdPlist('com.mnema.upkeep', '/tmp/upkeep.sh', { hour: 3, minute: 15 }, { path: '/opt/homebrew/bin:/usr/bin', log: '/tmp/launchd.log' });
  assert.match(plist, /<key>EnvironmentVariables<\/key>\n  <dict>\n    <key>PATH<\/key>\n    <string>\/opt\/homebrew\/bin:\/usr\/bin<\/string>/);
  assert.doesNotMatch(plist, /\/dev\/null/);

  // Run the job the way launchd would: a minimal PATH that still has node's
  // directory only through the script's own PATH line.
  const path = join(home, 'job.sh');
  await writeFile(path, script, 'utf8');
  await chmod(path, 0o755);
  const nodeDir = join(process.execPath, '..');
  const run = spawnSync('/bin/sh', [path], { encoding: 'utf8', env: { HOME: home, PATH: `/usr/bin:/bin:${nodeDir}` } });
  assert.equal(run.status, 0, run.stderr);
  const log = await readFile(join(home, '.mnema', 'schedule', 'upkeep.log'), 'utf8');
  assert.match(log, /upkeep start \(/);
  assert.match(log, /upkeep exit 0/);
  assert.equal(await readFile(ranFile, 'utf8'), 'upkeep --all --background');
});

// ---------------------------------------------------------------------------
// B9: hooks in linked worktrees

test('B9: a commit in a linked worktree imports into the main checkout memory with provenance', async () => {
  const main = await mkdtemp(join(tmpdir(), 'mnema-worktree-'));
  await git(main, ['init', '-q']);
  await writeFile(join(main, 'app.js'), 'console.log(1);\n', 'utf8');
  await git(main, ['add', 'app.js']);
  await git(main, ['commit', '-q', '-m', 'Initial']);
  await initMemoryProject(main, { now: new Date(T0) });
  const policy = {
    ...defaultPolicy(),
    mode: 'block-capable',
    domains: [{ name: 'live-config', outcome: 'block', reason: 'Live config is the owner\'s.', paths: ['config/**'] }],
  };
  await writeFile(join(main, '.mnema', 'policy.yaml'), `${JSON.stringify(withAiOff(policy), null, 2)}\n`, 'utf8');
  const worktree = join(main, '.claude', 'worktrees', 'agent-one');
  await git(main, ['worktree', 'add', '-q', '-b', 'agent-one', worktree]);
  const installed = await applyHooks(main, { targets: ['git'] });
  assert.equal(installed.changes[0].result, 'created');

  // A real commit in the worktree fires the shared post-commit hook and records worktree provenance in main.
  await writeFile(join(worktree, 'feature.js'), 'export const x = 1;\n', 'utf8');
  await git(worktree, ['add', 'feature.js']);
  await git(worktree, ['commit', '-q', '-m', 'Worktree feature']);
  const wtInbox = await readJsonl(join(main, '.mnema', 'inbox.jsonl'));
  assert.equal(wtInbox.length, 1, 'worktree commit imported into main inbox');
  assert.match(wtInbox[0].statement, /Worktree feature/);
  assert.equal(wtInbox[0].origin_branch, 'agent-one');
  assert.match(wtInbox[0].origin_worktree, /agent-one$/);

  // Read-only events still use the main checkout's memory, with worktree paths.
  const env = cleanEnv({ CLAUDE_PROJECT_DIR: worktree });
  const edit = await runHook('pre-tool-use', JSON.stringify({ tool_name: 'Write', tool_input: { file_path: join(worktree, 'config', 'live.json') }, cwd: worktree }), { env, cwd: worktree, now: NOW });
  assert.equal(edit.exitCode, 2);
  assert.match(edit.stderr, /live-config/);
  const start = await runHook('session-start', JSON.stringify({ source: 'startup', cwd: worktree }), { env, cwd: worktree, now: NOW, spawnImpl: () => assert.fail('no background work from a worktree') });
  assert.equal(start.exitCode, 0);
  assert.match(start.stdout, /Project memory/);

  // A commit in the main checkout is still imported.
  await writeFile(join(main, 'main.js'), 'export const y = 2;\n', 'utf8');
  await git(main, ['add', 'main.js']);
  await git(main, ['commit', '-q', '-m', 'Main change']);
  const inbox = await readJsonl(join(main, '.mnema', 'inbox.jsonl'));
  assert.equal(inbox.length, 2);
  assert.match(inbox[1].statement, /Main change/);
  assert.equal(inbox[1].origin_worktree, undefined);
});

// ---------------------------------------------------------------------------
// B10: session-start names a command that works

test('B10: session-start names the project shim by absolute path, and the shim runs', async () => {
  const root = await project();
  // init now writes the shim itself; remove it to cover the node fallback.
  assert.ok((await stat(join(root, SHIM_PATH))).isFile());
  await rm(join(root, SHIM_PATH));
  const before = await runHook('session-start', JSON.stringify({ source: 'startup', cwd: root }), { env: cleanEnv(), cwd: root, now: NOW, spawnImpl: () => ({}) });
  assert.ok(before.stdout.includes(`node ${DEFAULT_MEMORY_BIN}`) || before.stdout.includes(`node \\"${DEFAULT_MEMORY_BIN}\\"`));

  const installed = await applyHooks(root, { targets: ['claude'] });
  assert.equal(installed.shim.result, 'created');
  const shim = join(root, SHIM_PATH);
  assert.ok((await stat(shim)).mode & 0o100);
  const after = await runHook('session-start', JSON.stringify({ source: 'startup', cwd: root }), { env: cleanEnv(), cwd: root, now: NOW, spawnImpl: () => ({}) });
  const context = JSON.parse(after.stdout).hookSpecificOutput.additionalContext;
  assert.ok(context.includes(`\`mnema\` = ${shim}`), context);
  assert.equal(context.split(shim).length - 1, 1, 'the shim path is named once; later mentions are the bare mnema');
  assert.ok(context.includes('`boot --task "<task>"`'), context);

  const ran = spawnSync(shim, ['validate', '--root', root], { encoding: 'utf8', env: cleanEnv() });
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /valid/i);

  assert.equal((await applyHooks(root, { targets: ['claude'] })).shim.result, 'unchanged');
  assert.equal((await applyHooks(root, { action: 'uninstall', targets: ['claude'] })).shim.result, 'removed');
  await assert.rejects(stat(shim), { code: 'ENOENT' });
});

// ---------------------------------------------------------------------------
// B12: the scaffold test-file count ignores nested checkouts

test('B12: the scaffold inventory does not count files in nested worktrees', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-inventory-'));
  await mkdir(join(root, 'test'), { recursive: true });
  await writeFile(join(root, 'test', 'a.test.mjs'), '', 'utf8');
  const nested = join(root, '.claude', 'worktrees', 'agent-two');
  await mkdir(join(nested, 'test'), { recursive: true });
  await writeFile(join(nested, '.git'), 'gitdir: /elsewhere/.git/worktrees/agent-two\n', 'utf8');
  await writeFile(join(nested, 'test', 'b.test.mjs'), '', 'utf8');
  const inventory = await inspectProject(root);
  assert.equal(inventory.test_files, 1);
});
