// What a guard warning says in the hook, when it is said again, and which checkout an edit belongs to.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { withAiOff } from './helpers/policy.mjs';
import { runHook, userPromptSubmitHook } from '../lib/memory/hooks.mjs';
import { defaultPolicy } from '../lib/memory/policy.mjs';
import { appendMemoryRecords, initMemoryProject, memoryPaths } from '../lib/memory/store.mjs';

const execFile = promisify(execFileCallback);
const spawnImpl = () => ({ on() {}, unref() {} });
const AT = '2026-01-01T00:00:00Z';
const RULES = { version: 1, domains: { data: { title: 'data', globs: ['data/**'], text: 'Data files are generated.' } } };

async function project(t, records = [], policy = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'mnema-guard-text-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'main');
  await mkdir(root);
  const git = (...args) => execFile('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root });
  await git('init', '-q');
  await git('commit', '-q', '--allow-empty', '-m', 'init');
  await initMemoryProject(root);
  await writeFile(memoryPaths(root).policy, JSON.stringify(withAiOff({ ...defaultPolicy(), ...policy })));
  if (records.length > 0) await appendMemoryRecords(root, records.map(trap));
  const rules = join(base, 'rules.json');
  await writeFile(rules, JSON.stringify(RULES));
  return { base, root, git, env: { MNEMA_DISCOVERY: 'off', MNEMA_PATH_RULES: rules } };
}
const trap = (fields) => ({
  schema_version: 'project-memory.event.v1', type: 'trap', scope: 'project', status: 'accepted',
  valid_from: AT, valid_until: null, supersedes: [], superseded_by: [],
  evidence: [{ kind: 'conversation', ref: 'chat', observed_at: AT }], confidence: 'high',
  review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: AT }, tags: [], created_by: 'human', created_at: AT, ...fields,
});
const context = (result) => (result.stdout ? JSON.parse(result.stdout).hookSpecificOutput?.additionalContext ?? '' : '');
const hook = (name, { root, env }, input) => runHook(name, JSON.stringify({ session_id: 'sess-guard-0001', cwd: root, ...input }), { root, cwd: root, env, spawnImpl });
const edit = (at, path, extra = {}) => hook('pre-tool-use', at, { tool_name: 'Edit', tool_input: { file_path: path }, ...extra });
const PARSER = { id: 'mem_parser', subject: 'Parser reads twice', statement: 'Editing `src/parser.mjs` needs the cache cleared, or the old tokens are read again.' };

test('a warning carries what the record says, not only its subject', async (t) => {
  const at = await project(t, [PARSER]);
  assert.match(context(await edit(at, join(at.root, 'src/parser.mjs'))), /`mem_parser` matches src\/parser\.mjs: .*or the old tokens are read again\./);
});

test('a warning is said once, and again after a compaction', async (t) => {
  const at = await project(t, [PARSER]);
  const warned = async (extra) => /mem_parser/.test(context(await edit(at, join(at.root, 'src/parser.mjs'), extra)));
  assert.deepEqual([await warned(), await warned()], [true, false]);
  await hook('pre-compact', at, {});
  assert.deepEqual([await warned(), await warned()], [true, false], 'after the pre-compact hook');
  await hook('session-start', at, { source: 'compact' });
  assert.equal(await warned(), true, 'after the session start that follows a compaction');
  assert.deepEqual([await warned({ agent_id: 'sub1' }), await warned({ agent_id: 'sub1' })], [true, false]);
  await hook('pre-compact', at, { agent_id: 'sub1' });
  assert.deepEqual([await warned({ agent_id: 'sub1' }), await warned()], [true, false], 'only the compacted agent hears it again');
});

test('an edit in another worktree is matched by its path there', async (t) => {
  const domains = [{ name: 'live-data', outcome: 'needs_human', reason: 'live data', paths: ['data/**'], commands: [], tags: [] }];
  const at = await project(t, [], { mode: 'block-capable', domains });
  for (const place of [join(at.base, 'side'), join(at.root, '.claude', 'worktrees', 'inner')]) {
    await at.git('worktree', 'add', '-q', '--detach', place);
    const result = await edit(at, join(place, 'data', 'new', 'x.csv'));
    assert.equal(result.exitCode, 2, `${place}: ${result.stderr} ${result.stdout} ${JSON.stringify(result.log)}`);
  }
  const rulesOnly = await project(t);
  const side = join(rulesOnly.base, 'side');
  await rulesOnly.git('worktree', 'add', '-q', '--detach', side);
  assert.match(context(await edit(rulesOnly, join(side, 'data', 'x.csv'))), /Data files are generated/);

  const other = join(at.base, 'other');
  await mkdir(join(other, 'data'), { recursive: true });
  await execFile('git', ['init', '-q'], { cwd: other });
  assert.equal((await edit(at, join(other, 'data', 'x.csv'))).exitCode, 0, 'another project is not this one');
});

test('the Codex prompt hook keeps the labels on the records it shows', async (t) => {
  const { root } = await project(t, [
    { ...PARSER, id: 'mem_quartz_old', type: 'script', subject: 'quartz tool', statement: 'quartz tool', tags: ['retired-tool'] },
    { ...PARSER, id: 'mem_quartz_note', subject: 'quartz note', statement: 'quartz note', tags: ['agent-recorded'] },
  ]);
  const text = context(await userPromptSubmitHook(root, { session_id: 'sess-guard-0002', prompt: 'quartz' }, { app: 'codex', env: { ...process.env, MNEMA_CLI_NAME: 'aw-memory' } }));
  assert.match(text, /mem_quartz_old` script retired: /);
  assert.match(text, /mem_quartz_note` trap agent-recorded: /);
});
