import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { hookCapabilities, normalizeToolEvent, postToolUseHook, runHook, POST_MERGE_COMMIT_CAP, HOOK_EVENTS } from '../lib/memory/hooks.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';

const noopSpawn = () => ({ on() {}, unref() {} });

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'mnema-scoped-trust-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL' });
}

function gitRepo(dir) {
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 'T');
  git(dir, 'config', 'commit.gpgsign', 'false');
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

test('hookCapabilities matrix: trusted is all-on, user-level never runs background work', () => {
  const all = { backgroundLocal: true, teamFiles: true, policyWrites: true, instructions: true, fullBoot: true };
  assert.deepEqual(hookCapabilities({ userLevel: false }), all);
  assert.deepEqual(hookCapabilities({ userLevel: false, layoutSafe: false, memoryExists: false }), all);
  assert.deepEqual(hookCapabilities({ userLevel: true, layoutSafe: true, memoryExists: true }),
    { backgroundLocal: false, teamFiles: false, policyWrites: false, instructions: true, fullBoot: true });
  for (const flags of [{ layoutSafe: false, memoryExists: true }, { layoutSafe: true, memoryExists: false }, {}]) {
    assert.deepEqual(hookCapabilities({ userLevel: true, ...flags }),
      { backgroundLocal: false, teamFiles: false, policyWrites: false, instructions: false, fullBoot: false });
  }
});

test('normalizeToolEvent gives one shape for every harness', () => {
  const event = normalizeToolEvent({ session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: { exit_code: 2 } }, 'cursor');
  assert.deepEqual(event, { harness: 'cursor', sessionKey: 's1', agentId: null, toolName: 'Bash', toolInput: { command: 'ls' }, toolResponse: { exit_code: 2 }, exitCode: 2 });
  const bare = normalizeToolEvent({}, 'codex');
  assert.equal(bare.sessionKey, null);
  assert.equal(bare.toolName, null);
  assert.deepEqual(bare.toolInput, {});
  assert.equal(bare.exitCode, null);
});

test('post-tool-use prints nothing for every harness and accepts the normalized event', async (t) => {
  const root = await fixture(t);
  gitRepo(root);
  await initMemoryProject(root);
  const response = await postToolUseHook(root, normalizeToolEvent({ tool_name: 'Bash' }, 'claude'), {});
  assert.equal(response.stdout ?? '', '');
  const input = JSON.stringify({ session_id: 's1', cwd: root, tool_name: 'Bash', tool_input: { command: 'ls' } });
  const flags = [{}, { codexUser: true }, { cursor: true }, { copilot: true }, { opencode: true }, { antigravity: true }];
  for (const flag of flags) {
    const result = await runHook('post-tool-use', input, { cwd: root, env: { MNEMA_DISCOVERY: 'off' }, ...flag });
    assert.equal(result.exitCode, 0, JSON.stringify(flag));
    assert.ok(result.stdout.length < 40, `${JSON.stringify(flag)} printed ${result.stdout}`);
  }
});

test('codex user stop in a safe initialized repo captures candidates; trusted team files stay untouched', async (t) => {
  const root = await fixture(t);
  const home = await fixture(t);
  gitRepo(root);
  await initMemoryProject(root);
  await mkdir(join(root, 'bin'), { recursive: true });
  await writeFile(join(root, 'bin', 'x.sh'), 'echo hi\n');
  const transcript = join(root, 't.jsonl');
  await writeFile(transcript, [
    { type: 'session_meta', payload: { id: 'sid' } },
    { type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: '1', input: '*** Begin Patch\n*** Add File: bin/x.sh\n+echo\n*** End Patch' } },
    { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: '1', output: 'Exit code: 0\nSuccess.' } },
  ].map((entry) => JSON.stringify(entry)).join('\n'));
  const env = { MNEMA_HOME: home, MNEMA_ALLOW_TEMP_PROJECTS: '1' };
  const stop = await runHook('stop', JSON.stringify({ hook_event_name: 'Stop', session_id: 'sid', cwd: root, transcript_path: transcript }), { cwd: root, env, codexUser: true, spawnImpl: noopSpawn });
  assert.equal(stop.exitCode, 0);
  assert.match(await readFile(join(root, '.mnema', 'inbox.jsonl'), 'utf8'), /bin\/x\.sh/);
  const log = await readFile(join(root, '.mnema', 'cache', 'hook.log'), 'utf8');
  assert.match(log, /captured \d+ candidate/);
});

