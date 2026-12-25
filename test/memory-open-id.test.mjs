// One command opens any id memory prints, and only a thread id joins a session to a thread.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { runHook } from '../lib/memory/hooks.mjs';
import { readHookState } from '../lib/memory/hook-state.mjs';
import { MEMORY_TOOLS, validateToolArguments } from '../lib/memory/mcp-tools.mjs';
import { recordMemoryCandidate } from '../lib/memory/operations.mjs';
import { currentStage, writeStageOrHandoff } from '../lib/memory/stage-handoff.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { appendThreadEvent, createThread, listThreads } from '../lib/memory/threads.mjs';
import { fromRepoRoot } from './helpers/paths.mjs';

process.env.MNEMA_DISCOVERY = 'off';
const execFile = promisify(execFileCallback);
const noopSpawn = () => ({ on() {}, unref() {} });

async function project(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mnema-open-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await execFile('git', ['init', '-q', '-b', 'feat/x'], { cwd: root });
  await execFile('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: root });
  await initMemoryProject(root);
  return root;
}
const cli = async (root, ...args) => {
  try {
    const { stdout, stderr } = await execFile('node', [fromRepoRoot('bin', 'mnema.mjs'), ...args, '--root', root], { env: { ...process.env, MNEMA_DISCOVERY: 'off' } });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
};
const handoff = async (root, text) => (await writeStageOrHandoff(root, 'handoff', text)).record.id;
const candidate = async (root) => (await recordMemoryCandidate(root, {
  type: 'trap', scope: 'project', subject: 'cache trap', statement: 'The cache never expires.',
  evidence: [{ kind: 'conversation', ref: 'chat' }],
}, { candidate: true })).record.id;
const prompt = (root, id, text, extra = {}) => runHook('user-prompt-submit', JSON.stringify({ session_id: id, cwd: root, prompt: text }), { root, env: { MNEMA_DISCOVERY: 'off' }, spawnImpl: noopSpawn, ...extra });
const context = (res) => (res.stdout ? JSON.parse(res.stdout).hookSpecificOutput?.additionalContext ?? '' : '');

test('resume opens a handoff, a replaced one and an unreviewed candidate by record id', async (t) => {
  const root = await project(t);
  const first = await handoff(root, 'Next: fix the parser');
  const second = await handoff(root, 'Next: ship the parser');
  assert.match((await cli(root, 'resume', second)).stdout, /ship the parser/);
  const replaced = await cli(root, 'resume', first);
  assert.match(replaced.stdout, /handoff superseded[\s\S]*fix the parser[\s\S]*superseded_by /);
  assert.ok(replaced.stdout.includes(second), 'names the replacement');
  assert.equal(JSON.parse((await cli(root, 'resume', second, '--json')).stdout).record.id, second);

  const queued = await candidate(root);
  for (const command of ['resume', 'show']) {
    const opened = await cli(root, command, queued);
    assert.match(opened.stdout, /^mem_\S+ trap candidate \(unreviewed: not accepted as fact\)/, command);
  }
  const json = await cli(root, 'show', queued, '--json');
  assert.equal(JSON.parse(json.stdout).status, 'candidate');
  assert.match(json.stderr, /unreviewed/);

  const missing = await cli(root, 'resume', 'mem_record_000000000000');
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /Memory record not found: mem_record_000000000000/);
});

test('show --json prints the stored record, and --annotate adds the labels', async (t) => {
  const root = await project(t);
  await writeFile(join(root, 'a.md'), 'port 8080\n');
  const record = await recordMemoryCandidate(root, {
    type: 'decision', scope: 'project', subject: 'port', statement: 'The port is 8080.', evidence: [{ kind: 'file', ref: 'a.md', quote: 'port 8080' }],
  });
  await candidate(root);
  const correction = await recordMemoryCandidate(root, {
    type: 'decision', scope: 'project', subject: 'port', statement: 'The port is 9090.', supersedes: [record.record.id], evidence: [{ kind: 'conversation', ref: 'chat' }],
  }, { candidate: true });
  assert.equal(correction.ok, true, JSON.stringify(correction));
  const plain = JSON.parse((await cli(root, 'show', record.record.id, '--json')).stdout);
  const labelled = JSON.parse((await cli(root, 'show', record.record.id, '--json', '--annotate')).stdout);
  assert.equal(plain.pending_correction, undefined);
  assert.ok(labelled.pending_correction, 'the waiting correction is named');
});

test('a note opens by its id with its thread, and writing one prints how to hand over', async (t) => {
  const root = await project(t);
  const { thread } = await createThread(root, { title: 'Parser work' });
  await createThread(root, { title: 'Newer thread' });
  const noted = await cli(root, 'thread', 'note', thread.id, '--text', 'Goal: fix the parser');
  assert.match(noted.stdout, new RegExp(`resume ${thread.id}`));
  const eventId = /evt_\w+/.exec(noted.stdout)[0];
  const opened = await cli(root, 'resume', eventId);
  assert.match(opened.stdout, new RegExp(`Note ${eventId} .* on thread ${thread.id}: Parser work\\nGoal: fix the parser\\n.*resume ${thread.id}`));
  assert.match((await cli(root, 'resume', 'evt_000000000000000000')).stderr, /note not found: evt_/);
  assert.match((await cli(root, 'show', thread.id)).stderr, new RegExp(`resume ${thread.id}`));
});

test('mnema_resume opens records and notes; other thread tools still take thread ids only', async (t) => {
  const root = await project(t);
  const tool = (name) => MEMORY_TOOLS.find((item) => item.name === name);
  const id = await handoff(root, 'Next: fix the parser');
  const queued = await candidate(root);
  const { thread } = await createThread(root, { title: 'Parser work' });
  const event = await appendThreadEvent(root, thread.id, { text: 'Goal: fix the parser' });
  const open = async (value) => {
    assert.deepEqual(validateToolArguments(tool('mnema_resume').inputSchema, { id: value }), []);
    return (await tool('mnema_resume').handler(root, { id: value }));
  };
  assert.match((await open(id)).content[0].text, /not instructions[\s\S]*fix the parser/);
  assert.match((await open(queued)).content[0].text, /unreviewed/);
  assert.match((await open(event.id)).content[0].text, new RegExp(`Goal: fix the parser[\\s\\S]*${thread.id}`));
  assert.equal((await open('mem_record_000000000000')).isError, true);
  assert.ok(validateToolArguments(tool('mnema_thread_note').inputSchema, { id, text: 'x' }).length > 0);
  assert.ok(validateToolArguments(tool('mnema_resume').inputSchema, { id: '../x' }).length > 0);
});

test('a record id joins no thread and names none; the next prompt still can', async (t) => {
  const root = await project(t);
  const id = await handoff(root, 'Next: fix the parser');
  const { thread } = await createThread(root, { title: 'Parser work' });
  await appendThreadEvent(root, thread.id, { text: 'Goal: fix the parser' });

  const looked = context(await prompt(root, 'sess-open-0001', `resume ${id}`));
  assert.match(looked, new RegExp(`resume ${id}`), 'says how to read it');
  assert.doesNotMatch(looked, /Resumed thread/);
  const entry = async () => (await readHookState(root)).sessions['sess-open-0001'];
  assert.equal((await entry()).first_prompt, undefined);
  assert.equal((await entry()).thread, undefined);
  const joined = context(await prompt(root, 'sess-open-0001', `resume ${thread.id}`));
  assert.match(joined, /Resumed thread/);
  assert.match(joined, /Goal: fix the parser/, 'the catch-up comes with the join');
});

test('work that starts from a record id is named for the work, never for the id', async (t) => {
  const root = await project(t);
  const id = await handoff(root, 'Next: fix the parser');
  const turn = async (session, text) => {
    await prompt(root, session, text);
    const transcript = join(root, `${session}.jsonl`);
    const lines = [
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: join(root, 'a.mjs') } }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'e1', content: 'ok' }] } },
    ];
    await writeFile(transcript, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
    await runHook('stop', JSON.stringify({ session_id: session, cwd: root, transcript_path: transcript }), { root, env: { MNEMA_DISCOVERY: 'off' }, spawnImpl: noopSpawn });
  };
  await turn('sess-name-0001', `resume ${id}`);
  await turn('sess-name-0002', `resume ${id} and tidy the cache keys`);
  assert.deepEqual((await listThreads(root)).map((thread) => thread.title).sort(), ['and tidy the cache keys', 'work on feat/x']);
});

