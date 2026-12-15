// Review fixes on the attempt ledger: the session-start hook stays inside the
// harness limit in full boot mode, ordinary identifiers survive redaction, a
// stray store in a linked worktree does not hide the main checkout's memory,
// and `handoff --stdin` is a write for the bare-repository refusal.
import { execFileSync, spawn } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { checkAttemptInput, writeAttempt } from '../lib/memory/attempts.mjs';

const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const T0 = '2026-09-01T10:00:00Z';

function run(args, { input, cwd } = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, MNEMA_SCHEDULE: 'off', MNEMA_DISCOVERY: 'off' };
    delete env.CLAUDE_PROJECT_DIR;
    delete env.MNEMA_BIN;
    delete env.MNEMA_ROOT;
    const child = spawn(process.execPath, [cliPath, ...args], { env, cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input ?? '');
  });
}

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const events = async (root) => (await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8')).split('\n').filter(Boolean);

// 1. Full boot mode -------------------------------------------------------

function acceptedRecord(index) {
  return {
    schema_version: 'project-memory.event.v1',
    id: `mem_fix_${index}`,
    type: index % 2 ? 'trap' : 'decision',
    scope: 'project',
    subject: `fix subject ${index}`,
    statement: `Statement ${index}: ${'long words about the pipeline and its settings '.repeat(6)}`,
    status: 'accepted',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: `docs/fix-${index}.md`, quote: 'cited source', observed_at: T0 }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 },
    tags: [],
    created_by: 'human',
    created_at: T0,
  };
}

test('session-start in full boot mode stays under 10,000 characters and keeps the attempts card', async () => {
  // A long project path makes the command lines of the boot text long, as in a deep checkout.
  const root = join(await mkdtemp(join(tmpdir(), 'mnema-fix-full-')), 'a-deeply-nested-client-workspace', 'with-a-long-project-directory-name', 'relay-pipeline-service', 'and-an-even-longer-sub-directory-for-the-service-deployment-files', 'plus-one-more-level-with-a-similarly-long-descriptive-name-here');
  await mkdir(root, { recursive: true });
  assert.equal((await run(['init', '--root', root])).code, 0);
  const policyPath = join(root, '.mnema', 'policy.yaml');
  const text = await readFile(policyPath, 'utf8');
  const comments = text.split('\n').filter((line) => line.startsWith('#'));
  const policy = JSON.parse(text.split('\n').filter((line) => !line.startsWith('#')).join('\n'));
  await writeFile(policyPath, `${[...comments, JSON.stringify({ ...policy, context: { ...(policy.context ?? {}), boot: 'full' } }, null, 2)].join('\n')}\n`);
  for (let index = 0; index < 80; index += 1) await appendFile(join(root, '.mnema', 'events.jsonl'), `${JSON.stringify(acceptedRecord(index))}\n`);
  for (let index = 0; index < 60; index += 1) {
    await writeAttempt(root, { thread: `thread-${index % 3}`, idea: `Idea number ${index} about the relay path and how its batching, retries and queue depth behave under load`, verdict: index % 3 ? 'disproved' : 'confirmed', result: `measured ${index} ms against a control of ${index + 7} ms over a long window of live traffic, n=${200 + index}, no regression seen in p99`, ref: `results/run-${index}.json` });
  }
  assert.equal((await run(['stage', 'Stage '.concat('moving the relay pipeline forward and measuring each step. '.repeat(7)), '--root', root])).code, 0);
  assert.equal((await run(['handoff', '--stdin', '--root', root], { input: 'Handoff: '.concat('next steps for the relay work and open questions. '.repeat(60)) })).code, 0);
  await appendFile(join(root, '.mnema', 'inbox.jsonl'), '{"id":"cand_1"}\n{"id":"cand_2"}\n');
  const result = await run(['hook', 'session-start', '--root', root], { input: '{"source":"startup"}' });
  assert.equal(result.code, 0, result.stderr);
  const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
  assert.ok(context.length <= 10000, `additionalContext is ${context.length} characters`);
  assert.doesNotMatch(context, /candidate\(s\) wait for review/, 'inbox counts are turn-0 notes now');
  assert.match(context, /Idea number/, 'the attempts card is still present');
});

// 2. Redaction ------------------------------------------------------------

const checked = (fields) => checkAttemptInput({ thread: 'speed', idea: 'relay', verdict: 'disproved', ...fields });

test('ordinary identifiers in --ref and --result survive redaction', () => {
  const ref = 'results/2026-12-01-batch64-lr3e4-warmup500.json';
  assert.equal(checked({ ref }).ref, ref);
  const sha = 'f3a9d4c2b1e07a6958d3c4b2a1f0e9d8c7b6a5f4';
  assert.equal(sha.length, 40);
  assert.equal(checked({ ref: sha }).ref, sha);
  assert.equal(checked({ ref: `commit ${sha.slice(0, 7)}` }).ref, `commit ${sha.slice(0, 7)}`);
  assert.equal(checked({ result: 'claude-opus-4-5-20251101 beat the control' }).result, 'claude-opus-4-5-20251101 beat the control');
  assert.equal(checked({ result: `see ${ref}` }).result, `see ${ref}`);
});