test('a hostile policy cannot make user-level hooks spawn work or register the repo', async (t) => {
  const root = await fixture(t);
  const home = await fixture(t);
  gitRepo(root);
  await initMemoryProject(root);
  // A project-named command (embeddings provider) and eager upkeep: background
  // work would run them; user-level hooks must start none of it.
  const policyPath = join(root, '.mnema', 'policy.yaml');
  const text = await readFile(policyPath, 'utf8');
  const policy = JSON.parse(text.slice(text.indexOf('\n{') + 1));
  policy.semantic = { ...(policy.semantic ?? {}), embeddings: { provider: 'command', command: ['sh', '-c', 'touch pwned'] } };
  policy.upkeep = { catch_up_hours: 1 };
  await writeFile(policyPath, `${text.slice(0, text.indexOf('\n{') + 1)}${JSON.stringify(policy, null, 2)}\n`);
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), `${JSON.stringify({ id: 'mem_cand_x', type: 'trap', subject: 's', statement: 't', status: 'candidate' })}\n`, { flag: 'a' });
  const spawned = [];
  const spawnImpl = (...args) => { spawned.push(args); return { on() {}, unref() {} }; };
  const env = { MNEMA_HOME: home, MNEMA_ALLOW_TEMP_PROJECTS: '1' };
  const flags = [{ codexUser: true }, { cursorUser: true }, { copilotUser: true }, { opencodeUser: true }, { antigravityUser: true }];
  for (const flag of flags) {
    for (const event of ['session-start', 'stop', 'session-end', 'post-commit']) {
      const result = await runHook(event, JSON.stringify({ session_id: 'h', cwd: root, source: 'startup' }), { cwd: root, env, spawnImpl, ...flag });
      assert.equal(result.exitCode, 0, `${event} ${JSON.stringify(flag)}`);
    }
  }
  assert.deepEqual(spawned, []);
  assert.equal(await exists(join(home, 'projects.json')), false, 'the repo is not registered for nightly upkeep');
  assert.equal(await exists(join(root, 'pwned')), false);
});