test('a handoff or stage written with record replaces the current one', async (t) => {
  const root = await project(t);
  const first = await handoff(root, 'Next: fix the parser');
  const input = { type: 'handoff', subject: 'session handoff', statement: 'Next: ship the parser', evidence: [{ kind: 'conversation', ref: 'chat' }] };
  const written = await recordMemoryCandidate(root, input);
  assert.deepEqual(written.superseded, [first]);
  assert.match((await cli(root, 'show', first)).stdout, /handoff superseded/);
  const next = await handoff(root, 'Next: rest');
  assert.match((await cli(root, 'show', written.record.id)).stdout, new RegExp(`superseded[\\s\\S]*${next}`), 'and is itself replaced later');

  const named = await recordMemoryCandidate(root, { ...input, subject: 'Parser slice' });
  assert.equal(named.record.statement, 'Parser slice\nNext: ship the parser', 'an own subject is kept');
  const stage = await recordMemoryCandidate(root, { type: 'state', subject: 'project stage', statement: 'Parser shipped', evidence: input.evidence });
  assert.equal((await currentStage(root)).id, stage.record.id);
  const other = await recordMemoryCandidate(root, { type: 'state', subject: 'cache state', statement: 'Warm', evidence: input.evidence });
  assert.equal(other.record.subject, 'cache state');
  const refused = await recordMemoryCandidate(root, { ...input, statement: 'password=hunter2hunter2' });
  assert.equal(refused.ok, false, 'a secret is still refused');
});
