// subagent-stop: a subagent that did material work it did not record is
// nudged once when it finishes; the flag is per agent, a record inside the
// subagent clears it, and every other case allows the stop silently.
import { execFile as execFileCallback, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { HOOK_EVENTS, formatCopilotResponse } from '../lib/memory/hooks.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { readHookState } from '../lib/memory/hook-state.mjs';

process.env.MNEMA_DISCOVERY = 'off';
const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const dirs = [];
test.after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function repo() {
  const root = await mkdtemp(join(tmpdir(), 'mnema-substop-'));
  dirs.push(root);
  const git = (...args) => execFile('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: root });
  await git('init', '-q');
  await writeFile(join(root, 'README.md'), 'hi\n');
  await git('add', '.');
  await git('commit', '-qm', 'init');
  await initMemoryProject(root, { now: new Date('2026-12-15T10:00:00Z'), setup: false });
  return root;
}

function hook(root, event, input, flags = []) {
  const env = { ...process.env, MNEMA_SCHEDULE: 'off', MNEMA_DISCOVERY: 'off' };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.MNEMA_BIN;
  delete env.MNEMA_CAPTURE_NUDGE;
  const result = spawnSync(process.execPath, [cliPath, 'hook', event, '--root', root, ...flags], { cwd: root, env, input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8' });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

const edit = (agent, session = 's1') => ({ session_id: session, cwd: undefined, tool_name: 'Edit', tool_input: { file_path: 'a.js' }, ...(agent ? { agent_id: agent } : {}) });
const stopInput = (agent, extra = {}) => ({ session_id: 's1', hook_event_name: 'SubagentStop', ...(agent ? { agent_id: agent } : {}), ...extra });

test('a subagent that edited without recording is nudged once, others stay silent', async () => {
  const root = await repo();
  assert.equal(hook(root, 'post-tool-use', edit('agentA')).code, 0);
  const state = (await readHookState(root)).sessions.s1;
  assert.equal(state.material_work_unrecorded, true);
  assert.equal(state.agents.agentA.material_work_unrecorded, true);

  const first = hook(root, 'subagent-stop', stopInput('agentA'));
  assert.equal(first.code, 0);
  const body = JSON.parse(first.stdout);
  assert.equal(body.decision, 'block');
  assert.match(body.reason, /not in project memory/);
  assert.match(body.reason, /record/);

  const second = hook(root, 'subagent-stop', stopInput('agentA'));
  assert.equal(second.code, 0);
  assert.equal(second.stdout.trim(), '');

  assert.equal(hook(root, 'subagent-stop', stopInput('agentB')).stdout.trim(), '');
  assert.equal(hook(root, 'subagent-stop', stopInput(null)).stdout.trim(), '');
  // The session-level flag (for the main Stop) is untouched by the subagent nudge.
  assert.equal((await readHookState(root)).sessions.s1.material_work_unrecorded, true);
});

test('Copilot: a subagent edit (camelCase agentId) is nudged at its Claude-named SubagentStop', async () => {
  const root = await repo();
  // Copilot CLI: tool calls made by a subagent carry agentId (camelCase events);
  // Claude-named events such as SubagentStop carry snake_case agent_id.
  const post = { sessionId: 'c1', toolName: 'edit', toolArgs: JSON.stringify({ path: 'a.js' }), agentId: 'sub1' };
  assert.equal(hook(root, 'post-tool-use', post, ['--copilot']).code, 0);
  const stop = hook(root, 'subagent-stop', { session_id: 'c1', hookEventName: 'SubagentStop', agent_id: 'sub1' }, ['--copilot']);
  assert.equal(stop.code, 0);
  assert.equal(JSON.parse(stop.stdout).decision, 'block');
  assert.equal(hook(root, 'subagent-stop', { session_id: 'c1', hookEventName: 'SubagentStop', agent_id: 'sub1' }, ['--copilot']).stdout.trim(), '{}');
});

test('a record made inside the subagent clears its flag', async () => {
  const root = await repo();
  hook(root, 'post-tool-use', edit('agentA'));
  hook(root, 'post-tool-use', { session_id: 's1', agent_id: 'agentA', tool_name: 'mnema_record', tool_input: {} });
  const state = (await readHookState(root)).sessions.s1;
  assert.equal(state.agents.agentA.material_work_unrecorded, false);
  assert.equal(state.material_work_unrecorded, false);
  assert.equal(hook(root, 'subagent-stop', stopInput('agentA')).stdout.trim(), '');
});

test('the main session editing does not flag a subagent', async () => {
  const root = await repo();
  hook(root, 'post-tool-use', edit(null));
  assert.equal(hook(root, 'subagent-stop', stopInput('agentA')).stdout.trim(), '');
});

test('a continued run (stop_hook_active) and the opt-out are silent', async () => {
  const root = await repo();
  hook(root, 'post-tool-use', edit('agentA'));
  assert.equal(hook(root, 'subagent-stop', stopInput('agentA', { stop_hook_active: true })).stdout.trim(), '');
  const off = spawnSync(process.execPath, [cliPath, 'hook', 'subagent-stop', '--root', root], { cwd: root, env: { ...process.env, MNEMA_CAPTURE_NUDGE: '0', MNEMA_DISCOVERY: 'off' }, input: JSON.stringify(stopInput('agentA')), encoding: 'utf8' });
  assert.equal(off.stdout.trim(), '');
  // Neither silent path used up the nudge.
  assert.match(hook(root, 'subagent-stop', stopInput('agentA')).stdout, /block/);
});

test('the agents map stays bounded', async () => {
  const root = await repo();
  for (let index = 0; index < 23; index += 1) hook(root, 'post-tool-use', edit(`agent${index}`));
  const agents = Object.keys((await readHookState(root)).sessions.s1.agents);
  assert.equal(agents.length, 20);
  assert.ok(agents.includes('agent22') && !agents.includes('agent0'));
});

test('malformed input exits 0 with no output', async () => {
  const root = await repo();
  for (const input of ['{not json', '', '[]', '{"agent_id":42}']) {
    const result = hook(root, 'subagent-stop', input);
    assert.equal(result.code, 0, input);
    assert.equal(result.stdout.trim(), '', input);
  }
});

test('subagent-stop is a known event and Copilot passes the nudge through', () => {
  assert.ok(HOOK_EVENTS.includes('subagent-stop'));
  const nudge = `${JSON.stringify({ decision: 'block', reason: 'record it' })}\n`;
  assert.equal(formatCopilotResponse('subagent-stop', { exitCode: 0, stdout: nudge, stderr: '' }).stdout, nudge);
  assert.equal(formatCopilotResponse('subagent-stop', { exitCode: 0, stdout: '', stderr: '' }).stdout, '{}\n');
});
