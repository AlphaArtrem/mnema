import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BOOT_CARD_CHARS, SUBAGENT_CARD_CHARS, WRITE_SYNTAX, buildBootCard, buildSubagentCard } from '../lib/memory/boot-card.mjs';
import { loadBootCardInputs, loadSubagentInputs } from '../lib/memory/boot-card-data.mjs';
import { checkFreshness } from '../lib/memory/freshness.mjs';
import { buildBootContext, compactRecordLine, recordLine } from '../lib/memory/projections.mjs';
import { initMemoryProject, memoryPaths } from '../lib/memory/store.mjs';

const date = '2026-09-01T12:00:00Z';

function record(id, type, subject, statement) {
  return {
    schema_version: 'project-memory.event.v1', id: `mem_${id}`, type, scope: 'project',
    subject, statement, status: 'accepted', valid_from: date, valid_until: null,
    supersedes: [], superseded_by: [],
    evidence: [{ kind: 'url', ref: 'https://example.com/notes', observed_at: date }],
    confidence: 'high', review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: date },
    tags: [], created_by: 'human', created_at: date,
  };
}

test('the card never shows part of a command and finds it in an incomplete handoff', () => {
  const card = (text) => buildBootCard({ handoff: { text, created_at: date } }).split('\n');
  const full = 'Stage: old\nOpen tasks: retry\nFiles touched: a.mjs\nFailing tests: parser\n';
  assert.ok(card(`${full}Next command: npm test &&\n  # then lint\n  npm run lint`).includes('Next command: see full handoff.'));
  assert.ok(card(`${full}Next command: cat > deploy.yaml <<EOF\nstage: prod\nEOF`).includes('Next command: see full handoff.'));
  assert.ok(card(`Next command: cd app\n# Stage: deploy\nnpm run deploy\n${full}`).includes('Next command: see full handoff.'));
  assert.ok(card(`${full}Next command: cd app\n# Stage: deploy the build\nnpm run deploy`).includes('Next command: see full handoff.'));
  assert.ok(card(`${full}Next command: cd app\n# run the migration\nnpm run migrate`).includes('Next command: see full handoff.'));
  assert.ok(card('- one\n- two\n- three\n- Next command: npm test').includes('Next command: npm test'));
});

test('a long branch name cannot push the card over its size limit', () => {
  const origin_branch = Array(4).fill('b'.repeat(244)).join('/');
  const item = { created_at: date, branchOnly: true, origin_branch };
  const card = buildBootCard({ stage: { ...item, text: 'Now' }, handoff: { ...item, text: 'Next command: npm test' } });
  assert.ok(card.length <= BOOT_CARD_CHARS, String(card.length));
});

test('both card loaders keep freshness and corrections, with current traps first within severity', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-card-labels-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await initMemoryProject(root);
  const paths = memoryPaths(root);
  const stale = record('stale_trap', 'trap', 'Archive danger', 'Never delete the only archive.');
  stale.evidence = [{ kind: 'file', ref: 'missing.txt:1', quote: 'Keep the archive.', observed_at: date }];
  const corrected = record('corrected', 'decision', 'Cache choice', 'Use the shared cache.');
  const candidate = {
    ...record('correction', 'decision', 'Cache choice', 'Use a local cache.'),
    status: 'candidate', review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
  };
  const severe = record('severe', 'trap', 'Database danger', 'Never wipe the production database.');
  const mild = record('mild', 'trap', 'Slow terminal', 'Opening many tabs slows the terminal.');
  await writeFile(paths.events, [stale, severe, mild, corrected].map((item) => JSON.stringify(item)).join('\n') + '\n');
  await writeFile(paths.inbox, JSON.stringify(candidate) + '\n');
  await checkFreshness(root, { now: new Date(date) });
  const boot = await loadBootCardInputs(root, { includeCoverage: false });
  const sub = await loadSubagentInputs(root);
  for (const [inputs, render, budget] of [[boot, buildBootCard, BOOT_CARD_CHARS], [sub, buildSubagentCard, SUBAGENT_CARD_CHARS]]) {
    assert.equal(inputs.ok, true, JSON.stringify(inputs.diagnostics));
    assert.deepEqual(inputs.traps.map((item) => item.title.split(':')[0]), ['Database danger', 'Archive danger', 'Slow terminal']);
    assert.equal(inputs.traps[1].freshness.state, 'needs_recheck');
    const card = render(inputs);
    assert.match(card, /Archive danger: Never delete the only archive\. \[maybe stale\]/);
    assert.ok(card.length <= budget);
    assert.equal(card, render(inputs));
  }
  assert.ok(boot.decisions[0].pending_correction);
  assert.match(buildBootCard(boot), /Cache choice \[disputed\]/);
});

