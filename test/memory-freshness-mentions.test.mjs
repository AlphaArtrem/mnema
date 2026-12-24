import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { sha256Fingerprint, storedVerification, verifyRecordEvidence } from '../lib/memory/evidence-verify.mjs';
import { checkFreshness, recheckFreshness } from '../lib/memory/freshness.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';

const HEAD = 'a'.repeat(40);
const NOW = new Date('2026-12-24T00:00:00Z');
const AT = '2026-12-24T00:00:00Z';
const FILE = 'source.js';

async function project(t) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-mentions-'));
  const path = process.env.PATH;
  const discovery = process.env.MNEMA_DISCOVERY;
  t.after(async () => {
    process.env.PATH = path;
    if (discovery === undefined) delete process.env.MNEMA_DISCOVERY;
    else process.env.MNEMA_DISCOVERY = discovery;
    await rm(root, { recursive: true, force: true });
  });
  // Stub repository reads so the tests need no Git executable or checkout.
  await writeFile(join(root, 'git'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const has = (...values) => values.every(value => args.includes(value));
if (has('rev-parse', '--is-inside-work-tree')) console.log('true');
else if (has('rev-parse', 'HEAD')) console.log('${HEAD}');
else if (has('cat-file', '-e', '${HEAD}^{commit}')) process.exit(0);
else if (has('show', '${HEAD}:./${FILE}') && fs.existsSync('base.txt')) process.stdout.write(fs.readFileSync('base.txt', 'utf8'));
else process.exit(1);
`, { mode: 0o700 });
  process.env.PATH = `${root}${delimiter}${path}`;
  process.env.MNEMA_DISCOVERY = 'off';
  const store = await initMemoryProject(root, { setup: false, now: NOW });
  return { root, store };
}

function record(id, { subject = 'runTask and --dry-run', statement = 'runTask handles --dry-run.', quote } = {}) {
  return {
    schema_version: 'project-memory.event.v1',
    id,
    type: 'decision',
    scope: 'project',
    subject,
    statement,
    status: 'accepted',
    valid_from: AT,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: FILE, ...(quote ? { quote } : {}), observed_at: AT }],
    confidence: 'medium',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: AT },
    tags: [],
    created_by: 'human',
    created_at: AT,
  };
}

async function accept(root, store, records) {
  for (const item of records) {
    item.review.verification = storedVerification(await verifyRecordEvidence(root, item, { now: NOW }));
  }
  await writeFile(store.events, records.map((item) => JSON.stringify(item) + '\n').join(''));
}

test('whole-file review excerpts reach wrapped quotes and rare identifiers beyond the opening lines', async () => {
  const lines = Array.from({ length: 150 }, (_, i) => i < 50 ? `runTask filler ${i}` : `filler ${i}`);
  lines[75] = 'A wrapped';
  lines[76] = '';
  lines[77] = 'quote goes here';
  lines[110] = 'parser_mode is enabled';
  lines[140] = 'Run with --dry-run';
  const check = async (options) => {
    const item = record('mem_excerpt', options);
    const checked = await verifyRecordEvidence('/unused', item, {
      hookState: {},
      git: { available: async () => false },
      readFile: async () => ({ text: lines.join('\n') }),
    });
    assert.equal(checked.evidence[0].status, 'verified');
    return checked.evidence[0].excerpt;
  };
  const quoted = await check({ quote: 'A wrapped quote goes here' });
  assert.match(quoted, /A wrapped\n(?:.*\n)*quote goes here/);
  assert.match(quoted, /filler 74/);
  const mentioned = await check({ subject: 'runTask', statement: 'Use parser_mode and --dry-run.' });
  assert.match(mentioned, /parser_mode is enabled/);
  assert.match(mentioned, /Run with --dry-run/);
  assert.match(mentioned, /\n\.\.\.\n/);
  assert.ok(mentioned.split('\n').length <= 60);
  assert.equal(await check({ subject: 'plain words', statement: 'Nothing relevant.' }), lines.slice(0, 40).join('\n'));
});

test('whole-file freshness checks preserve quotes and complete identifier neighborhoods', async (t) => {
  const { root, store } = await project(t);
  const base = ['runTask uses --dry-run', 'keep this context', '', '', '', '', 'unrelated'].join('\n');
  await writeFile(join(root, FILE), base);
  await writeFile(join(root, 'base.txt'), base);
  await accept(root, store, [
    record('mem_mention'),
    record('mem_quote', { quote: 'runTask uses --dry-run' }),
    record('mem_single', { subject: 'runTask runs jobs', statement: 'The job runs.' }),
  ]);
  const check = async (text) => {
    await writeFile(join(root, FILE), text);
    const checked = await checkFreshness(root, { now: NOW, dryRun: true });
    assert.equal(checked.ok, true, JSON.stringify(checked.diagnostics));
    return checked;
  };
  const unrelated = await check(base.replace('unrelated', 'new unrelated text'));
  assert.equal(unrelated.counts.fresh, 2);
  assert.deepEqual(unrelated.possibly_stale, ['mem_single']);
  const edited = await check(base.replace('keep this context', 'changed context'));
  assert.deepEqual(edited.possibly_stale.sort(), ['mem_mention', 'mem_quote', 'mem_single']);
  const changedMention = await check(base.replace('uses --dry-run', 'ignores --dry-run'));
  assert.equal(changedMention.counts.changed, 3);
  const moved = await check(base.replace('runTask uses --dry-run\n', '') + '\nrunTask uses --dry-run');
  assert.deepEqual(moved.possibly_stale.sort(), ['mem_mention', 'mem_quote', 'mem_single']);
  const vanished = await check(base.replace('runTask uses --dry-run', 'runTaskSuffix uses --dry-run'));
  assert.equal(vanished.counts.changed, 3);
  const repeated = await check(base + '\nrunTask has another behavior');
  assert.deepEqual(repeated.possibly_stale.sort(), ['mem_mention', 'mem_single']);
  await rm(join(root, 'base.txt'));
  assert.equal((await check(base + '\nunrelated addition')).counts.fresh, 0);
});

test('mention checks reject reordered or duplicated neighborhoods and an inaccurate anchor base', async (t) => {
  const { root, store } = await project(t);
  const first = '\n\n\nrunTask starts\n\n\n';
  const second = '\n\n\n--dry-run prints\n\n\n';
  const base = [first, second, 'tail'].join('\n');
  await writeFile(join(root, FILE), base);
  await writeFile(join(root, 'base.txt'), base);
  await accept(root, store, [record('mem_blocks')]);
  for (const current of [[second, first, 'tail'].join('\n'), base + '\n' + first + '\nend']) {
    await writeFile(join(root, FILE), current);
    assert.equal((await checkFreshness(root, { now: NOW, dryRun: true })).counts.changed, 1);
  }
  const mismatched = base.replace('starts', 'stops');
  await writeFile(join(root, 'base.txt'), mismatched);
  await writeFile(join(root, FILE), mismatched);
  assert.equal((await checkFreshness(root, { now: NOW, dryRun: true })).counts.changed, 1);
});

test('a backticked identifier and its component count as one mention', async (t) => {
  const { root, store } = await project(t);
  const base = 'runTask()\nnode --test\n\n\n\n\nunrelated';
  await writeFile(join(root, FILE), base);
  await writeFile(join(root, 'base.txt'), base);
  await accept(root, store, [
    record('mem_call', { subject: 'Runs a job', statement: 'Call `runTask()`.' }),
    record('mem_command', { subject: 'Runs tests', statement: 'Use `node --test`.' }),
    record('mem_repeat', { subject: 'runTask runs a job', statement: 'Call `runTask()`.' }),
  ]);
  await writeFile(join(root, FILE), base.replace('unrelated', 'edited'));
  const checked = await checkFreshness(root, { now: NOW, dryRun: true });
  assert.deepEqual(checked.possibly_stale.sort(), ['mem_call', 'mem_command', 'mem_repeat']);
});

test('two names inside one backticked command are two mentions', async (t) => {
  const { root, store } = await project(t);
  const base = 'runTask --dry-run\n\n\n\n\nunrelated';
  await writeFile(join(root, FILE), base);
  await writeFile(join(root, 'base.txt'), base);
  await accept(root, store, [record('mem_phrase', { subject: 'Previews a job', statement: 'Use `runTask --dry-run`.' })]);
  await writeFile(join(root, FILE), base.replace('unrelated', 'edited'));
  assert.deepEqual((await checkFreshness(root, { now: NOW, dryRun: true })).possibly_stale, []);
});

test('a quote keeps a record fresh only while its own lines are unchanged', async (t) => {
  const { root, store } = await project(t);
  const filler = '\n\n\n\n\n';
  const base = `runTask checks --offline${filler}enabled=true${filler}unrelated`;
  await writeFile(join(root, FILE), base);
  await writeFile(join(root, 'base.txt'), base);
  await accept(root, store, [record('mem_quote', { quote: 'enabled=true' })]);
  const stale = async (text) => {
    await writeFile(join(root, FILE), text);
    return (await checkFreshness(root, { now: NOW, dryRun: true })).possibly_stale;
  };
  assert.deepEqual(await stale(base.replace('unrelated', 'edited')), []);
  assert.deepEqual(await stale(base.replace('enabled=true', 'enabled=false')), ['mem_quote'], 'the names it mentions do not vouch for a lost quote');
  assert.deepEqual(await stale(base.replace('enabled=true', 'enabled=false\n# Previously enabled=true')), ['mem_quote'], 'a mention of the old value is not the value');
  await writeFile(join(root, 'base.txt'), 'something else');
  assert.deepEqual(await stale(base.replace('unrelated', 'edited')), ['mem_quote'], 'without the verified text there is nothing to compare');
});

test('recheck prioritizes new work and unchanged escalations consume no slot', async (t) => {
  const { root, store } = await project(t);
  const before = 'original';
  await writeFile(join(root, FILE), before);
  const old = record('mem_a_old');
  const newer = record('mem_z_new');
  newer.evidence[0].ref = 'newer.js';
  await writeFile(join(root, 'newer.js'), 'edited');
  await accept(root, store, [old]);
  await writeFile(join(root, FILE), 'edited');
  const checked = await checkFreshness(root, { now: NOW });
  assert.equal(checked.counts.changed, 1);
  const recheck = (options) => recheckFreshness(root, { now: NOW, noAi: true, ...options });
  assert.equal((await recheck()).counts.escalated, 1);

  // Both records have anchors from before the edit, but only one escalated.
  newer.review.verification = { ...old.review.verification };
  const events = await readFile(store.events, 'utf8');
  await writeFile(store.events, events + JSON.stringify(newer) + '\n');
  await checkFreshness(root, { now: NOW });
  const result = await recheck({ limit: 1, dryRun: true });
  assert.deepEqual(result.items.map(({ id }) => id), [newer.id]);
  assert.equal(result.counts.deferred, 1);
  assert.equal((await recheck({ limit: 1 })).counts.escalated, 1);
  await writeFile(join(root, 'newer.js'), 'edited again');
  const retried = await recheck({ limit: 1, dryRun: true });
  assert.equal(retried.counts.unchanged, 1);
  assert.deepEqual(retried.items.map(({ id }) => id), [newer.id]);
});
