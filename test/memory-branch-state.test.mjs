// What memory knows about a branch: merged by squash or rebase, evidence read
// from the right checkout, the "(branch only)" label in search and show, and a
// branch's fact leaving main's fact current.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { createBranchMergeCache, readEvidenceFile } from '../lib/memory/evidence-verify.mjs';
import * as provenance from '../lib/memory/git-provenance.mjs';
import { callMemoryTool, MEMORY_TOOLS } from '../lib/memory/mcp-tools.mjs';
import { closeSession, recordMemoryCandidate } from '../lib/memory/operations.mjs';
import { readMemoryLedger } from '../lib/memory/store.mjs';

const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const ENV = { ...process.env, MNEMA_SCHEDULE: 'off', MNEMA_DISCOVERY: 'off', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', ...args], { cwd, encoding: 'utf8', env: ENV });
}

function runCli(args, cwd) {
  return new Promise((resolve) => {
    const env = { ...ENV };
    delete env.CLAUDE_PROJECT_DIR;
    const child = spawn(process.execPath, [cliPath, ...args], { env, cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end();
  });
}

async function put(dir, path, text) {
  await mkdir(join(dir, path, '..'), { recursive: true });
  await writeFile(join(dir, path), text);
}

async function commit(dir, files, message) {
  for (const [path, text] of Object.entries(files)) await put(dir, path, text);
  git(dir, 'add', ...Object.keys(files));
  git(dir, 'commit', '-q', '-m', message);
}

const LINES = Array.from({ length: 30 }, (_, index) => `line ${index}`);
const withLine = (index, text) => `${LINES.with(index, text).join('\n')}\n`;

// A repository on `main` with one file, and `feat` checked out in a worktree.
async function repo(t, { memory = false } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'mnema-branch-')));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const root = join(base, 'main');
  const feat = join(base, 'feat');
  await mkdir(root);
  git(root, 'init', '-q', '-b', 'main');
  await commit(root, { 'a.txt': `${LINES.join('\n')}\n`, 'limits.md': 'limit is 10\n' }, 'start');
  if (memory) assert.equal((await runCli(['init', '--root', root], root)).code, 0);
  git(root, 'worktree', 'add', '-q', '-b', 'feat', feat);
  return { base, root, feat };
}

const { getBranchMergeState, createContentBudget } = provenance;
const mergedState = async (root, options) => (await getBranchMergeState(root, 'feat', options)).merged;

test('a squash-merged branch counts as merged, also after main moved on', async (t) => {
  const { root, feat } = await repo(t);
  await commit(feat, { 'a.txt': withLine(20, 'first') }, 'one');
  await commit(feat, { 'a.txt': withLine(20, 'second'), 'b.txt': 'new\n' }, 'two');
  await commit(root, { 'a.txt': withLine(2, 'main edit') }, 'main work');
  assert.equal(await mergedState(root), false);

  git(root, 'merge', '-q', '--squash', 'feat');
  git(root, 'commit', '-q', '-m', 'squash');
  await commit(root, { 'b.txt': 'changed later\n' }, 'later');
  assert.equal(await mergedState(root), true);
});

test('a rebase-merged branch of several commits counts as merged; one with a missing commit does not', async (t) => {
  const { root, feat } = await repo(t);
  await commit(feat, { 'b.txt': 'b\n' }, 'one');
  await commit(feat, { 'c.txt': 'c\n' }, 'two');
  await commit(root, { 'd.txt': 'd\n' }, 'main work');
  git(root, 'cherry-pick', 'feat~1');
  assert.equal(await mergedState(root), false);
  git(root, 'cherry-pick', 'feat');
  assert.equal(await mergedState(root), true);
});