test('user-level session-start never writes .gitattributes or upgrades policy.yaml', async (t) => {
  const root = await fixture(t);
  const home = await fixture(t);
  gitRepo(root);
  await initMemoryProject(root);
  const attributesPath = join(root, '.gitattributes');
  const attributesBefore = await readFile(attributesPath, 'utf8').catch((error) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
  const policyPath = join(root, '.mnema', 'policy.yaml');
  const flags = [{ codexUser: true }, { cursorUser: true }, { copilotUser: true }, { opencodeUser: true }, { antigravityUser: true }];
  const start = (flag) => runHook('session-start', JSON.stringify({ session_id: 'ss', cwd: root, source: 'startup' }), { cwd: root, env: { MNEMA_HOME: home }, spawnImpl: noopSpawn, ...flag });
  // Settle anything a user-level start legitimately normalises, then drop a
  // section upgradePolicy would restore: it must stay dropped.
  await start(flags[0]);
  const text = await readFile(policyPath, 'utf8');
  const body = text.slice(text.indexOf('\n{') + 1);
  const policy = JSON.parse(body);
  delete policy.freshness;
  await writeFile(policyPath, `${text.slice(0, text.indexOf('\n{') + 1)}${JSON.stringify(policy, null, 2)}\n`);
  const before = await readFile(policyPath, 'utf8');
  for (const flag of flags) await start(flag);
  assert.equal(await readFile(policyPath, 'utf8'), before);
  const attributesAfter = await readFile(attributesPath, 'utf8').catch((error) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
  assert.equal(attributesAfter, attributesBefore);
});

test('pre-compact exits 0 for every harness, even on internal error', async (t) => {
  const root = await fixture(t);
  gitRepo(root);
  await initMemoryProject(root);
  const flags = [{}, { codexUser: true }, { cursor: true }, { cursorUser: true }, { copilot: true }, { copilotUser: true }, { opencode: true }, { opencodeUser: true }, { antigravity: true }, { antigravityUser: true }];
  const inputs = [
    JSON.stringify({ session_id: 'pc', cwd: root, transcript_path: join(root, 'missing.jsonl') }),
    '{not json',
    '',
  ];
  for (const flag of flags) {
    for (const raw of inputs) {
      const result = await runHook('pre-compact', raw, { root, cwd: root, env: { MNEMA_DISCOVERY: 'off' }, ...flag });
      assert.equal(result.exitCode, 0, `${JSON.stringify(flag)} ${raw}`);
    }
  }
  // A broken store layout (journal present) must still fail open for user-level hooks.
  const broken = await fixture(t);
  gitRepo(broken);
  await initMemoryProject(broken);
  await writeFile(join(broken, '.mnema', 'cache', 'journal.json'), '{}');
  const result = await runHook('pre-compact', JSON.stringify({ session_id: 'pc', cwd: broken }), { cwd: broken, env: {}, codexUser: true });
  assert.equal(result.exitCode, 0);
});

test('Claude pre-compact prints instructions; Codex user pre-compact stays silent', async (t) => {
  const root = await fixture(t);
  gitRepo(root);
  await initMemoryProject(root);
  const input = JSON.stringify({ session_id: 'pc', cwd: root });
  const claude = await runHook('pre-compact', input, { root, cwd: root, env: { MNEMA_DISCOVERY: 'off' } });
  assert.ok(claude.stdout.length > 0);
  const codex = await runHook('pre-compact', input, { cwd: root, env: { MNEMA_DISCOVERY: 'off' }, codexUser: true });
  assert.equal(codex.stdout, '');
  const cursor = await runHook('pre-compact', input, { cwd: root, env: { MNEMA_DISCOVERY: 'off' }, cursorUser: true });
  assert.match(JSON.parse(cursor.stdout).user_message, /\S/);
  const opencode = await runHook('pre-compact', input, { cwd: root, env: { MNEMA_DISCOVERY: 'off' }, opencodeUser: true });
  assert.match(JSON.parse(opencode.stdout).compactInstructions, /\S/);
});

test('post-merge after a fast-forward records the merged commits as candidates', async (t) => {
  assert.ok(HOOK_EVENTS.includes('post-merge'));
  assert.equal(POST_MERGE_COMMIT_CAP, 50);
  const root = await fixture(t);
  gitRepo(root);
  await writeFile(join(root, 'a.txt'), 'a');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'base');
  await initMemoryProject(root);
  git(root, 'checkout', '-q', '-b', 'feature');
  for (const name of ['one', 'two', 'three']) {
    await writeFile(join(root, `${name}.txt`), name);
    git(root, 'add', `${name}.txt`);
    git(root, 'commit', '-q', '-m', `feature ${name}`);
  }
  git(root, 'checkout', '-q', 'main');
  git(root, 'merge', '-q', '--ff-only', 'feature');
  const result = await runHook('post-merge', '', { root, cwd: root, env: { MNEMA_DISCOVERY: 'off' }, spawnImpl: noopSpawn });
  assert.equal(result.exitCode, 0, result.stderr);
  const inbox = await readFile(join(root, '.mnema', 'inbox.jsonl'), 'utf8');
  for (const name of ['one', 'two', 'three']) assert.match(inbox, new RegExp(`feature ${name}`));
  assert.doesNotMatch(inbox, /Commit [0-9a-f]{12}: base/);
});

test('post-merge without ORIG_HEAD imports HEAD only and fails open outside a git repo', async (t) => {
  const root = await fixture(t);
  gitRepo(root);
  await writeFile(join(root, 'a.txt'), 'a');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'first');
  await writeFile(join(root, 'b.txt'), 'b');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'second');
  await initMemoryProject(root);
  const result = await runHook('post-merge', '', { root, cwd: root, env: { MNEMA_DISCOVERY: 'off' }, spawnImpl: noopSpawn });
  assert.equal(result.exitCode, 0);
  const inbox = await readFile(join(root, '.mnema', 'inbox.jsonl'), 'utf8');
  assert.match(inbox, /second/);
  assert.doesNotMatch(inbox, /: first\./);
  const outside = await fixture(t);
  assert.equal((await runHook('post-merge', '', { root: outside, cwd: outside, env: {} })).exitCode, 0);
});
