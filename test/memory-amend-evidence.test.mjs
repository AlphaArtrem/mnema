// What a correction, a manual accept and a merge keep of the evidence they rest
// on: a fingerprint, the moved lines, the stale flag, and the latest-wins slot.
import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { checkFreshness } from '../lib/memory/freshness.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { recordLine } from '../lib/memory/projections.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const T0 = '2026-09-01T10:00:00Z';
const LIMITS = ['# Limits', 'intro', 'The widget limit is forty.', 'outro'];

const text = (lines) => `${lines.join('\n')}\n`;

function fact(id, overrides = {}) {
  return {
    schema_version: 'project-memory.event.v1',
    id, type: 'result', scope: 'project', subject: `${id} subject`, statement: `${id}: the widget limit is forty.`,
    status: 'accepted', valid_from: T0, valid_until: null, supersedes: [], superseded_by: [],
    evidence: [{ kind: 'file', ref: 'docs/limits.md:3', observed_at: T0 }],
    confidence: 'high', review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 },
    tags: ['limits'], created_by: 'agent', created_at: T0, ...overrides,
  };
}

const candidate = (id, overrides = {}) => fact(id, { status: 'candidate', review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null }, ...overrides });

async function project({ records = [], inbox = [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-amend-evidence-'));
  await initMemoryProject(root);
  const git = (...args) => execFile('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: root });
  await git('init', '-q');
  await mkdir(join(root, 'docs'));
  await writeFile(join(root, 'docs', 'limits.md'), text(LIMITS));
  await git('add', 'docs');
  await git('commit', '-qm', 'docs');
  const jsonl = (items) => items.map((item) => `${JSON.stringify(item)}\n`).join('');
  await writeFile(join(root, '.mnema', 'events.jsonl'), jsonl(records));
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), jsonl(inbox));
  return {
    root,
    doc: (lines) => writeFile(join(root, 'docs', 'limits.md'), text(lines)),
    commit: () => git('commit', '-qam', 'edit'),
    check: async () => {
      const result = await checkFreshness(root);
      assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
      return result;
    },
    ledger: async () => (await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line)),
    // { code, stdout, stderr } of one CLI call.
    run: (...args) => execFile(process.execPath, [fromRepoRoot('bin', 'mnema.mjs'), ...args, '--root', root], {
      env: { ...process.env, MNEMA_DISCOVERY: 'off', MNEMA_SCHEDULE: 'off' },
    }).then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }), (error) => ({ code: error.code, stdout: error.stdout, stderr: error.stderr })),
  };
}

const CHANGED = LIMITS.with(2, 'The widget limit is ninety.');

for (const [name, setup, act] of [
  ['amend', { records: [fact('mem_one')] }, ['amend', 'mem_one', '--statement', 'The limit is forty widgets.', '--reviewer', 'human']],
  ['accept', { inbox: [candidate('mem_one')] }, ['review', 'accept', 'mem_one', '--reviewer', 'human']],
  ['merge', { inbox: [candidate('mem_one'), candidate('mem_two')] }, ['review', 'merge', 'mem_one', '--from', 'mem_two', '--reviewer', 'human']],
]) {
  test(`${name} stores a fingerprint, so a later change to the cited line is flagged`, async () => {
    const memory = await project(setup);
    const done = await memory.run(...act);
    assert.equal(done.code, 0, done.stderr);
    await memory.doc(CHANGED);
    const { possibly_stale: stale } = await memory.check();
    const current = (await memory.ledger()).find((record) => record.status === 'accepted');
    assert.deepEqual(stale, [current.id]);
  });
}

test('an accept stores no fingerprint when a cited entry does not verify', async () => {
  const memory = await project({ inbox: [candidate('mem_one', { evidence: [...fact('x').evidence, { kind: 'file', ref: 'docs/gone.md:1', observed_at: T0 }] })] });
  assert.equal((await memory.run('review', 'accept', 'mem_one', '--reviewer', 'human')).code, 0);
  assert.equal((await memory.ledger())[0].review.verification, undefined);
});

test('amend starts from the moved line, and readers see it too', async () => {
  const memory = await project({ records: [fact('mem_one')] });
  await memory.check();
  await memory.doc(['new first line', ...LIMITS]);
  await memory.commit();
  await memory.check();

  assert.match((await memory.run('show', 'mem_one')).stdout, /docs\/limits\.md:4/);
  assert.equal(JSON.parse((await memory.run('show', 'mem_one', '--json')).stdout).evidence[0].ref, 'docs/limits.md:4');
  assert.match((await memory.run('search', 'widget limit', '--full')).stdout, /docs\/limits\.md:4/);

  assert.equal((await memory.run('amend', 'mem_one', '--statement', 'The limit is forty widgets.', '--reviewer', 'agent')).code, 0);
  const [, successor] = await memory.ledger();
  assert.equal(successor.evidence[0].ref, 'docs/limits.md:4');
  assert.deepEqual((await memory.check()).possibly_stale, []);
});