test('a branch stays unmerged when its diff is empty, its merge commit holds work, or a squash was changed', async (t) => {
  const { root, feat } = await repo(t);
  git(feat, 'commit', '-q', '--allow-empty', '-m', 'empty');
  assert.equal(await mergedState(root), false, 'empty diff');

  // The commit is on main, and the work is in the merge commit, which `git cherry` leaves out.
  await commit(root, { 'd.txt': 'd\n' }, 'main work');
  await commit(feat, { 'b.txt': 'b\n' }, 'one');
  git(root, 'cherry-pick', 'feat');
  git(feat, 'merge', '-q', '--no-commit', '--no-ff', 'main~1');
  await put(feat, 'only-in-merge.txt', 'work\n');
  git(feat, 'add', 'only-in-merge.txt');
  git(feat, 'commit', '-q', '-m', 'merge main');
  assert.equal(await mergedState(root), false, 'merge commit with work');

  git(root, 'merge', '-q', '--squash', 'feat');
  await put(root, 'only-in-merge.txt', 'resolved by hand\n');
  git(root, 'add', 'only-in-merge.txt');
  git(root, 'commit', '-q', '-m', 'squash');
  assert.equal(await mergedState(root), false, 'hand-changed squash');
});

test('a different change to the same binary file does not count as a squash merge', async (t) => {
  const { root, feat } = await repo(t);
  const bytes = (last) => Buffer.from([0, 1, 2, 0, last]);
  await commit(root, { 'x.bin': bytes(0) }, 'binary');
  git(feat, 'merge', '-q', '--ff-only', 'main');
  await commit(feat, { 'x.bin': bytes(1) }, 'one');
  await commit(feat, { 'x.bin': bytes(2) }, 'two');
  await commit(root, { 'x.bin': bytes(3) }, 'another change');
  assert.equal(await mergedState(root), false);
  await commit(root, { 'x.bin': bytes(0) }, 'back');
  await commit(root, { 'x.bin': bytes(2) }, 'squash');
  assert.equal(await mergedState(root), true);
});

test('comparing branches runs no program the repository configures', async (t) => {
  const { base, root, feat } = await repo(t);
  const ran = join(base, 'ran');
  const program = join(base, 'program.sh');
  await writeFile(program, `#!/bin/sh\necho "$0 $*" >> '${ran}'\ncat "$1" 2>/dev/null\nexit 0\n`);
  await chmod(program, 0o755);
  await commit(root, { '.gitattributes': '*.txt diff=custom\n' }, 'attributes');
  git(feat, 'merge', '-q', '--ff-only', 'main');
  for (const [key, value] of [['log.showSignature', 'true'], ['gpg.program', program], ['diff.external', program], ['diff.custom.textconv', program], ['diff.custom.command', program], ['core.fsmonitor', program], ['core.pager', program]]) git(root, 'config', key, value);
  await commit(feat, { 'a.txt': withLine(3, 'x') }, 'one');
  await commit(feat, { 'a.txt': withLine(4, 'y') }, 'two');
  git(root, 'merge', '-q', '--squash', 'feat');
  git(root, 'commit', '-q', '-m', 'squash');
  await rm(ran, { force: true });
  assert.equal(await mergedState(root), true);
  assert.equal(existsSync(ran), false);
});

test('branches are compared within one shared time budget, and count as unmerged after it', async (t) => {
  const { root, feat } = await repo(t);
  await commit(feat, { 'b.txt': 'b\n', 'c.txt': 'c\n' }, 'one');
  git(root, 'merge', '-q', '--squash', 'feat');
  git(root, 'commit', '-q', '-m', 'squash');

  assert.equal(await mergedState(root, { contentBudget: createContentBudget(0) }), false);
  assert.equal(await mergedState(root, { contentBudget: createContentBudget(1) }), false, 'a git call that times out');

  const budget = createContentBudget(40);
  const slow = () => new Promise((done) => setTimeout(done, 60, true));
  assert.deepEqual(await Promise.all([budget.run(slow), budget.run(slow)]), [true, false]);
  const failing = createContentBudget(1000);
  await assert.rejects(failing.run(async () => { throw new Error('git failed'); }), /git failed/);
  assert.equal(await failing.run(async () => true), true);
});