test('a dispute wins over freshness in both card renderers', () => {
  const flags = { disputed: { with: ['mem_other'] }, freshness: { state: 'needs_recheck' } };
  const inputs = { traps: [{ title: 'Trap', ...flags }], decisions: [{ title: 'Decision', ...flags }] };
  const boot = buildBootCard(inputs);
  const sub = buildSubagentCard(inputs);
  assert.match(boot, /Decision \[disputed\]/);
  for (const card of [boot, sub]) {
    assert.match(card, /Trap \[disputed\]/);
    assert.doesNotMatch(card, /maybe stale/);
  }
});

test('both card loaders keep an unflagged trap over a newer disputed near-duplicate', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-card-dedupe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await initMemoryProject(root);
  const subject = 'collector alpha allocation configuration';
  const clean = record('clean', 'trap', subject, 'Collector alpha runs with a batch size, a host cap, and follow-on reads only.');
  const newer = {
    ...record('batch_a', 'trap', subject, 'Collector alpha runs with a 0.30 batch size, a 0.90 host cap, and follow-on reads only.'),
    created_at: '2026-09-02T12:00:00Z', valid_from: '2026-09-02T12:00:00Z',
  };
  const contradicts = record('batch_b', 'result', 'collector alpha configuration', 'Collector alpha is live with follow-on reads only and a 0.02 batch size.');
  const records = [clean, newer, contradicts];
  await writeFile(memoryPaths(root).events, records.map((item) => JSON.stringify(item)).join('\n') + '\n');
  for (const inputs of [await loadBootCardInputs(root, { includeCoverage: false }), await loadSubagentInputs(root)]) {
    assert.equal(inputs.ok, true, JSON.stringify(inputs.diagnostics));
    assert.equal(inputs.records.filter((item) => item.disputed).length, 2);
    assert.deepEqual(inputs.traps.map((item) => item.title), [`${subject}: ${clean.statement}`]);
  }
});

test('full and compact lines distinguish completed rechecks from pending ones', () => {
  const item = record('reviewed', 'trap', 'Cache caution', 'Keep the cache.');
  for (const render of [recordLine, compactRecordLine]) {
    const line = (event, reason) => render({ ...item, freshness: { state: 'needs_recheck', since: date, event, reason } });
    assert.match(line('escalate', 'AI reviewer (model) says contradicts with confidence 0.7'), /LIKELY WRONG \(reviewer: contradicts\)/);
    assert.match(line('escalate', 'AI reviewer (model) says contradicts with confidence 0.1, below 0.8'), /POSSIBLY STALE/);
    assert.match(line('escalate', 'AI reviewer (model) says insufficient with confidence 0.4'), /POSSIBLY STALE \(recheck inconclusive\)/);
    assert.match(line('needs_recheck', 'cited content changed'), /POSSIBLY STALE/);
  }
});

for (const mode of ['briefing', 'task']) {
  test(`${mode} boot skips oversized records and counts omissions`, () => {
    const records = [
      record('large', 'trap', 'Large trap', `Never ${'oversized '.repeat(100)}`),
      record('small', 'trap', 'Small trap', 'Opening many tabs slows the terminal.'),
    ];
    const options = mode === 'task' ? { task: 'trap', matches: records } : {};
    const result = buildBootContext(records, { ...options, budget: 420 });
    assert.deepEqual(result.records.map(({ id }) => id), ['mem_small']);
    assert.match(result.text.trimEnd().split('\n').at(-1), /1 .*omitted.* show <id>/);
    assert.ok(result.text.length <= 420, result.text);
  });
}

test('an incomplete handoff still shows its failing tests right after the command', () => {
  const lines = (text) => buildBootCard({ stage: { text: 'P4' }, handoff: { text } }).split('\n');
  const text = (failing) => `Next: ship it\nOwner: me\nFiles touched: a.mjs\nFailing tests: ${failing}\nNext command: npm test`;
  const card = lines(text('auth.test.mjs fails'));
  assert.equal(card[card.indexOf('Next command: npm test') + 1], 'Failing tests: auth.test.mjs fails');
  assert.equal(card.filter((line) => line.includes('auth.test.mjs')).length, 1);
  assert.ok(lines(text('none')).includes('Next: ship it'));
  for (const failing of ['a.test.mjs', `${'long name '.repeat(20)}a.test.mjs`]) for (const next of ['Next: ship the fix', '**Next:** ship the fix', 'Owner: me']) {
    assert.ok(lines(`Failing tests: ${failing}\n${next}\nNext command: npm test`).includes(next), next);
  }
  assert.ok(lines('Failing tests:\n- a.test.mjs\n- b.test.mjs\nNext command: npm test').includes('Failing tests: - a.test.mjs; - b.test.mjs'));
});

test('five-field handoff previews lead with the exact command and failing tests', () => {
  const handoff = { text: 'Stage: old stage\nOpen tasks: retry\nFiles touched: a.mjs\nFailing tests: parser\nNext command: node  --test test/parser.test.mjs' };
  const card = buildBootCard({ stage: { text: 'current stage' }, handoff });
  assert.match(card, /next:\nNext command: node  --test test\/parser.test.mjs\nFailing tests: parser\nOpen tasks: retry/);
  assert.doesNotMatch(card, /old stage/);
  assert.match(buildBootCard({ handoff }), /^Stage: old stage$/m);
});