test('amending a tag keeps the stale flag and the old anchor; a new statement is checked afresh', async () => {
  const memory = await project({ records: [fact('mem_one')] });
  await memory.check();
  await memory.doc(CHANGED);
  assert.deepEqual((await memory.check()).possibly_stale, ['mem_one']);

  const tagged = JSON.parse((await memory.run('amend', 'mem_one', '--tags', 'limits,widgets', '--reviewer', 'agent', '--json')).stdout);
  assert.match((await memory.run('show', tagged.new)).stdout, /POSSIBLY STALE/);
  assert.deepEqual((await memory.check()).possibly_stale, [tagged.new], 'a check does not adopt the changed line');
  assert.equal((await memory.run('validate')).code, 0);

  const restated = JSON.parse((await memory.run('amend', tagged.new, '--statement', 'The limit is ninety widgets.', '--reviewer', 'agent', '--json')).stdout);
  assert.deepEqual((await memory.check()).possibly_stale, []);
  assert.doesNotMatch((await memory.run('show', restated.new)).stdout, /STALE/);
});

test('amending a tag before a check does not adopt a line that already changed', async () => {
  const memory = await project({ records: [fact('mem_one')] });
  await memory.check();
  await memory.doc(CHANGED);
  const { new: id } = JSON.parse((await memory.run('amend', 'mem_one', '--tags', 'widgets', '--reviewer', 'agent', '--json')).stdout);
  assert.deepEqual((await memory.check()).possibly_stale, [id]);
});

test('amend --evidence refuses what it cannot verify and writes nothing', async () => {
  const memory = await project({ records: [fact('mem_one')] });
  const missing = await memory.run('amend', 'mem_one', '--evidence', 'file:docs/none.md:1', '--reviewer', 'human');
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /evidence\.unverified[^\n]*docs\/none\.md:1/);
  assert.doesNotMatch(missing.stderr, /--candidate/, 'amend has no such option');
  const misquoted = await memory.run('amend', 'mem_one', '--evidence', 'file:docs/limits.md:3', '--quote', 'limit is sixty', '--reviewer', 'human');
  assert.equal(misquoted.code, 1);
  assert.equal((await memory.ledger()).length, 1);
});

test('an amended attempt, stage or handoff is replaced by the next one', async () => {
  const memory = await project();
  const written = async () => (await memory.ledger()).at(-1).id;
  const current = async (type) => (await memory.ledger()).filter((record) => record.type === type && record.status === 'accepted');
  const ok = async (...args) => {
    const result = await memory.run(...args);
    assert.equal(result.code, 0, `${args.join(' ')}: ${result.stderr}`);
    return result;
  };

  await ok('attempt', 'try the cache', '--thread', 'speed', '--verdict', 'running');
  await ok('amend', await written(), '--confidence', 'low', '--reviewer', 'agent');
  await ok('attempt', 'try the cache', '--thread', 'speed', '--verdict', 'confirmed', '--result', 'twice as fast');
  const listed = await ok('attempt', '--thread', 'speed');
  assert.match(listed.stdout, /twice as fast/);
  assert.match(listed.stdout, /\(1 attempt\)/, 'the amended attempt is closed');

  await ok('attempt', 'try a pool', '--thread', 'speed', '--verdict', 'running');
  await ok('amend', await written(), '--confidence', 'low', '--reviewer', 'human');
  const pool = await written();
  await ok('attempt', 'try a bigger pool', '--thread', 'speed', '--verdict', 'confirmed', '--result', 'no gain', '--closes', pool);

  for (const [name, type] of [['stage', 'state'], ['handoff', 'handoff']]) {
    await ok(name, `first ${name}`);
    await ok('amend', await written(), '--statement', `corrected ${name}`, '--reviewer', 'human');
    const amended = (await current(type)).at(-1).id;
    await ok(name, `second ${name}`);
    const search = await ok('show', amended);
    assert.match(search.stdout, /^mem_\w+ \w+ superseded/, `the amended ${name} is replaced`);
  }
  await ok('validate');
});

test('accepting a candidate whose target was replaced names the other current record', async () => {
  const memory = await project({
    records: [fact('mem_old', { status: 'superseded', valid_until: T0, superseded_by: ['mem_new'] }), fact('mem_new', { supersedes: ['mem_old'], statement: 'The limit is fifty.' })],
    inbox: [candidate('mem_late', { supersedes: ['mem_old'], statement: 'The limit is sixty.' })],
  });
  const done = await memory.run('review', 'accept', 'mem_late', '--reviewer', 'human');
  assert.equal(done.code, 0, done.stderr);
  assert.match(done.stdout, /warning: review\.target_replaced mem_old: [^\n]*mem_new is current beside mem_late/);
  assert.doesNotMatch(done.stdout, /run mnema validate/);
});