test('after a squash merge evidence is read from main, not from the leftover worktree', async (t) => {
  const { root, feat } = await repo(t);
  await commit(feat, { 'b.txt': 'branch\n' }, 'one');
  const record = { origin_branch: 'feat', origin_worktree: feat };
  assert.equal((await readEvidenceFile(root, 'b.txt', { record })).text, 'branch\n');
  git(root, 'merge', '-q', '--squash', 'feat');
  git(root, 'commit', '-q', '-m', 'squash');
  await commit(root, { 'b.txt': 'main now\n' }, 'later');
  assert.equal((await readEvidenceFile(root, 'b.txt', { record })).text, 'main now\n');
  git(root, 'rm', '-q', 'b.txt');
  git(root, 'commit', '-q', '-m', 'remove');
  assert.equal((await readEvidenceFile(root, 'b.txt', { record })).problem, 'missing');
});

test('a branch without commits keeps the evidence it has not committed yet', async (t) => {
  const { root, feat } = await repo(t);
  const record = { origin_branch: 'feat', origin_worktree: feat };
  await put(feat, 'draft.md', 'draft\n');
  assert.equal((await readEvidenceFile(root, 'draft.md', { record })).text, 'draft\n');
  // A file main has is read from main; one main deleted is gone.
  await put(feat, 'limits.md', 'edited\n');
  assert.equal((await readEvidenceFile(root, 'limits.md', { record })).text, 'limit is 10\n');
  git(root, 'rm', '-q', 'a.txt');
  git(root, 'commit', '-q', '-m', 'remove');
  assert.equal((await readEvidenceFile(root, 'a.txt', { record })).problem, 'missing');
});

test('a detached worktree is read only for work main does not have', async (t) => {
  const { base, root } = await repo(t);
  const detached = join(base, 'detached');
  git(root, 'worktree', 'add', '-q', '--detach', detached);
  const record = { origin_worktree: detached };
  await commit(root, { 'limits.md': 'limit is 20\n' }, 'raise');
  assert.equal((await readEvidenceFile(root, 'limits.md', { record })).text, 'limit is 20\n');
  await put(detached, 'limits.md', 'limit is 30\n');
  assert.equal((await readEvidenceFile(root, 'limits.md', { record })).text, 'limit is 30\n');
  git(detached, 'add', 'limits.md');
  git(detached, 'commit', '-q', '-m', 'detached work');
  assert.equal((await readEvidenceFile(root, 'limits.md', { record })).text, 'limit is 30\n');
});

const fact = (statement, extra = {}) => ({
  type: 'decision', subject: 'request limit', statement,
  evidence: [{ kind: 'file', ref: 'limits.md:1' }], ...extra,
});

test('a branch fact leaves main\'s fact current, and both are told apart', async (t) => {
  const { root, feat } = await repo(t, { memory: true });
  const onMain = await recordMemoryCandidate(root, fact('The request limit is 10.'));
  assert.equal(onMain.ok, true, JSON.stringify(onMain.diagnostics));
  await commit(feat, { 'limits.md': 'limit is 20\n' }, 'raise');

  const onBranch = await recordMemoryCandidate(root, fact('The request limit is 20.'), { evidenceDir: feat });
  assert.deepEqual([onBranch.ok, onBranch.superseded, onBranch.kept], [true, [], [onMain.record.id]]);
  assert.match(onBranch.text, new RegExp(`Kept ${onMain.record.id} current too: .*branch feat.*--supersedes ${onMain.record.id}`));

  // The branch's own fact is still replaced by its next one.
  const again = await recordMemoryCandidate(root, fact('The request limit is 25.'), { evidenceDir: feat });
  assert.deepEqual([again.superseded, again.kept], [[onBranch.record.id], [onMain.record.id]]);

  const label = '[branch: feat] (branch only)';
  for (const args of [['search', 'request limit'], ['search', 'request limit', '--full']]) {
    const lines = (await runCli(args, root)).stdout.split('\n');
    assert.ok(lines.find((line) => line.includes(again.record.id)).includes(label), args.join(' '));
    assert.ok(!lines.find((line) => line.includes(onMain.record.id)).includes(label), args.join(' '));
  }
  assert.ok((await runCli(['show', again.record.id], root)).stdout.includes(`\n${label}\n`));
  assert.ok(!(await runCli(['show', onMain.record.id], root)).stdout.includes(label));
  assert.ok(!(await runCli(['show', again.record.id], feat)).stdout.includes(label), 'on the branch itself');
  const tool = (name) => MEMORY_TOOLS.find((item) => item.name === name);
  assert.ok((await callMemoryTool(root, tool('mnema_search'), { query: 'request limit' }, { env: ENV })).content[0].text.includes(label));
  assert.ok((await callMemoryTool(root, tool('mnema_resume'), { id: again.record.id }, { env: ENV })).content[0].text.includes(label));

  // Naming the other fact replaces it, and so does recording after the merge.
  const named = await recordMemoryCandidate(root, fact('The request limit is 21.'), { evidenceDir: feat, supersedes: [onMain.record.id] });
  assert.deepEqual([[...named.superseded].sort(), named.kept], [[onMain.record.id, again.record.id].sort(), []]);
  const back = await recordMemoryCandidate(root, fact('The request limit is 11.'));
  assert.deepEqual(back.superseded, [named.record.id]);
  git(root, 'merge', '-q', '--squash', 'feat');
  git(root, 'commit', '-q', '-m', 'squash');
  const landed = await recordMemoryCandidate(root, fact('The request limit is 22.'), { evidenceDir: feat });
  assert.deepEqual([landed.superseded, landed.kept], [[back.record.id], []]);
  assert.ok(!(await runCli(['search', 'request limit'], root)).stdout.includes('(branch only)'));
});

