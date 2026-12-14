// Which project memory the CLI uses when --root is not given: the nearest
// .mnema up to the git toplevel, else the main checkout, never a new
// store inside a subfolder or a linked worktree.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { resolveHookTarget } from '../lib/memory/hooks.mjs';
import { isStore, resolveCliRoot } from '../lib/memory/memory-root.mjs';
import { getBranchMergeState, gitTreeFileExists, readGitBlob, readGitProvenance } from '../lib/memory/git-provenance.mjs';
import { validateMemoryRecord } from '../lib/memory/validate.mjs';
import { readHookState } from '../lib/memory/hook-state.mjs';

const cliPath = fromRepoRoot('bin', 'mnema.mjs');

function run(args, { cwd }) {
  return new Promise((resolve) => {
    const env = { ...process.env, MNEMA_SCHEDULE: 'off', MNEMA_DISCOVERY: 'off' };
    delete env.CLAUDE_PROJECT_DIR;
    delete env.MNEMA_BIN;
    const child = spawn(process.execPath, [cliPath, ...args], { env, cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end('');
  });
}

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
}

// A git repo with one commit; `withMemory` also initialises .mnema.
async function repo({ withMemory = true } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mnema-root-')));
  git(root, 'init', '-q');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'init');
  if (withMemory) assert.equal((await run(['init', '--root', root], { cwd: root })).code, 0);
  return root;
}

async function worktreeOf(main, name = 'wt') {
  const path = join(await realpath(await mkdtemp(join(tmpdir(), 'mnema-root-wt-'))), name);
  git(main, 'worktree', 'add', '-q', '-b', `b-${name}`, path);
  return path;
}

// A linked worktree's own store (even if git-tracked) is always shadowed by
// the main checkout's store.
function trackStore(wt) {
  git(wt, 'add', '-f', '.mnema/events.jsonl');
  git(wt, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'track store');
}

async function ledger(root) {
  return readFile(join(root, '.mnema', 'events.jsonl'), 'utf8');
}

test('a linked worktree without memory writes the main checkout', async () => {
  const main = await repo();
  const wt = await worktreeOf(main);
  const result = await run(['attempt', 'try wide spread', '--thread', 't1', '--verdict', 'running'], { cwd: wt });
  assert.equal(result.code, 0, result.stderr);
  assert.match(await ledger(main), /try wide spread/);
  assert.equal(existsSync(join(wt, '.mnema')), false);
  assert.match(result.stderr, /mnema: using project memory at .* \(main-checkout\)/);
  assert.doesNotMatch(result.stdout, /using project memory/);
});

test('a subfolder writes the toplevel memory', async () => {
  const main = await repo();
  const sub = join(main, 'a', 'b');
  await mkdir(sub, { recursive: true });
  const result = await run(['attempt', 'try sub idea', '--thread', 't1', '--verdict', 'running'], { cwd: sub });
  assert.equal(result.code, 0, result.stderr);
  assert.match(await ledger(main), /try sub idea/);
  assert.equal(existsSync(join(sub, '.mnema')), false);
});

test('a worktree with a tracked store is shadowed by the main checkout', async () => {
  const main = await repo();
  const wt = await worktreeOf(main);
  assert.equal((await run(['init', '--root', wt], { cwd: wt })).code, 0);
  trackStore(wt);
  const result = await run(['attempt', 'shadowed store idea', '--thread', 't1', '--verdict', 'running'], { cwd: wt });
  assert.equal(result.code, 0, result.stderr);
  assert.match(await ledger(main), /shadowed store idea/);
  assert.doesNotMatch(await ledger(wt), /shadowed store idea/);
  assert.match(result.stderr, /ignoring the git-tracked store/);
});

test('a non-git directory keeps cwd', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'mnema-root-plain-')));
  const resolved = await resolveCliRoot({ cwd: dir, explicitRoot: null, command: 'attempt' });
  assert.equal(resolved.root, dir);
});

test('a git repo with no memory anywhere resolves to the main checkout, not the worktree', async () => {
  const main = await repo({ withMemory: false });
  const wt = await worktreeOf(main);
  const resolved = await resolveCliRoot({ cwd: wt, explicitRoot: null, command: 'attempt' });
  assert.equal(resolved.root, main);
  const sub = join(main, 'x');
  await mkdir(sub);
  assert.equal((await resolveCliRoot({ cwd: sub, explicitRoot: null, command: 'attempt' })).root, main);
});

