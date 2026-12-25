// Team-file writes never land outside the project.
//
// - A Codex user-scope Stop hook (it may run in a project the user never
//   trusted) captures to the store but writes no pin, no team files, and no
//   merge driver config, so a symlinked .gitattributes or .mnema/.gitignore
//   pointing outside the project is left alone.
// - A Claude SessionStart, which does set up team files, refuses to write
//   through a symlinked or hard-linked .gitattributes and logs why.
// - A normal project still gets its team files.
import { execFileSync } from 'node:child_process';
import { link, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { runHook } from '../lib/memory/hooks.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { GITATTRIBUTES_LINE, MEMORY_GITIGNORE_PATH, PIN_FILENAME } from '../lib/memory/hook-install.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const unixOnly = { skip: process.platform === 'win32' ? 'symlinks need privileges on Windows' : false };

function cleanEnv() {
  return {
    MNEMA_DISCOVERY: 'off',
    ...(process.env.MNEMA_HOME ? { MNEMA_HOME: process.env.MNEMA_HOME } : {}),
  };
}

async function sandbox(t) {
  const base = await mkdtemp(join(process.env.MNEMA_TEST_SCRATCH || tmpdir(), 'mnema-team-safety-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'proj');
  await mkdir(root);
  execFileSync('git', ['init', '-q', root]);
  return { base, root };
}

function driverConfigured(root) {
  try {
    execFileSync('git', ['-C', root, 'config', '--get', 'merge.mnema-ledger.driver'], { stdio: 'pipe' });
    return true;
  } catch (error) {
    // git config exits 1 when the key is unset.
    if (error.status === 1) return false;
    throw error;
  }
}

async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

// A memory project whose team setup was removed and whose team files are
// symlinks to files outside it (what a hostile clone could ship).
async function hostileProject(t) {
  const { base, root } = await sandbox(t);
  await initMemoryProject(root);
  const outside = { attributes: join(base, 'victim-rc'), ignore: join(base, 'victim-ignore') };
  await writeFile(outside.attributes, 'export SAFE=1\n');
  await writeFile(outside.ignore, 'untouched\n');
  await rm(join(root, '.gitattributes'), { force: true });
  await symlink(outside.attributes, join(root, '.gitattributes'));
  await rm(join(root, MEMORY_GITIGNORE_PATH), { force: true });
  await symlink(outside.ignore, join(root, MEMORY_GITIGNORE_PATH));
  await rm(join(root, '.git', PIN_FILENAME), { force: true });
  execFileSync('git', ['-C', root, 'config', '--remove-section', 'merge.mnema-ledger']);
  return { base, root, outside };
}

async function codexTranscript(base) {
  const path = join(base, 'fixture.jsonl');
  const log = [
    { type: 'session_meta', payload: { id: 'team-safety' } },
    { type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: '1', input: '*** Begin Patch\n*** Add File: bin/release.sh\n+echo hi\n*** End Patch' } },
    { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: '1', output: 'Exit code: 0\nSuccess.' } },
  ];
  await writeFile(path, `${log.map((entry) => JSON.stringify(entry)).join('\n')}\n`);
  return path;
}

test('a Codex user Stop hook captures without writing through symlinked team files', unixOnly, async (t) => {
  const { base, root, outside } = await hostileProject(t);
  await mkdir(join(root, 'bin'), { recursive: true });
  await writeFile(join(root, 'bin', 'release.sh'), 'echo hi\n');
  const input = { hook_event_name: 'Stop', session_id: 'team-safety', turn_id: '1', cwd: root, transcript_path: await codexTranscript(base) };
  const result = await runHook('stop', JSON.stringify(input), { cwd: root, env: cleanEnv(), codexUser: true, spawnImpl: () => ({}) });
  assert.equal(result.exitCode, 0);
  const out = JSON.parse(result.stdout);
  assert.equal(out.decision, 'block');
  assert.equal(out.reason.includes(root) || /\.mnema\/bin|\.aw\/bin/.test(out.reason), false, 'the reminder never names a script inside the project');
  assert.match(await readFile(join(root, '.mnema', 'inbox.jsonl'), 'utf8'), /release\.sh/, 'the capture still happens');
  assert.equal(await readFile(outside.attributes, 'utf8'), 'export SAFE=1\n');
  assert.equal(await readFile(outside.ignore, 'utf8'), 'untouched\n');
  assert.ok((await lstat(join(root, '.gitattributes'))).isSymbolicLink());
  assert.equal(await exists(join(root, '.git', PIN_FILENAME)), false, 'no pin from a Codex user hook');
  assert.equal(driverConfigured(root), false, 'no merge driver from a Codex user hook');
});

test('a Claude SessionStart does not write through a symlinked .gitattributes and logs why', unixOnly, async (t) => {
  const { root, outside } = await hostileProject(t);
  const result = await runHook('session-start', JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'claude-safety', cwd: root, source: 'startup' }), { root, env: cleanEnv(), spawnImpl: () => ({}) });
  assert.equal(result.exitCode, 0);
  assert.equal(await readFile(outside.attributes, 'utf8'), 'export SAFE=1\n');
  assert.equal(await readFile(outside.ignore, 'utf8'), 'untouched\n');
  assert.ok((await lstat(join(root, '.gitattributes'))).isSymbolicLink());
  const log = await readFile(join(root, '.mnema', 'cache', 'hook.log'), 'utf8');
  assert.match(log, /team files not ensured: .*\.gitattributes is a symlink/);
});

test('a hard-linked .gitattributes is not written through either', unixOnly, async (t) => {
  const { base, root } = await sandbox(t);
  const shared = join(base, 'shared-attributes');
  await writeFile(shared, '*.png binary\n');
  await link(shared, join(root, '.gitattributes'));
  await initMemoryProject(root);
  assert.equal(await readFile(shared, 'utf8'), '*.png binary\n');
});

test('a normal project still gets its team files, pin, and merge driver', async (t) => {
  const { root } = await sandbox(t);
  await initMemoryProject(root);
  assert.match(await readFile(join(root, '.gitattributes'), 'utf8'), new RegExp(GITATTRIBUTES_LINE.replace(/[.*]/g, '\\$&')));
  assert.match(await readFile(join(root, MEMORY_GITIGNORE_PATH), 'utf8'), /cache\//);
  assert.equal(await exists(join(root, '.git', PIN_FILENAME)), true);
  assert.equal(driverConfigured(root), true);
});