test('closing a session on a branch keeps main\'s fact and names it', async (t) => {
  const { root, feat } = await repo(t, { memory: true });
  // Both texts start with the same eight words.
  const text = (limit) => `For every client of this service the limit is ${limit}.`;
  const [onMain] = (await closeSession(root, { decisions: [text(10)] }, { semantic: false })).accepted;
  await commit(feat, { 'limits.md': 'limit is 20\n' }, 'raise');
  const closed = await closeSession(root, { decisions: [text(20)] }, { evidenceDir: feat, semantic: false });
  assert.equal(closed.ok, true, JSON.stringify(closed.diagnostics));
  assert.match(closed.text, new RegExp(`starts like ${onMain.id}, which stays current`));
  const kept = (await readMemoryLedger(root)).records.find(({ id }) => id === onMain.id);
  assert.equal(kept.status, 'accepted');
});

test('one cache asks git about a branch once', async (t) => {
  const { root, feat } = await repo(t);
  await commit(feat, { 'b.txt': 'b\n' }, 'one');
  const cache = createBranchMergeCache(root);
  assert.equal(cache('feat'), cache(' feat '));
  assert.equal((await cache('feat')).branchOnly, true);
});

test('a change that differs only in white space does not count as merged', async (t) => {
  const { root, feat } = await repo(t);
  await commit(feat, { 'conf.yml': 'a:\n  b: 1\n  c: 2\n' }, 'one');
  await commit(root, { 'conf.yml': 'a:\n  b: 1\nc: 2\n' }, 'another shape');
  assert.equal(await mergedState(root), false);
});

test('reading evidence and comparing branches runs no clean filter and fetches nothing', async (t) => {
  const { base, root, feat } = await repo(t);
  const ran = join(base, 'ran');
  const program = join(base, 'program.sh');
  await writeFile(program, `#!/bin/sh\necho ran >> '${ran}'\ncat\n`);
  await chmod(program, 0o755);
  await commit(root, { '.gitattributes': '*.md filter=x\n' }, 'attributes');
  git(feat, 'merge', '-q', '--ff-only', 'main');
  git(root, 'config', 'filter.x.clean', program);
  assert.equal(await provenance.isUncommittedIn(feat, 'limits.md'), false);
  await put(feat, 'limits.md', 'limit is 11\n');
  assert.equal(await provenance.isUncommittedIn(feat, 'limits.md'), true, 'edited');
  await put(feat, 'new.md', 'x\n');
  assert.equal(await provenance.isUncommittedIn(feat, 'new.md'), true, 'untracked');
  assert.equal(await provenance.isUncommittedIn(feat, 'none.md'), false, 'missing');
  assert.equal(existsSync(ran), false, 'no filter ran');

  // A clone without file contents, whose remote names a program of its own.
  git(root, 'config', '--unset', 'filter.x.clean');
  git(feat, 'checkout', '-q', '--', '.');
  await commit(feat, { 'b.txt': 'b\n' }, 'work');
  git(root, 'config', 'uploadpack.allowFilter', 'true');
  const clone = join(base, 'clone');
  git(base, 'clone', '-q', '--no-local', '--filter=blob:none', `file://${root}`, clone);
  git(clone, 'branch', 'feat', 'origin/feat');
  await commit(clone, { 'b.txt': 'other\n' }, 'touches the same file');
  git(clone, 'config', 'remote.origin.uploadpack', program);
  assert.equal(await mergedState(clone), false);
  assert.equal(existsSync(ran), false, 'no upload program ran');
});

