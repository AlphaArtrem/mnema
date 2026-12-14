// Three-way merge of the JSONL memory files (ledger-merge.mjs) and the git
// merge driver built on it: in-place edits on one branch and appends on the
// other merge into a valid ledger instead of union duplicates.
import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { keyOfPath, mergeJsonlThreeWay, runMergeDriver } from '../lib/memory/ledger-merge.mjs';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');

const line = (value) => JSON.stringify(value);
const text = (...values) => values.map((value) => `${typeof value === 'string' ? value : line(value)}\n`).join('');
const rec = (id, extra = {}) => ({ id, statement: id, created_at: '2026-01-01T00:00:00Z', ...extra });
const ids = (merged) => merged.text.split('\n').filter(Boolean).map((item) => JSON.parse(item).id);

test('unchanged keys stay; a change on one side wins; base order then ours then theirs additions', () => {
  const base = text(rec('a'), rec('b'), rec('c'));
  const ours = text(rec('a'), rec('b', { statement: 'b2' }), rec('c'), rec('o1'), rec('o2'));
  const theirs = text(rec('a'), rec('b'), rec('c', { statement: 'c2' }), rec('t1'));
  const merged = mergeJsonlThreeWay(base, ours, theirs);
  assert.deepEqual(ids(merged), ['a', 'b', 'c', 'o1', 'o2', 't1']);
  const byId = Object.fromEntries(merged.text.trim().split('\n').map((item) => [JSON.parse(item).id, JSON.parse(item)]));
  assert.equal(byId.b.statement, 'b2');
  assert.equal(byId.c.statement, 'c2');
  assert.deepEqual(merged.conflicts, []);
  assert.ok(merged.text.endsWith('\n'));
});

test('a deletion on one side with the other unchanged deletes; identical changes are clean', () => {
  const base = text(rec('a'), rec('b'), rec('c'));
  const ours = text(rec('a'), rec('c', { statement: 'same' }));
  const theirs = text(rec('a'), rec('b'), rec('c', { statement: 'same' }));
  const merged = mergeJsonlThreeWay(base, ours, theirs);
  assert.deepEqual(ids(merged), ['a', 'c']);
  assert.match(merged.text, /"same"/);
  assert.deepEqual(merged.conflicts, []);
});

test('both sides change or add the same key differently: the later timestamp wins, with a note', () => {
  const base = text(rec('a'));
  const ours = text(rec('a', { statement: 'ours', review: { reviewed_at: '2026-02-02T00:00:00Z' } }), rec('n', { statement: 'n-ours', created_at: '2026-03-01T00:00:00Z' }));
  const theirs = text(rec('a', { statement: 'theirs', review: { reviewed_at: '2026-02-03T00:00:00Z' } }), rec('n', { statement: 'n-theirs', created_at: '2026-02-01T00:00:00Z' }));
  const merged = mergeJsonlThreeWay(base, ours, theirs);
  assert.deepEqual(ids(merged), ['a', 'n']);
  assert.match(merged.text, /"theirs"/);
  assert.match(merged.text, /"n-ours"/);
  assert.deepEqual(merged.conflicts.map((item) => item.key).sort(), ['a', 'n']);
});

test('freshness lines are keyed by the whole line, and malformed lines survive verbatim with a conflict', () => {
  const base = text('{"record_id":"x","event":"baseline"}');
  const ours = text('{"record_id":"x","event":"baseline"}', '{"record_id":"x","event":"reanchor"}');
  const theirs = text('{"record_id":"y","event":"baseline"}');
  const merged = mergeJsonlThreeWay(base, ours, theirs, { keyOf: keyOfPath('.mnema/freshness.jsonl') });
  assert.deepEqual(merged.text.split('\n').filter(Boolean), ['{"record_id":"x","event":"reanchor"}', '{"record_id":"y","event":"baseline"}']);
  assert.deepEqual(merged.conflicts, []);

  const broken = mergeJsonlThreeWay(text(rec('a')), text(rec('a'), '{"id":"torn'), text(rec('a'), rec('t')));
  assert.ok(broken.text.includes('{"id":"torn'));
  assert.deepEqual(ids({ text: broken.text.split('\n').filter((item) => item !== '{"id":"torn').join('\n') }), ['a', 't']);
  assert.ok(broken.conflicts.some((item) => /malformed/.test(item.reason)));
});