test('Markdown handoff fields keep their command and failing test values', () => {
  const handoff = { text: '## Stage\nold\n## Open tasks\nretry\n## Files touched\na.mjs\n## Failing tests\nparser\n## Next command\nnode --test test/parser.test.mjs' };
  const card = buildBootCard({ stage: { text: 'current' }, handoff });
  assert.match(card, /next:\nNext command: node --test test\/parser.test.mjs\nFailing tests: parser/);
  assert.doesNotMatch(card, /Stage: old/);
});

for (const marker of ['**', '__']) {
  test(`handoff fields with the colon inside ${marker} keep clean values`, () => {
    const text = ['Stage: old', 'Open tasks: retry', 'Files touched: parser.mjs', 'Failing tests: parser', 'Next command: npm test']
      .map((line) => line.replace(/^([^:]+:)/, `${marker}$1${marker}`)).join('\n');
    const card = buildBootCard({ stage: { text: 'current' }, handoff: { text } });
    assert.match(card, /next:\nNext command: npm test\nFailing tests: parser\nOpen tasks: retry/);
  });
}

for (const [form, lines, expected] of [
  ['fenced', ['```bash', 'npm  test', '```'], 'npm  test'],
  ['continued', ['node --test \\', '  test/parser.test.mjs'], 'see full handoff.'],
  ['fenced multiline', ['```bash', '# setup', 'npm test', '```'], 'see full handoff.'],
]) {
  test(`${form} handoff commands show a complete command or a pointer`, () => {
    const text = ['Stage: old', 'Open tasks: retry', 'Files touched: parser.mjs', '## Next command', ...lines, 'Failing tests: parser'].join('\n');
    const card = buildBootCard({ stage: { text: 'current' }, handoff: { text } });
    assert.ok(card.split('\n').includes(`Next command: ${expected}`), card);
  });
}

test('handoff preview includes multiple failing tests', () => {
  const text = 'Stage: old\nOpen tasks: retry\nFiles touched: parser.mjs\nFailing tests:\n- parser\n- loader\nNext command: npm test';
  const card = buildBootCard({ stage: { text: 'current' }, handoff: { text } });
  assert.match(card, /^Failing tests: .*parser.*loader$/m);
});

test('a fenced next command can start on the field label line', () => {
  const text = ['Stage: old', 'Open tasks: retry', 'Files touched: parser.mjs', 'Failing tests: parser',
    'Next command: ```bash', 'npm  test', '```'].join('\n');
  const card = buildBootCard({ stage: { text: 'current' }, handoff: { text } });
  assert.match(card, /^Next command: npm  test$/m);
});

test('a long failing-test list counts the tests outside the preview', () => {
  const failures = Array.from({ length: 5 }, (_, i) => `- test/${'integration-'.repeat(12)}${i}.test.mjs`);
  const text = ['Stage: old', 'Open tasks: retry', 'Files touched: parser.mjs', 'Failing tests:',
    ...failures, 'Next command: npm test'].join('\n');
  const card = buildBootCard({ stage: { text: 'current' }, handoff: { text } });
  assert.match(card, /^Failing tests: .* \(\+4 more\)$/m);
  assert.ok(card.length <= BOOT_CARD_CHARS);
});

test('a long next command stays exact when it fits the card', () => {
  const command = `node test/run-all.mjs --filter "${'feature '.repeat(30)}parser"`;
  const handoff = { text: `Stage: current\nOpen tasks: retry\nFiles touched: parser.mjs\nFailing tests: parser\nNext command: ${command}` };
  const card = buildBootCard({ handoff });
  assert.ok(card.split('\n').includes(`Next command: ${command}`));
  assert.ok(card.length <= BOOT_CARD_CHARS);
});

test('compact subjects end at a word boundary within 120 characters', () => {
  const subject = 'retryable '.repeat(20).trim();
  const item = record('long_subject', 'trap', subject, 'Keep the cache.');
  const displayed = compactRecordLine(item).split(': ')[1].split(' — ')[0];
  assert.equal(displayed, `${'retryable '.repeat(12).trim()}…`);
  assert.ok(displayed.length <= 120);
});

test('write syntax teaches line-scoped evidence within its budget', () => {
  assert.match(WRITE_SYNTAX, /--evidence file:path:line`/);
  assert.ok(WRITE_SYNTAX.length < 230);
});

test('read-only boot keeps memory reads and omits memory-writing guidance', () => {
  const handoff = { text: '1. inspect the queue', created_at: date };
  const card = buildBootCard({ handoff, readOnlyWorker: true });
  assert.match(card, /^Stage: none recorded$/m);
  assert.match(card, /full: `mnema handoff`/);
  assert.match(card, /mnema search/);
  assert.doesNotMatch(card, /set one|^Write:|stage "|handoff --stdin|attempt "</m);
  assert.match(buildBootCard({ handoff }), /^Write:/m);
});