test('new evidence of a correction is read where the correction is made', async (t) => {
  const { root, feat } = await repo(t, { memory: true });
  const first = await recordMemoryCandidate(root, { type: 'result', subject: 'limit', statement: 'the limit is 10', evidence: [{ kind: 'file', ref: 'limits.md:1' }] }, { evidenceDir: root });
  assert.equal(first.ok, true, JSON.stringify(first.diagnostics));
  await commit(feat, { 'only-here.md': 'limit is 12\n' }, 'one');
  const amended = await runCli(['amend', first.record.id, '--statement', 'the limit is 12', '--evidence', 'file:only-here.md:1', '--reviewer', 'agent'], feat);
  assert.equal(amended.code, 0, amended.stderr);
  const current = (await readMemoryLedger(root)).records.find((record) => record.supersedes?.includes(first.record.id));
  assert.equal(current.origin_branch, 'feat');
  assert.equal(current.origin_worktree, feat);
});

test('a rebased branch that adds and later deletes a file counts as merged', async (t) => {
  const { root, feat } = await repo(t);
  await commit(feat, { 'draft.txt': 'draft\n' }, 'add');
  git(feat, 'rm', '-q', 'draft.txt');
  git(feat, 'commit', '-q', '-m', 'drop');
  await commit(feat, { 'b.txt': 'b\n' }, 'keep');
  await commit(feat, { 'c.txt': 'c\n' }, 'keep too');
  await commit(root, { 'd.txt': 'd\n' }, 'main work');
  git(root, 'cherry-pick', 'feat~3', 'feat~2', 'feat~1', 'feat');
  assert.equal(await mergedState(root), true);
});

test('a very large file or a pipe is not compared', async (t) => {
  const { root } = await repo(t);
  await commit(root, { 'big.md': 'x'.repeat(18 * 1024 * 1024) }, 'big');
  assert.equal(await provenance.isUncommittedIn(root, 'big.md'), true, 'counted as changed, not read');
  await put(root, 'big.md', 'small now\n');
  assert.equal(await provenance.isUncommittedIn(root, 'big.md'), true);
  if (process.platform === 'win32') return;
  execFileSync('mkfifo', [join(root, 'pipe')]);
  assert.equal(await provenance.isUncommittedIn(root, 'pipe'), false);
});

test('a branch fact can be corrected from main with evidence that is only on its branch', async (t) => {
  const { root, feat } = await repo(t, { memory: true });
  await commit(feat, { 'only-here.md': 'limit is 12\nmax 13\n' }, 'one');
  const first = await recordMemoryCandidate(root, { type: 'result', subject: 'limit', statement: 'the limit is 12', evidence: [{ kind: 'file', ref: 'only-here.md:1' }] }, { evidenceDir: feat });
  assert.equal(first.ok, true, JSON.stringify(first.diagnostics));
  const amended = await runCli(['amend', first.record.id, '--statement', 'the most is 13', '--evidence', 'file:only-here.md:2', '--reviewer', 'agent'], root);
  assert.equal(amended.code, 0, amended.stderr);
  const current = (await readMemoryLedger(root)).records.find((record) => record.supersedes?.includes(first.record.id));
  assert.equal(current.origin_branch, 'feat');
});