test('--root is honoured unchanged', async () => {
  const main = await repo();
  const other = await repo();
  const result = await run(['attempt', 'explicit root idea', '--thread', 't1', '--verdict', 'running', '--root', other], { cwd: main });
  assert.equal(result.code, 0, result.stderr);
  assert.match(await ledger(other), /explicit root idea/);
  assert.doesNotMatch(await ledger(main), /explicit root idea/);
  const resolved = await resolveCliRoot({ cwd: main, explicitRoot: other, command: 'attempt' });
  assert.equal(resolved.root, other);
});

test('init, scaffold, hooks, schedule and ai keep cwd', async () => {
  const main = await repo();
  const sub = join(main, 'pkg');
  await mkdir(sub);
  for (const command of ['init', 'scaffold', 'hooks', 'schedule', 'ai']) {
    assert.equal((await resolveCliRoot({ cwd: sub, explicitRoot: null, command })).root, sub, command);
  }
});

test('search from a subfolder finds records', async () => {
  const main = await repo();
  const sub = join(main, 'deep');
  await mkdir(sub);
  assert.equal((await run(['stage', 'quasar flux invariants hold'], { cwd: main })).code, 0);
  const found = await run(['search', 'quasar flux', '--json'], { cwd: sub });
  assert.equal(found.code, 0, found.stderr);
  assert.match(found.stdout, /quasar/);
  assert.equal(existsSync(join(sub, '.mnema')), false);
});

test('stage from a worktree writes the main checkout', async () => {
  const main = await repo();
  const wt = await worktreeOf(main);
  const result = await run(['stage', 'quasar stage from worktree'], { cwd: wt });
  assert.equal(result.code, 0, result.stderr);
  assert.match(await ledger(main), /quasar stage from worktree/);
  assert.equal(existsSync(join(wt, '.mnema')), false);
});

// ---------------------------------------------------------------------------
// Round 2: stray stores, submodules, bare repos, refusals, evidence commit.

async function evidenceRefs(root) {
  return (await ledger(root)).trim().split('\n').map((line) => JSON.parse(line)).flatMap((record) => record.evidence ?? []).map((item) => item.ref);
}

test('a nested store wins over the toplevel store, with a notice on stderr', async () => {
  const main = await repo();
  const nested = join(main, 'pkg');
  await mkdir(nested);
  assert.equal((await run(['init', '--root', nested], { cwd: nested })).code, 0);
  const resolved = await resolveCliRoot({ cwd: nested, explicitRoot: null, command: 'attempt' });
  assert.equal(resolved.root, nested);
  assert.equal(resolved.shadowedTop, main);
  const result = await run(['attempt', 'nested store idea', '--thread', 't1', '--verdict', 'running'], { cwd: nested });
  assert.equal(result.code, 0, result.stderr);
  assert.match(await ledger(nested), /nested store idea/);
  assert.match(result.stderr, /mnema: using nested store .*pkg; the toplevel .* also has memory/);
});

test('a cache-only .mnema is not a store and is never adopted', async () => {
  const main = await repo();
  const sub = join(main, 'pkg');
  await mkdir(join(sub, '.mnema', 'cache'), { recursive: true });
  const resolved = await resolveCliRoot({ cwd: sub, explicitRoot: null, command: 'search' });
  assert.equal(resolved.root, main);
  assert.equal(await isStore(join(sub)), false);
  assert.equal(await isStore(main), true);
});

test('a nested store is used when the toplevel has none', async () => {
  const main = await repo({ withMemory: false });
  const nested = join(main, 'pkg');
  await mkdir(join(nested, 'src'), { recursive: true });
  assert.equal((await run(['init', '--root', nested], { cwd: nested })).code, 0);
  const resolved = await resolveCliRoot({ cwd: join(nested, 'src'), explicitRoot: null, command: 'search' });
  assert.equal(resolved.root, nested);
});