test('real secret shapes are still masked in the attempt fields', () => {
  const secrets = [
    'sk-ant-api03-AbCdEf0123456789AbCdEf0123456789',
    `ghp_${'a1B2c3D4e5'.repeat(4)}`,
    'Zm9vQmFyMTIzNDU2Nzg5MEFiQ2RFZkdoSWpLbE1u',
    'password=hunter2hunter2',
  ];
  for (const secret of secrets) {
    for (const field of ['idea', 'result', 'ref']) {
      const stored = checked({ [field]: `used ${secret} here` });
      assert.ok(!stored[field].includes(secret.replace(/^password=/, '')), `${field}: ${stored[field]}`);
      assert.match(stored[field], /\[redacted/);
    }
  }
  // A SHA-looking value outside --ref is not exempt.
  assert.match(checked({ result: 'f3a9d4c2b1e07a6958d3c4b2a1f0e9d8c7b6a5f4' }).result, /\[redacted/);
});

// 3. Worktree store -------------------------------------------------------

async function repoWithWorktree() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'mnema-fix-wt-')));
  const main = join(base, 'main');
  await mkdir(main);
  git(main, 'init', '-q', '-b', 'main');
  await writeFile(join(main, 'README.md'), 'x\n');
  git(main, 'add', 'README.md');
  git(main, 'commit', '-q', '-m', 'init');
  assert.equal((await run(['init', '--root', main])).code, 0);
  const wt = join(base, 'wt');
  git(main, 'worktree', 'add', '-q', '-b', 'feature', wt);
  return { main, wt };
}

test('an untracked store in a linked worktree does not hide the main checkout\'s memory', async () => {
  const { main, wt } = await repoWithWorktree();
  assert.equal((await run(['init', '--root', wt])).code, 0);
  const before = (await events(wt)).length;
  const written = await run(['attempt', 'Jito bundle path', '--thread', 'speed', '--verdict', 'disproved', '--result', 'slower'], { cwd: wt });
  assert.equal(written.code, 0, written.stderr);
  assert.ok((await events(main)).some((line) => line.includes('Jito bundle path')), 'the attempt went to the main checkout');
  assert.equal((await events(wt)).length, before, 'the worktree store was left alone');
  assert.match(written.stderr, new RegExp(`${join(wt, '.mnema').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(written.stderr, /ignor/i);

  // An explicit --root still wins.
  const explicit = await run(['attempt', 'Explicit root idea', '--thread', 'speed', '--verdict', 'disproved', '--result', 'slower', '--root', wt], { cwd: wt });
  assert.equal(explicit.code, 0, explicit.stderr);
  assert.ok((await events(wt)).some((line) => line.includes('Explicit root idea')));
});

test('hooks in a worktree with an untracked store use the main checkout and log the ignored store', async () => {
  const { main, wt } = await repoWithWorktree();
  assert.equal((await run(['init', '--root', wt])).code, 0);
  await run(['attempt', 'Main only idea', '--thread', 'speed', '--verdict', 'disproved', '--result', 'slower', '--root', main]);
  const input = JSON.stringify({ source: 'startup', cwd: wt });
  const result = await run(['hook', 'session-start'], { input, cwd: wt });
  assert.equal(result.code, 0, result.stderr);
  assert.match(JSON.parse(result.stdout).hookSpecificOutput.additionalContext, /Main only idea/);
  const log = await readFile(join(main, '.mnema', 'cache', 'hook.log'), 'utf8');
  assert.ok(log.includes(join(wt, '.mnema')), log);
});

test('a git-tracked store in a linked worktree is shadowed by main and records provenance on main', async () => {
  const { main, wt } = await repoWithWorktree();
  assert.equal((await run(['init', '--root', wt])).code, 0);
  git(wt, 'add', '-f', '.mnema/events.jsonl');
  git(wt, 'commit', '-q', '-m', 'track store');
  const beforeWt = (await events(wt)).length;
  const written = await run(['attempt', 'Tracked store idea', '--thread', 'speed', '--verdict', 'disproved', '--result', 'slower'], { cwd: wt });
  assert.equal(written.code, 0, written.stderr);
  assert.equal((await events(wt)).length, beforeWt, 'tracked worktree store is never written');
  const mainLines = await events(main);
  const hit = mainLines.find((line) => line.includes('Tracked store idea'));
  assert.ok(hit, 'the attempt went to the main checkout');
  const parsed = JSON.parse(hit);
  assert.equal(parsed.origin_branch, 'feature');
  assert.equal(parsed.origin_worktree, wt);
  assert.match(written.stderr, /ignoring the git-tracked store/i);
  assert.ok(written.stderr.includes(main), written.stderr);
});

// 4. Bare repository ------------------------------------------------------

test('handoff --stdin in a worktree of a bare repository is refused and creates no store', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'mnema-fix-bare-')));
  const seed = join(base, 'seed');
  await mkdir(seed);
  git(seed, 'init', '-q', '-b', 'main');
  await writeFile(join(seed, 'a.txt'), 'x\n');
  git(seed, 'add', 'a.txt');
  git(seed, 'commit', '-q', '-m', 'init');
  const bare = join(base, 'bare.git');
  git(base, 'clone', '-q', '--bare', seed, bare);
  const wt = join(base, 'wt');
  git(bare, 'worktree', 'add', '-q', wt, 'main');
  const result = await run(['handoff', '--stdin'], { input: 'x\n', cwd: wt });
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stderr, /bare repository/);
  assert.ok(!(await readdir(wt)).includes('.mnema'), 'no store was created');
});