test('a person who restates an attempt clears its unreviewed label; an agent or a tag edit does not', async () => {
  const attempt = fact('mem_one', { type: 'experiment', subject: 'attempt speed: cache', tags: ['attempt', 'agent-recorded'], created_by: 'agent' });
  for (const [reviewer, change, kept] of [['human', ['--statement', 'CONFIRMED: twice as fast.'], false], ['agent', ['--statement', 'CONFIRMED: twice as fast.'], true], ['human', ['--confidence', 'low'], true]]) {
    const memory = await project({ records: [attempt] });
    const { record } = JSON.parse((await memory.run('amend', 'mem_one', ...change, '--reviewer', reviewer, '--json')).stdout);
    assert.equal(record.tags.includes('agent-recorded'), kept, `${reviewer} ${change[0]}`);
  }
});

test('amend --as-of dates a fact, or says it is not about one day', async () => {
  const memory = await project({ records: [fact('mem_one', { subject: 'Limits measured 2026-08-01' })] });
  assert.match(recordLine((await memory.ledger())[0]), /AS OF 2026-08-01/);
  const undated = JSON.parse((await memory.run('amend', 'mem_one', '--as-of', 'none', '--reviewer', 'human', '--json')).stdout);
  assert.doesNotMatch(recordLine(undated.record), /AS OF/);
  const redated = await memory.run('amend', undated.new, '--as-of', '2026-08-20', '--reviewer', 'human', '--json');
  assert.equal(redated.code, 0, redated.stderr);
  const dated = JSON.parse(redated.stdout);
  assert.match(recordLine(dated.record), /AS OF 2026-08-20/);
  const refused = await memory.run('amend', dated.new, '--as-of', '2026-08-20T10:00:00Z', '--reviewer', 'human');
  assert.match(refused.stderr, /schema\.as_of/);
});

test('show prints the warnings search prints', async () => {
  const memory = await project();
  await memory.run('attempt', 'try the cache', '--thread', 'speed', '--verdict', 'confirmed', '--result', 'twice as fast');
  const [{ id }] = await memory.ledger();
  assert.match((await memory.run('show', id)).stdout, /^mem_\w+ experiment accepted\nagent-recorded \(unreviewed\)\n/);
});

test('record handoff checks its evidence, and keeps it with the tags and confidence', async () => {
  const memory = await project();
  const base = ['record', 'handoff', '--subject', 'session handoff', '--statement', 'Next command: npm test', '--tags', 'limits', '--confidence', 'medium'];
  const refused = await memory.run(...base, '--evidence', 'file:docs/none.md');
  assert.notEqual(refused.code, 0);
  assert.match(refused.stdout + refused.stderr, /evidence\.unverified|could not be verified/);
  assert.deepEqual(await memory.ledger(), []);
  const done = await memory.run(...base, '--evidence', 'file:docs/limits.md:3');
  assert.equal(done.code, 0, done.stderr);
  const [saved] = await memory.ledger();
  assert.ok(saved.evidence.some(({ ref }) => ref === 'docs/limits.md:3'));
  assert.ok(saved.review.verification, 'fingerprint');
  await memory.doc(CHANGED);
  assert.deepEqual((await memory.check()).possibly_stale, [saved.id], 'and a later change to the line is flagged');
  assert.deepEqual([saved.tags, saved.confidence], [['handoff', 'limits'], 'medium']);
});

test('a stage write leaves a fact about one module alone, even when it is tagged stage', async () => {
  const fact1 = fact('mem_scoped', { type: 'state', scope: 'module', subject: 'billing rollout', tags: ['stage'] });
  const memory = await project({ records: [fact1] });
  assert.equal((await memory.run('stage', 'Building the parser.')).code, 0);
  const ledger = await memory.ledger();
  assert.equal(ledger.find(({ id }) => id === 'mem_scoped').status, 'accepted');
  assert.deepEqual(ledger.at(-1).supersedes, []);
});

test('recording the same handoff twice writes one record', async () => {
  const memory = await project();
  const args = ['record', 'handoff', '--subject', 'parser work', '--statement', 'Next command: npm test', '--evidence', 'file:docs/limits.md:3'];
  await memory.run(...args);
  await memory.run(...args);
  assert.equal((await memory.ledger()).length, 1);
  await memory.run(...args, '--tags', 'parser');
  assert.equal((await memory.ledger()).filter(({ status }) => status === 'accepted').at(-1).tags.includes('parser'), true, 'new details are kept');
});