test('a submodule uses the superproject memory', async () => {
  const lib = await repo({ withMemory: false });
  const main = await repo();
  git(main, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'vendor/lib');
  const sub = join(main, 'vendor', 'lib');
  const resolved = await resolveCliRoot({ cwd: sub, explicitRoot: null, command: 'attempt' });
  assert.equal(resolved.root, main);
  assert.equal(resolved.reason, 'superproject');
  const result = await run(['attempt', 'submodule idea', '--thread', 't1', '--verdict', 'running'], { cwd: sub });
  assert.equal(result.code, 0, result.stderr);
  assert.match(await ledger(main), /submodule idea/);
  assert.equal(existsSync(join(sub, '.mnema')), false);
});

async function bareWorktree() {
  const bare = join(await realpath(await mkdtemp(join(tmpdir(), 'mnema-root-bare-'))), 'r.git');
  git(tmpdir(), 'init', '-q', '--bare', bare);
  const seed = await repo({ withMemory: false });
  git(seed, 'push', '-q', bare, 'HEAD:refs/heads/main');
  const wt = join(await realpath(await mkdtemp(join(tmpdir(), 'mnema-root-barewt-'))), 'wt');
  git(bare, 'worktree', 'add', '-q', wt, 'main');
  return wt;
}

test('a bare-repo worktree without memory refuses writes naming --root and lets reads proceed', async () => {
  const wt = await bareWorktree();
  const write = await run(['attempt', 'bare idea', '--thread', 't1', '--verdict', 'running'], { cwd: wt });
  assert.equal(write.code, 1);
  assert.match(write.stderr, /--root/);
  assert.equal(existsSync(join(wt, '.mnema')), false);
  const read = await run(['search', 'anything'], { cwd: wt });
  assert.equal(existsSync(join(wt, '.mnema')), false);
  assert.doesNotMatch(read.stderr, /--root/);
});

test('a linked worktree allows close-session and instructions on the main checkout store', async () => {
  const main = await repo();
  const wt = await worktreeOf(main);
  const closeRes = await run(['close-session', '--learned', 'worktree routing works', '--json'], { cwd: wt });
  assert.equal(closeRes.code, 0, closeRes.stderr);
  const parsed = JSON.parse(closeRes.stdout);
  assert.equal(parsed.accepted.length, 1);
  assert.equal(parsed.accepted[0].origin_branch, 'b-wt');
  assert.equal(parsed.accepted[0].origin_worktree, wt);
  const instrRes = await run(['instructions', 'status'], { cwd: wt });
  assert.equal(instrRes.code, 0, instrRes.stderr);
  assert.equal(existsSync(join(wt, '.mnema')), false);
  // Everything else runs on the main checkout's store.
  for (const args of [['list'], ['freshness', 'status'], ['handoff'], ['review', 'list']]) {
    const result = await run(args, { cwd: wt });
    assert.doesNotMatch(result.stderr, /captures this checkout/, args.join(' '));
  }
  await writeFile(join(wt, 'a'), 'worktree evidence\n', 'utf8');
  const recorded = await run(['record', 'result', '--subject', 'wt-fact', '--statement', 'recorded from a worktree', '--evidence', 'file:a', '--json'], { cwd: wt });
  assert.equal(recorded.code, 0, recorded.stderr);
  const rec = JSON.parse(recorded.stdout);
  assert.equal(rec.origin_branch, 'b-wt');
  assert.equal(rec.origin_worktree, wt);
  assert.equal(existsSync(join(wt, '.mnema')), false);
});

test('a submodule refusal names the submodule', async () => {
  const lib = await repo({ withMemory: false });
  const main = await repo();
  git(main, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'vendor/lib');
  const result = await run(['close-session', '--file', 'x'], { cwd: join(main, 'vendor', 'lib') });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /but this submodule has no project memory of its own/);
});

test('attempt input errors print one line, not the usage text', async () => {
  const main = await repo();
  const result = await run(['attempt', 'no verdict given'], { cwd: main });
  assert.equal(result.code, 1);
  assert.doesNotMatch(result.stderr, /mnema init|Usage|mnema boot/i);
  assert.equal(result.stderr.trim().split('\n').length, 1);
});

test('without git the nearest real store is used, a cache-only parent is ignored, and none means cwd', async () => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'mnema-root-nogit-')));
  const sub = join(parent, 'a', 'b');
  await mkdir(join(parent, '.mnema', 'cache'), { recursive: true });
  await mkdir(sub, { recursive: true });
  assert.equal((await resolveCliRoot({ cwd: sub, explicitRoot: null, command: 'search' })).root, sub);
  assert.equal((await run(['init', '--root', parent], { cwd: parent })).code, 0);
  assert.equal((await resolveCliRoot({ cwd: sub, explicitRoot: null, command: 'search' })).root, parent);
});

