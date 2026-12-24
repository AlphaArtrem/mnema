import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { storedVerification, verifyRecordEvidence } from '../lib/memory/evidence-verify.mjs';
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

test('no unchanged part of a changed file vouches for a record that cites the whole file', async (t) => {
  const { root, store } = await project(t);
  const filler = '\n\n\n\n\n';
  const base = `production:${filler}  workers: 8${filler}runTask uses --dry-run${filler}limit = 5`;
  await writeFile(join(root, FILE), base);
  await writeFile(join(root, 'base.txt'), base);
  await accept(root, store, [record('mem_mention'), record('mem_quote', { quote: 'workers: 8' })]);
  for (const text of [base.replace('production', 'staging'), base.replace('limit = 5', 'limit = 2'), base.replace('  workers', 'workers')]) {
    await writeFile(join(root, FILE), text);
    assert.deepEqual((await checkFreshness(root, { now: NOW, dryRun: true })).possibly_stale.sort(), ['mem_mention', 'mem_quote']);
  }
});

test('a cited line that changed never moves to a look-alike, in this check or the next', async (t) => {
  const production = 'production:\n  a: 1\n  b: 2\n  c: 3\n  workers: 8\n  d: 4\n  e: 5\n  f: 6\n';
  const changed = production.replace('workers: 8', 'workers: 4');
  const cases = [
    ['copied with its neighbours', production, changed + production.replace('production', 'staging')],
    ['copied without them', production, `${changed}staging:\n  workers: 8\n`],
    ['present twice before', `${production}staging:\n  workers: 8\n`, `${changed}staging:\n  workers: 8\n`],
    ['copied while the neighbours changed', production, `${changed.replace('c: 3', 'c: 30').replace('d: 4', 'd: 40')}${production.replace('production', 'staging')}`],
    ['kept below a new version', production, `${changed.replace('production', 'current')}${production}`],
    ['on the same line numbers', production, `${production.replace('production', 'staging')}${changed}`],
    ['verified text not committed', `x\n${production}`, `x\n${changed}staging:\n  workers: 8\n`],
  ];
  for (const [name, committed, now] of cases) {
    await t.test(name, async (t) => {
      const { root, store } = await project(t);
      await writeFile(join(root, FILE), production);
      await writeFile(join(root, 'base.txt'), committed);
      await accept(root, store, [{ ...record('mem_workers'), evidence: [{ kind: 'file', ref: `${FILE}:5`, quote: 'workers: 8', observed_at: AT }] }]);
      await writeFile(join(root, FILE), now);
      for (let check = 0; check < 2; check += 1) {
        assert.deepEqual((await checkFreshness(root, { now: NOW })).possibly_stale, ['mem_workers']);
      }
    });
  }
  const { root, store } = await project(t);
  for (const file of [FILE, 'base.txt']) await writeFile(join(root, file), production);
  await accept(root, store, [{ ...record('mem_workers'), evidence: [{ kind: 'file', ref: `${FILE}:5`, observed_at: AT }] }]);
  await writeFile(join(root, FILE), `# new first line\n${production}`);
  assert.equal((await checkFreshness(root, { now: NOW })).counts.moved, 1, 'moved with its neighbours');
});

test('a section verified before it was committed is not compared with the committed one', async (t) => {
  const { root, store } = await project(t);
  const doc = (max) => `# Doc\n## Limits\nMax ${max}\n`;
  await writeFile(join(root, 'doc.md'), doc(2));
  const git = await readFile(join(root, 'git'), 'utf8');
  await writeFile(join(root, 'git'), git.replace(`:./${FILE}`, ':./doc.md'));
  await writeFile(join(root, 'base.txt'), doc(5));
  await accept(root, store, [{ ...record('mem_limit'), section: 'Doc > Limits', evidence: [{ kind: 'file', ref: 'doc.md', observed_at: AT }] }]);
  await writeFile(join(root, 'doc.md'), doc(5));
  assert.deepEqual((await checkFreshness(root, { now: NOW, dryRun: true })).possibly_stale, ['mem_limit']);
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