test('runMergeDriver writes the merge to the ours path and exits 1 only on unparseable input', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mnema-ledger-merge-'));
  const [base, ours, theirs] = ['base', 'ours', 'theirs'].map((name) => join(dir, name));
  await writeFile(base, text(rec('a')));
  await writeFile(ours, text(rec('a'), rec('o')));
  await writeFile(theirs, text(rec('a'), rec('t')));
  assert.equal(await runMergeDriver(base, ours, theirs, '.mnema/events.jsonl'), 0);
  assert.deepEqual(ids({ text: await readFile(ours, 'utf8') }), ['a', 'o', 't']);

  // Unparseable input: ours is left exactly as it was and git gets exit 1.
  const before = text(rec('a'), rec('o2'));
  await writeFile(ours, before);
  await writeFile(theirs, text(rec('a'), 'not json'));
  assert.equal(await runMergeDriver(base, ours, theirs, '.mnema/events.jsonl'), 1);
  assert.equal(await readFile(ours, 'utf8'), before);
});

test('a record both sides superseded in place: links are unioned, status most decided, earliest end kept', () => {
  const at = '2026-01-01T00:00:00Z';
  const d = rec('d', { status: 'accepted', valid_until: null, supersedes: [], superseded_by: [] });
  const oursD = { ...d, status: 'superseded', valid_until: '2026-02-02T00:00:00Z', superseded_by: ['a1'], review: { reviewed_at: '2026-02-02T00:00:00Z' } };
  const theirsD = { ...d, status: 'superseded', valid_until: '2026-02-01T00:00:00Z', superseded_by: ['a2'], review: { reviewed_at: '2026-02-01T00:00:00Z' } };
  const merged = mergeJsonlThreeWay(text(d), text(oursD, rec('a1', { supersedes: ['d'], created_at: at })), text(theirsD, rec('a2', { supersedes: ['d'], created_at: at })));
  const byId = Object.fromEntries(merged.text.trim().split('\n').map((item) => [JSON.parse(item).id, JSON.parse(item)]));
  assert.deepEqual(byId.d.superseded_by, ['a1', 'a2']);
  assert.equal(byId.d.status, 'superseded');
  assert.equal(byId.d.valid_until, '2026-02-01T00:00:00Z');
  assert.deepEqual(ids(merged), ['d', 'a1', 'a2']);

  // Retired on one side, superseded on the other: the superseded link wins (the validator needs it).
  const retired = { ...d, status: 'retired', valid_until: '2026-02-03T00:00:00Z', review: { reviewed_at: '2026-02-03T00:00:00Z' } };
  const both = mergeJsonlThreeWay(text(d), text(retired), text(theirsD));
  const merged2 = JSON.parse(both.text.trim().split('\n')[0]);
  assert.equal(merged2.status, 'superseded');
  assert.deepEqual(merged2.superseded_by, ['a2']);
});

// ---------------------------------------------------------------------------
// End to end with git: two clones, amend on one, a new record on the other,
// both re-record the stage.