// The hooks and the CLI must choose the same store for the same start.
async function hookRoot(start) {
  return (await resolveHookTarget({ root: null, input: {}, env: { CLAUDE_PROJECT_DIR: start }, cwd: start, event: 'session-start' })).root;
}

test('hooks and CLI choose the same store: project root, subfolder with store, submodule, linked worktree', async () => {
  const lib = await repo({ withMemory: false });
  const main = await repo();
  git(main, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'vendor/lib');
  const subWithStore = join(main, 'pkg');
  await mkdir(subWithStore);
  assert.equal((await run(['init', '--root', subWithStore], { cwd: subWithStore })).code, 0);
  const plain = join(main, 'plain');
  await mkdir(plain);
  const wt = await worktreeOf(main);
  const own = await worktreeOf(main, 'own');
  assert.equal((await run(['init', '--root', own], { cwd: own })).code, 0);
  trackStore(own);
  const expected = [[main, main], [plain, main], [subWithStore, subWithStore], [join(main, 'vendor', 'lib'), main], [wt, main], [own, main]];
  for (const [start, root] of expected) {
    assert.equal(await hookRoot(start), root, `hook from ${start}`);
    assert.equal((await resolveCliRoot({ cwd: start, explicitRoot: null, command: 'search' })).root, root, `cli from ${start}`);
  }
});

test('hooks route write events in a linked worktree to main while skipping write events in a submodule', async () => {
  const lib = await repo({ withMemory: false });
  const main = await repo();
  git(main, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'vendor/lib');
  const wt = await worktreeOf(main);
  const wtStop = await resolveHookTarget({ root: null, input: {}, env: {}, cwd: wt, event: 'stop' });
  assert.equal(wtStop.root, main);
  assert.equal(wtStop.pathRoot, wt);
  const subStop = await resolveHookTarget({ root: null, input: {}, env: {}, cwd: join(main, 'vendor', 'lib'), event: 'stop' });
  assert.equal(subStop.root, null);
  assert.match(subStop.note.message, /skipped in submodule/);
  const read = await resolveHookTarget({ root: null, input: {}, env: {}, cwd: wt, event: 'session-start' });
  assert.equal(read.root, main);
});

test('attempt and stage from a worktree cite the worktree HEAD, not main', async () => {
  const main = await repo();
  const wt = await worktreeOf(main);
  git(wt, 'commit', '-q', '--allow-empty', '-m', 'wt work');
  const wtSha = git(wt, 'rev-parse', '--short', 'HEAD').trim();
  const mainSha = git(main, 'rev-parse', '--short', 'HEAD').trim();
  assert.notEqual(wtSha, mainSha);
  assert.equal((await run(['attempt', 'sha idea', '--thread', 't1', '--verdict', 'running'], { cwd: wt })).code, 0);
  assert.equal((await run(['stage', 'sha stage text'], { cwd: wt })).code, 0);
  const refs = (await evidenceRefs(main)).filter((ref) => ref.startsWith('cli:'));
  assert.ok(refs.length >= 2);
  for (const ref of refs) {
    assert.match(ref, new RegExp(`@ ${wtSha}`));
    assert.doesNotMatch(ref, new RegExp(`@ ${mainSha}`));
  }
});

test('MNEMA_STORE_DIR resolves custom store directory without --root', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mnema-store-dir-')));
  git(root, 'init', '-q');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'init');
  const sub = join(root, 'nested', 'pkg');
  await mkdir(sub, { recursive: true });
  await mkdir(join(root, '.custom', 'store'), { recursive: true });

  const prev = process.env.MNEMA_STORE_DIR;
  process.env.MNEMA_STORE_DIR = '.custom/store';
  t.after(() => {
    if (prev === undefined) delete process.env.MNEMA_STORE_DIR;
    else process.env.MNEMA_STORE_DIR = prev;
  });

  const child = spawn(process.execPath, [cliPath, 'init', '--root', root], { env: { ...process.env, MNEMA_SCHEDULE: 'off', MNEMA_DISCOVERY: 'off' }, cwd: root });
  const initCode = await new Promise((done) => child.on('close', done));
  assert.equal(initCode, 0);

  assert.equal(await isStore(root), true);
  const resolved = await resolveCliRoot({ cwd: sub, explicitRoot: null, command: 'search' });
  assert.equal(resolved.root, root);
  assert.equal(resolved.reason, 'found');
});

