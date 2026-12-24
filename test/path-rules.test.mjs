import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { withAiOff } from './helpers/policy.mjs';
import { runHook } from '../lib/memory/hooks.mjs';
import { boundAgents, readHookState, updateHookSession } from '../lib/memory/hook-state.mjs';
import { defaultPolicy } from '../lib/memory/policy.mjs';
import { initMemoryProject, memoryPaths } from '../lib/memory/store.mjs';

const execFile = promisify(execFileCallback);
const noopSpawn = () => ({ on() {}, unref() {} });
const FRONTEND_TEXT = 'Use design tokens, never raw colors.';

async function project(t, { policy = {} } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mnema-path-rules-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await execFile('git', ['init', '-q'], { cwd: root });
  await initMemoryProject(root);
  await writeFile(memoryPaths(root).policy, JSON.stringify(withAiOff({ ...defaultPolicy(), ...policy })), 'utf8');
  return root;
}

async function rulesFile(root, domains, version = 1) {
  const path = join(root, '..', `rules-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  await writeFile(path, JSON.stringify({ version, domains }), 'utf8');
  return path;
}

const FRONTEND = { frontend: { title: 'frontend', globs: ['src/**/*.tsx', 'docs/**'], text: FRONTEND_TEXT } };

function env(path) {
  return { MNEMA_DISCOVERY: 'off', ...(path ? { MNEMA_PATH_RULES: path } : {}) };
}

function claude(root, session, tool, file) {
  return JSON.stringify({ session_id: session, cwd: root, tool_name: tool, tool_input: { file_path: file } });
}

function context(result) {
  return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput?.additionalContext ?? '' : '';
}

test('an edit injects matching domain rules once per session', async (t) => {
  const root = await project(t);
  const rules = await rulesFile(root, FRONTEND);
  t.after(() => rm(rules, { force: true }));
  const call = (session) => runHook('pre-tool-use', claude(root, session, 'Edit', join(root, 'src', 'App.tsx')), { env: env(rules), cwd: root, spawnImpl: noopSpawn });
  const first = await call('s1');
  assert.equal(first.exitCode, 0);
  assert.match(context(first), /Rules for frontend files \(shown once per session\):/);
  assert.ok(context(first).includes(FRONTEND_TEXT));
  assert.equal(context(await call('s1')), '');
  assert.ok(context(await call('s2')).includes(FRONTEND_TEXT));
});

test('compaction drops the rules from the context, so the next matching edit sends them again', async (t) => {
  const root = await project(t);
  const rules = await rulesFile(root, FRONTEND);
  t.after(() => rm(rules, { force: true }));
  const options = { env: env(rules), cwd: root, spawnImpl: noopSpawn };
  const edit = () => runHook('pre-tool-use', claude(root, 's1', 'Edit', join(root, 'src', 'App.tsx')), options);
  for (const [event, extra] of [['pre-compact', { trigger: 'auto' }], ['session-start', { source: 'compact' }]]) {
    assert.ok(context(await edit()).includes(FRONTEND_TEXT), event);
    assert.equal(context(await edit()), '');
    await runHook(event, JSON.stringify({ session_id: 's1', cwd: root, ...extra }), options);
  }
  assert.ok(context(await edit()).includes(FRONTEND_TEXT));
});

test('a session opened again by a new app process gets the rules again', async (t) => {
  const root = await project(t);
  const rules = await rulesFile(root, FRONTEND);
  t.after(() => rm(rules, { force: true }));
  const options = { env: env(rules), root, opencode: true, spawnImpl: noopSpawn };
  let clock = Date.now();
  const start = () => runHook('session-start', JSON.stringify({ sessionID: 'oc1', cwd: root, source: 'startup' }), { ...options, now: new Date(clock += 60_000) });
  const edit = async () => JSON.parse((await runHook('pre-tool-use', JSON.stringify({ sessionID: 'oc1', cwd: root, tool: 'edit', input: { filePath: join(root, 'src', 'App.tsx') } }), options)).stdout);
  await start();
  assert.ok((await edit()).rules.includes(FRONTEND_TEXT));
  assert.equal((await edit()).rules, undefined);
  await start();
  assert.ok((await edit()).rules.includes(FRONTEND_TEXT));
});

test('a subagent and its parent each get the rules once', async (t) => {
  const root = await project(t);
  const rules = await rulesFile(root, FRONTEND);
  t.after(() => rm(rules, { force: true }));
  const options = { env: env(rules), cwd: root, spawnImpl: noopSpawn };
  const edit = async (agent) => {
    const input = { ...JSON.parse(claude(root, 's1', 'Edit', join(root, 'src', 'App.tsx'))), ...(agent ? { agent_id: agent } : {}) };
    return context(await runHook('pre-tool-use', JSON.stringify(input), options)).includes(FRONTEND_TEXT);
  };
  assert.deepEqual([await edit('a1'), await edit('a1'), await edit(), await edit(), await edit('a2')], [true, false, true, false, true]);
  // Many read-only subagents do not push out one with unsaved work, whose save reminder reads its slot.
  await updateHookSession(root, 's1', (entry) => ({ ...entry, agents: { busy: { material_work_unrecorded: true }, ...entry.agents } }));
  for (let i = 0; i < 22; i += 1) await edit(`reader${i}`);
  const { agents } = (await readHookState(root)).sessions.s1;
  assert.equal(Object.keys(agents).length, 20);
  assert.equal(agents.busy.material_work_unrecorded, true);
  assert.equal(await edit('a1'), true); // its slot was dropped, so it is told again
  // A subagent's own compaction resets its slot only.
  await runHook('pre-compact', JSON.stringify({ session_id: 's1', cwd: root, trigger: 'auto', agent_id: 'a1' }), options);
  assert.deepEqual([await edit('a1'), await edit()], [true, false]);
});

test('a read also injects rules, and a non-matching path injects nothing', async (t) => {
  const root = await project(t);
  const rules = await rulesFile(root, FRONTEND);
  t.after(() => rm(rules, { force: true }));
  const options = { env: env(rules), cwd: root, spawnImpl: noopSpawn };
  const miss = await runHook('pre-tool-use', claude(root, 'r1', 'Read', join(root, 'lib', 'a.mjs')), options);
  assert.equal(context(miss), '');
  const read = await runHook('pre-tool-use', claude(root, 'r1', 'Read', join(root, 'src', 'ui', 'B.tsx')), options);
  assert.ok(context(read).includes(FRONTEND_TEXT));
});

test('a missing, unreadable or invalid rules file changes nothing and never throws', async (t) => {
  const root = await project(t);
  const bad = join(root, '..', `bad-rules-${Date.now()}.json`);
  t.after(() => rm(bad, { force: true }));
  await writeFile(bad, '{not json', 'utf8');
  const wrongVersion = await rulesFile(root, FRONTEND, 2);
  t.after(() => rm(wrongVersion, { force: true }));
  for (const path of [join(root, 'nope.json'), bad, wrongVersion, root]) {
    const result = await runHook('pre-tool-use', claude(root, 'bad', 'Edit', join(root, 'src', 'App.tsx')), { env: env(path), cwd: root, spawnImpl: noopSpawn });
    assert.deepEqual([result.exitCode, result.stdout], [0, '']);
  }
});

test('invalid domains are ignored and text is capped', async (t) => {
  const root = await project(t);
  const rules = await rulesFile(root, {
    Bad_Name: { title: 'x', globs: ['**'], text: 'nope-name' },
    nogl: { title: 'x', globs: [''], text: 'nope-glob' },
    notext: { title: 'x', globs: ['**'], text: 5 },
    long: { title: 'long', globs: ['src/**'], text: 'a'.repeat(5000) },
  });
  t.after(() => rm(rules, { force: true }));
  const result = await runHook('pre-tool-use', claude(root, 'cap', 'Edit', join(root, 'src', 'x.ts')), { env: env(rules), cwd: root, spawnImpl: noopSpawn });
  const text = context(result);
  assert.ok(!text.includes('nope'));
  assert.ok(text.includes('a'.repeat(1000)));
  assert.ok(!text.includes('a'.repeat(1001)));
});

test('a denied guarded edit stays denied with no rules text', async (t) => {
  const root = await project(t, { policy: { context: { docs_access: 'block', human_docs: ['docs/**'] } } });
  await writeFile(join(root, 'guide.md'), '', 'utf8');
  const rules = await rulesFile(root, FRONTEND);
  t.after(() => rm(rules, { force: true }));
  const denied = await runHook('pre-tool-use', claude(root, 'd1', 'Edit', join(root, 'docs', 'guide.md')), { env: env(rules), cwd: root, spawnImpl: noopSpawn });
  assert.equal(denied.exitCode, 2);
  assert.equal(denied.stdout, '');
  assert.ok(!denied.stderr.includes(FRONTEND_TEXT));
});

test('a guard-blocked call does not use up the domain, and many matched domains are never cut', async (t) => {
  const root = await project(t, { policy: { mode: 'block-capable', blocked_commands: ['sed -i*'] } });
  const big = (name) => ({ title: name, globs: [`${name}/**`], text: `${name}:${'r'.repeat(990)}` });
  const rules = await rulesFile(root, { ...FRONTEND, ...Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((name) => [name, big(name)])) });
  t.after(() => rm(rules, { force: true }));
  const options = { env: env(rules), cwd: root, spawnImpl: noopSpawn };
  const bash = (command) => JSON.stringify({ session_id: 'g1', cwd: root, tool_name: 'Bash', tool_input: { command } });

  const blocked = await runHook('pre-tool-use', bash('sed -i s/a/b/ src/App.tsx'), options);
  assert.equal(blocked.exitCode, 2);
  assert.ok(!blocked.stderr.includes(FRONTEND_TEXT));
  assert.ok(context(await runHook('pre-tool-use', claude(root, 'g1', 'Read', join(root, 'src', 'App.tsx')), options)).includes(FRONTEND_TEXT));

  // Five ~1,000-character domains exceed one hook's 4,000-character note: the
  // ones that fit come now, whole, and the rest on the next matching call.
  const patch = ['*** Begin Patch', ...['a', 'b', 'c', 'd', 'e'].map((name) => `*** Add File: ${name}/x.ts\n+x`), '*** End Patch'].join('\n');
  const multi = (session) => JSON.stringify({ session_id: session, cwd: root, tool_name: 'apply_patch', tool_input: { command: patch } });
  const seen = [];
  for (let round = 0; round < 3; round += 1) {
    const text = context(await runHook('pre-tool-use', multi('g2'), options));
    for (const name of ['a', 'b', 'c', 'd', 'e']) {
      if (text.includes(`${name}:${'r'.repeat(990)}`)) seen.push(name);
      else assert.ok(!text.includes(`${name}:`), `${name} cut`);
    }
  }
  assert.deepEqual([...seen].sort(), ['a', 'b', 'c', 'd', 'e']);
});

test('user-hook output shapes carry the rules text', async (t) => {
  const root = await project(t);
  const rules = await rulesFile(root, FRONTEND);
  t.after(() => rm(rules, { force: true }));
  const file = join(root, 'src', 'App.tsx');
  const options = { env: env(rules), cwd: root, spawnImpl: noopSpawn };
  const copilot = await runHook('pre-tool-use', JSON.stringify({ sessionId: 'cop', cwd: root, toolName: 'edit', toolArgs: JSON.stringify({ path: file }) }), { ...options, copilot: true });
  assert.ok(copilot.stdout.includes(FRONTEND_TEXT), copilot.stdout);
  const cursor = await runHook('pre-tool-use', JSON.stringify({ hook_event_name: 'preToolUse', conversation_id: 'cur', tool_name: 'Write', tool_input: { file_path: file }, cwd: root, workspace_roots: [root] }), { ...options, cursor: true });
  assert.ok(cursor.stdout.includes(FRONTEND_TEXT), cursor.stdout);
  assert.equal(JSON.parse(cursor.stdout).permission, 'allow');
  const codex = await runHook('pre-tool-use', JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'cdx', cwd: root, tool_name: 'Edit', tool_input: { file_path: file } }), { ...options, codexUser: true });
  assert.ok(codex.stdout.includes(FRONTEND_TEXT), codex.stdout);
});

test('a path outside the project root is ignored', async (t) => {
  const root = await project(t);
  const rules = await rulesFile(root, { all: { title: 'all', globs: ['**'], text: 'everything' } });
  t.after(() => rm(rules, { force: true }));
  const result = await runHook('pre-tool-use', claude(root, 'out', 'Read', join(root, '..', 'elsewhere', 'a.ts')), { env: env(rules), cwd: root, spawnImpl: noopSpawn });
  assert.equal(context(result), '');
});

test('the subagent just written keeps its slot even when all others have unsaved work', () => {
  const busy = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`busy${i}`, { material_work_unrecorded: true }]));
  const kept = boundAgents({ ...busy, now: { rules_shown: ['x'] } }, 'now');
  assert.deepEqual([Object.keys(kept).length, 'now' in kept, 'busy0' in kept, 'busy1' in kept], [20, true, false, true]);
});