async function run(cmd, args, cwd) {
  try {
    const { stdout, stderr } = await execFile(cmd, args, { cwd, env: { ...process.env, MNEMA_SCHEDULE: 'off', MNEMA_DISCOVERY: 'off', GIT_CONFIG_NOSYSTEM: '1' } });
    return { code: 0, stdout, stderr };
  } catch (error) {
    if (typeof error.code !== 'number') throw error;
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

async function runMnema(root, args) {
  const result = await run(process.execPath, [cliPath, ...args, '--root', root], root);
  assert.equal(result.code, 0, `${args.join(' ')}: ${result.stderr}${result.stdout}`);
  return result;
}

async function git(root, args) {
  const result = await run('git', args, root);
  assert.equal(result.code, 0, `git ${args.join(' ')}: ${result.stderr}${result.stdout}`);
  return result;
}

async function recordAccepted(root, type, subject) {
  const recorded = JSON.parse((await runMnema(root, ['record', type, '--subject', subject, '--statement', `${subject} statement.`, '--evidence', 'file:notes.md', '--json'])).stdout);
  const id = recorded.id ?? recorded.record?.id ?? recorded.records?.[0]?.id;
  assert.match(String(id), /^mem_/, JSON.stringify(recorded));
  assert.equal(recorded.status, 'accepted');
  return id;
}

async function configure(root) {
  await git(root, ['config', 'user.email', 'test@example.invalid']);
  await git(root, ['config', 'user.name', 'test']);
  await git(root, ['config', 'merge.mnema-ledger.name', 'mnema ledger merge']);
  await git(root, ['config', 'merge.mnema-ledger.driver', `"${process.execPath}" "${cliPath}" merge-driver %O %A %B %P`]);
}

test('git merge of two clones with the mnema-ledger driver ends with a valid ledger', async () => {
  const a = await mkdtemp(join(tmpdir(), 'mnema-ledger-a-'));
  await git(a, ['init', '-q', '-b', 'main']);
  await configure(a);
  await writeFile(join(a, 'notes.md'), 'notes\n');
  await writeFile(join(a, '.gitattributes'), '.mnema/*.jsonl merge=mnema-ledger\n');
  await runMnema(a, ['init']);
  const decision = await recordAccepted(a, 'decision', 'database choice');
  await runMnema(a, ['stage', 'base stage']);
  await git(a, ['add', '-A']);
  await git(a, ['commit', '-q', '-m', 'base']);

  const parent = await mkdtemp(join(tmpdir(), 'mnema-ledger-b-'));
  const b = join(parent, 'b');
  await run('git', ['clone', '-q', a, b], parent);
  await configure(b);

  // Clone a: an in-place amend, then a stage re-record.
  await runMnema(a, ['amend', decision, '--statement', 'Use postgres 16.', '--reviewer', 'agent']);
  await runMnema(a, ['stage', 'stage from a']);
  await git(a, ['commit', '-q', '-am', 'a work']);

  // Clone b: a new record, then a stage re-record.
  await recordAccepted(b, 'trap', 'deploy wipes prod');
  await runMnema(b, ['stage', 'stage from b']);
  await git(b, ['add', '-A']);
  await git(b, ['commit', '-q', '-m', 'b work']);

  await git(a, ['pull', '-q', '--no-rebase', '--no-edit', b, 'main']);
  await runMnema(a, ['validate']);
  // One current stage, the newer one; the next write closes every current stage.
  await runMnema(a, ['stage', 'after merge']);
  const ledger = (await readFile(join(a, '.mnema', 'events.jsonl'), 'utf8')).split('\n').filter(Boolean).map((item) => JSON.parse(item));
  const idsSeen = ledger.map((item) => item.id);
  assert.equal(new Set(idsSeen).size, idsSeen.length, 'no duplicate ids');
  const listed = JSON.parse((await runMnema(a, ['list', '--json'])).stdout);
  const records = listed.records ?? listed;
  const currentStages = records.filter((item) => item.type === 'state' && item.status === 'accepted');
  assert.deepEqual(currentStages.map((item) => item.statement), ['after merge']);
  await runMnema(a, ['validate']);
});

test('git merge where both clones amended the same record ends valid and writable', async () => {
  const a = await mkdtemp(join(tmpdir(), 'mnema-ledger-a2-'));
  await git(a, ['init', '-q', '-b', 'main']);
  await configure(a);
  await writeFile(join(a, 'notes.md'), 'notes\n');
  await writeFile(join(a, '.gitattributes'), '.mnema/*.jsonl merge=mnema-ledger\n');
  await runMnema(a, ['init']);
  const decision = await recordAccepted(a, 'decision', 'database choice');
  await git(a, ['add', '-A']);
  await git(a, ['commit', '-q', '-m', 'base']);
  const parent = await mkdtemp(join(tmpdir(), 'mnema-ledger-b2-'));
  const b = join(parent, 'b');
  await run('git', ['clone', '-q', a, b], parent);
  await configure(b);

  await runMnema(a, ['amend', decision, '--statement', 'Use postgres 16.', '--reviewer', 'agent']);
  await git(a, ['commit', '-q', '-am', 'a amend']);
  await runMnema(b, ['amend', decision, '--statement', 'Use postgres 17.', '--reviewer', 'agent']);
  await git(b, ['commit', '-q', '-am', 'b amend']);

  await git(a, ['pull', '-q', '--no-rebase', '--no-edit', b, 'main']);
  await runMnema(a, ['validate']);
  await runMnema(a, ['stage', 'after merge']);
  await runMnema(a, ['validate']);
  const ledger = (await readFile(join(a, '.mnema', 'events.jsonl'), 'utf8')).split('\n').filter(Boolean).map((item) => JSON.parse(item));
  const original = ledger.find((item) => item.id === decision);
  assert.equal(original.status, 'superseded');
  assert.equal(original.superseded_by.length, 2);
});