test('git-provenance helpers resolve worktree/branch provenance, merge state, and branch blobs', async (t) => {
  const main = await repo();
  const wt = await worktreeOf(main, 'prov');
  t.after(async () => {
    await rm(wt, { recursive: true, force: true });
    await rm(main, { recursive: true, force: true });
  });

  await writeFile(join(wt, 'branch-only.txt'), 'branch content\n', 'utf8');
  git(wt, 'add', 'branch-only.txt');
  git(wt, 'commit', '-q', '-m', 'branch file');

  assert.deepEqual(await readGitProvenance(wt, main), { origin_branch: 'b-prov', origin_worktree: wt });
  const mainProv = await readGitProvenance(main, main);
  assert.equal(mainProv.origin_worktree, undefined);
  assert.ok(mainProv.origin_branch);

  const plainDir = await realpath(await mkdtemp(join(tmpdir(), 'mnema-prov-plain-')));
  t.after(() => rm(plainDir, { recursive: true, force: true }));
  assert.deepEqual(await readGitProvenance(plainDir, main), {});

  const beforeMerge = await getBranchMergeState(main, 'b-prov');
  assert.equal(beforeMerge.exists, true);
  assert.equal(beforeMerge.merged, false);
  assert.equal(beforeMerge.branchOnly, true);
  assert.equal(gitTreeFileExists(main, 'b-prov', 'branch-only.txt'), true);
  assert.equal(gitTreeFileExists(main, 'b-prov', 'missing.txt'), false);
  assert.equal(readGitBlob(main, 'b-prov', 'branch-only.txt'), 'branch content\n');
  assert.equal(readGitBlob(main, 'b-prov', 'missing.txt'), null);

  git(main, 'merge', '-q', '--no-ff', 'b-prov', '-m', 'merge branch');
  const afterMerge = await getBranchMergeState(main, 'b-prov');
  assert.equal(afterMerge.merged, true);
  assert.equal(afterMerge.branchOnly, false);
});

test('validateMemoryRecord validates optional origin_branch and origin_worktree without breaking older records', () => {
  const base = {
    schema_version: 'project-memory.event.v1',
    id: 'mem_prov_0001',
    type: 'result',
    scope: 'project',
    subject: 'provenance check',
    statement: 'Provenance fields validate cleanly.',
    status: 'candidate',
    valid_from: '2026-12-13T00:00:00Z',
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'a.js', observed_at: '2026-12-13T00:00:00Z' }],
    confidence: 'medium',
    review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
    tags: [],
    created_by: 'agent',
    created_at: '2026-12-13T00:00:00Z',
  };
  assert.deepEqual(validateMemoryRecord(base), []);
  assert.deepEqual(validateMemoryRecord({ ...base, origin_branch: 'feat/c3', origin_worktree: '/tmp/wt' }), []);
  const bad = validateMemoryRecord({ ...base, origin_branch: '   ', origin_worktree: 123 });
  assert.equal(bad.length, 2);
  assert.deepEqual(bad.map((d) => d.code).sort(), ['schema.origin_branch', 'schema.origin_worktree']);
});

test('boot --lite in a worktree with a tracked store emits shadow notice and updates hook-state and hook.log', async (t) => {
  const main = await repo();
  const wt = await worktreeOf(main, 'boot');
  t.after(async () => {
    await rm(wt, { recursive: true, force: true });
    await rm(main, { recursive: true, force: true });
  });
  assert.equal((await run(['init', '--root', wt], { cwd: wt })).code, 0);
  trackStore(wt);

  const res = await run(['boot', '--lite'], { cwd: wt });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /Shadowed store in worktree .* is ignored; using main checkout store/);
  const state = await readHookState(main);
  assert.equal(state.last_worktree_shadow_notice?.path, wt);
  const log = await readFile(join(main, '.mnema', 'cache', 'hook.log'), 'utf8');
  assert.match(log, /Shadowed store in worktree/);
});
