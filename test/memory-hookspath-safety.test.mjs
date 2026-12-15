// Tracked core.hooksPath safety, post-merge install, single ledger merge rule,
// and the freshness.jsonl ignore line.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import {
  MEMORY_GITIGNORE_LINES,
  ensureProjectSetup,
  ensureTeamFiles,
  applyHooks,
  isTrackedHooksDir,
} from '../lib/memory/hook-install.mjs';

const dirs = [];
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop(), { recursive: true, force: true });
});

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });

async function tempRepo() {
  const root = await mkdtemp(join(tmpdir(), 'mnema-hookspath-'));
  dirs.push(root);
  git(root, 'init', '-q');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'commit.gpgsign', 'false');
  return root;
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function trackedHooksRepo() {
  const root = await tempRepo();
  await mkdir(join(root, '.githooks'));
  await writeFile(join(root, '.githooks', 'pre-push'), '#!/bin/sh\nexit 0\n');
  git(root, 'config', 'core.hooksPath', '.githooks');
  git(root, 'add', '.githooks');
  git(root, 'commit', '-q', '-m', 'hooks');
  return root;
}

test('tracked core.hooksPath: ensureProjectSetup twice writes nothing and the worktree stays clean', async () => {
  const root = await trackedHooksRepo();
  assert.equal(await isTrackedHooksDir(root, join(root, '.githooks')), true);
  for (let i = 0; i < 2; i += 1) {
    const result = await ensureProjectSetup(root, { env: {} });
    for (const hook of result.git_hooks) {
      assert.equal(hook.result, 'skipped');
      assert.match(hook.reason, /tracked core\.hooksPath/);
    }
  }
  assert.equal(await exists(join(root, '.githooks', 'post-commit')), false);
  assert.equal(await exists(join(root, '.githooks', 'post-merge')), false);
  assert.equal(git(root, 'status', '--porcelain'), '');
});

test('explicit hooks install git prints the tracked-hooksPath skip reason', async () => {
  const root = await trackedHooksRepo();
  const result = await applyHooks(root, { targets: ['git'], env: {} });
  assert.equal(result.changes.length, 2);
  for (const change of result.changes) {
    assert.equal(change.result, 'skipped');
    assert.match(change.reason, /tracked core\.hooksPath/);
  }
  assert.equal(git(root, 'status', '--porcelain').includes('.githooks'), false);
});

test('default hooks dir and untracked custom hooksPath are not tracked and get both hooks', async () => {
  const root = await tempRepo();
  await ensureProjectSetup(root, { env: {} });
  for (const name of ['post-commit', 'post-merge']) {
    const text = await readFile(join(root, '.git', 'hooks', name), 'utf8');
    assert.match(text, new RegExp(`hook ${name}`));
  }
  assert.equal(await isTrackedHooksDir(root, join(root, '.git', 'hooks')), false);

  const custom = await tempRepo();
  git(custom, 'config', 'core.hooksPath', '.custom-hooks');
  assert.equal(await isTrackedHooksDir(custom, join(custom, '.custom-hooks')), false);
  await ensureProjectSetup(custom, { env: {} });
  assert.equal(await exists(join(custom, '.custom-hooks', 'post-merge')), true);
});

test('hooks uninstall git removes both managed scripts', async () => {
  const root = await tempRepo();
  await applyHooks(root, { targets: ['git'], env: {} });
  await applyHooks(root, { targets: ['git'], action: 'uninstall', env: {} });
  assert.equal(await exists(join(root, '.git', 'hooks', 'post-commit')), false);
  assert.equal(await exists(join(root, '.git', 'hooks', 'post-merge')), false);
});

async function storeRepo(storeDir) {
  const root = await tempRepo();
  await mkdir(join(root, storeDir, 'ledger'), { recursive: true });
  await writeFile(join(root, storeDir, 'events.jsonl'), '');
  return root;
}

test('ledger merge rule is one line with the current brand driver, idempotent across brand flips', async () => {
  const root = await storeRepo('.mnema');
  const attrs = join(root, '.gitattributes');
  await writeFile(attrs, '.mnema/*.jsonl merge=aw-ledger\n.mnema/*.jsonl merge=mnema-ledger\n*.png binary\n');
  const env = { MNEMA_STORE_DIR: '.mnema', MNEMA_CLI_NAME: 'mnema' };
  await ensureTeamFiles(root, { env });
  const first = await readFile(attrs, 'utf8');
  await ensureTeamFiles(root, { env });
  assert.equal(await readFile(attrs, 'utf8'), first);
  const rules = first.split('\n').filter((line) => line.startsWith('.mnema/*.jsonl'));
  assert.deepEqual(rules, ['.mnema/*.jsonl merge=mnema-ledger']);
  assert.match(first, /\*\.png binary/);

  const flipEnv = { MNEMA_STORE_DIR: '.mnema', MNEMA_CLI_NAME: 'aw-memory' };
  await ensureTeamFiles(root, { env: flipEnv });
  const flipped = await readFile(attrs, 'utf8');
  await ensureTeamFiles(root, { env: flipEnv });
  assert.equal(await readFile(attrs, 'utf8'), flipped);
  assert.deepEqual(flipped.split('\n').filter((line) => line.startsWith('.mnema/*.jsonl')), ['.mnema/*.jsonl merge=aw-ledger']);
});

test('memory gitignore ignores machine-local freshness.jsonl but not projections', async () => {
  assert.ok(MEMORY_GITIGNORE_LINES.includes('freshness.jsonl'));
  assert.ok(!MEMORY_GITIGNORE_LINES.some((line) => line.startsWith('projections')));
  const root = await storeRepo('.mnema');
  await ensureTeamFiles(root, { env: { MNEMA_STORE_DIR: '.mnema', MNEMA_CLI_NAME: 'mnema' } });
  assert.match(await readFile(join(root, '.mnema', '.gitignore'), 'utf8'), /^freshness\.jsonl$/m);
});
