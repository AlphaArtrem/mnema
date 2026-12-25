// Phase 35.4: trusted live-state sections.
//
// A doc can keep a section that is re-verified against the live system and says
// so in its heading ("Service limits - verified 2026-01-10T08:00Z against cfg
// a1b2c3d"). `doc_import.trusted_sections` names such sections. While one is
// current (its stamp is not older than any applied change row of the doc), the
// short "Key: value" lines under it are imported as live values and accepted
// by auto-review without an AI call; when the stamp moves, everything the old
// stamp vouched for is retired as a group. See
// website/docs/project-memory/design/adoption-and-ranking.md.
//
// Hermetic: discovery off, temp projects only, no network, no real model (the
// command provider is a local stub that counts its calls).
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { withAiOff } from './helpers/policy.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { runDocImport } from '../lib/memory/doc-import.mjs';
import { runAutoReview, mayAcceptWithoutAi } from '../lib/memory/auto-review.mjs';
import { runReviewAction, searchMemory } from '../lib/memory/operations.mjs';
import { defaultPolicy, validatePolicy } from '../lib/memory/policy.mjs';
import { normalizeDocImportConfig, validateDocImportConfig } from '../lib/memory/doc-import-config.mjs';
import { analyzeTrustedSections, headingIdentity, normalizeStampAt } from '../lib/memory/trusted-sections.mjs';
import { parseMarkdownDoc } from '../lib/memory/importers/doc-parse.mjs';
import { mergeNearDuplicates } from '../lib/memory/importers/docs.mjs';
import { projectReviewQueue, retireRecordGroup } from '../lib/memory/review.mjs';
import { restampTombstone } from '../lib/memory/trusted-restamp.mjs';
import { validateMemoryRecord, validateMemoryRecords } from '../lib/memory/validate.mjs';
import { isCurrentStateFact } from '../lib/memory/projections.mjs';
import { isLiveValueFact } from '../lib/memory/reconcile-ai.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const NOW = new Date('2026-10-08T10:00:00Z');
const STATE = 'docs/state.md';
const DEFAULT_ENTRY = [{ doc: STATE }];

function cleanEnv() {
  const env = { ...process.env };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.MNEMA_BIN;
  delete env.ANTHROPIC_API_KEY;
  delete env.MNEMA_AI_PROVIDER;
  return env;
}

// A state doc: a stamped section of live values and a change log. `rows` are
// the change-log table rows.
function stateDoc({ at = '2026-01-10T08:00Z', id = 'a1b2c3d', values, rows } = {}) {
  return [
    '# Current State',
    '',
    `## Service limits — verified ${at} against cfg ${id}`,
    '',
    ...(values ?? ['Worker pool size: 12', 'Request limit per minute: 600', 'Cache TTL: 300 seconds']).map((value) => `- ${value}`),
    '',
    '## Change log',
    '',
    '| Date | State | Change |',
    '| --- | --- | --- |',
    ...(rows ?? ['| 2026-01-05 | APPLIED | worker pool size 8 → 12 |', '| 2026-01-08 | PENDING | request limit 600 → 900 |']),
    '',
  ].join('\n');
}

// A stub reviewer provider that answers "supports" and logs every request.
const AI_STUB = `
import { appendFileSync, readFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
appendFileSync(new URL('./ai-requests.jsonl', import.meta.url), JSON.stringify(input) + '\\n');
process.stdout.write(JSON.stringify({ verdict: 'supports', confidence: 0.95, reason: 'The excerpt states it directly.' }));
`;
const COMMAND_AI = { provider: 'command', command: ['node', 'ai-stub.mjs'] };

async function fixtureProject({ files, trusted = DEFAULT_ENTRY, autoReview } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-p35-trusted-'));
  await initMemoryProject(root, { now: NOW });
  const policy = {
    ...defaultPolicy(),
    ...(trusted ? { doc_import: { trusted_sections: trusted } } : {}),
    ...(autoReview ? { auto_review: autoReview } : {}),
  };
  await writeFile(join(root, '.mnema', 'policy.yaml'), `${JSON.stringify(withAiOff(policy), null, 2)}\n`, 'utf8');
  await writeFile(join(root, 'ai-stub.mjs'), AI_STUB, 'utf8');
  for (const [path, text] of Object.entries(files ?? { [STATE]: stateDoc() })) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text, 'utf8');
  }
  return root;
}

async function importDocs(root, options = {}) {
  const result = await runDocImport(root, { ai: 'off', now: NOW, env: cleanEnv(), paths: ['docs'], ...options });
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.diagnostics));
  return result;
}

async function review(root, options = {}) {
  const result = await runAutoReview(root, { now: NOW, env: cleanEnv(), ...options });
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.diagnostics));
  return result;
}

async function jsonl(root, name) {
  const text = await readFile(join(root, '.mnema', name), 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function requestCount(root) {
  const text = await readFile(join(root, 'ai-requests.jsonl'), 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).length;
}

const statements = (records) => records.map((record) => record.statement).sort();

function analyze(text, entries = DEFAULT_ENTRY) {
  return analyzeTrustedSections(parseMarkdownDoc(text), entries);
}

// ---------------------------------------------------------------------------
// Policy validation

test('doc_import.trusted_sections: accepted shapes validate and normalize', () => {
  assert.deepEqual(validateDocImportConfig({ trusted_sections: [] }, 'p'), []);
  assert.deepEqual(validateDocImportConfig({ trusted_sections: [{ doc: 'docs/state.md' }] }, 'p'), []);
  const full = { doc: 'docs/**/state*.md', heading: '^Service limits', stamp: 'checked (?<at>\\d{4}-\\d{2}-\\d{2}) by (?<id>\\w+)' };
  assert.deepEqual(validateDocImportConfig({ trusted_sections: [full] }, 'p'), []);
  assert.deepEqual(normalizeDocImportConfig(undefined).trusted_sections, []);
  assert.deepEqual(normalizeDocImportConfig({ trusted_sections: [full, { doc: 'a.md' }] }).trusted_sections, [full, { doc: 'a.md' }]);
  const once = normalizeDocImportConfig({ trusted_sections: [full] });
  assert.deepEqual(normalizeDocImportConfig(once), once, 'normalization is idempotent');
});

test('doc_import.trusted_sections: bad shapes are reported at a precise path', () => {
  const codes = (trusted_sections) => validateDocImportConfig({ trusted_sections }, 'p').map((item) => `${item.code} ${item.path}`);
  const stamp = (source) => [{ doc: 'a.md', stamp: source }];
  assert.deepEqual(codes('docs/state.md'), ['policy.type p.trusted_sections']);
  assert.deepEqual(codes({ doc: 'a.md' }), ['policy.type p.trusted_sections']);
  assert.deepEqual(codes(Array.from({ length: 51 }, (_, index) => ({ doc: `d${index}.md` }))), ['policy.too_many p.trusted_sections']);
  assert.deepEqual(codes(Array.from({ length: 50 }, (_, index) => ({ doc: `d${index}.md` }))), []);
  assert.deepEqual(codes(['a.md']), ['policy.type p.trusted_sections[0]']);
  assert.deepEqual(codes([{}]), ['policy.type p.trusted_sections[0].doc']);
  assert.deepEqual(codes([{ doc: '' }]), ['policy.type p.trusted_sections[0].doc']);
  assert.deepEqual(codes([{ doc: 'x'.repeat(201) }]), ['policy.type p.trusted_sections[0].doc']);
  assert.deepEqual(codes([{ doc: 'a.md', extra: 1 }]), ['policy.unknown_field p.trusted_sections[0].extra']);
  // A regex has to compile, name both groups, and stay bounded.
  assert.deepEqual(codes([{ doc: 'a.md', heading: '(' }]), ['policy.regex p.trusted_sections[0].heading']);
  assert.deepEqual(codes([{ doc: 'a.md', heading: 'x'.repeat(201) }]), ['policy.type p.trusted_sections[0].heading']);
  assert.deepEqual(codes([{ doc: 'a.md', heading: 7 }]), ['policy.type p.trusted_sections[0].heading']);
  assert.deepEqual(codes(stamp('(')), ['policy.regex p.trusted_sections[0].stamp']);
  assert.deepEqual(codes(stamp('verified (?<at>\\d+)')), ['policy.regex p.trusted_sections[0].stamp'], 'missing id group');
  assert.deepEqual(codes(stamp('verified (?<id>\\w+)')), ['policy.regex p.trusted_sections[0].stamp'], 'missing at group');
  assert.deepEqual(codes(stamp('verified (\\d+) against (\\w+)')), ['policy.regex p.trusted_sections[0].stamp'], 'unnamed groups');
  assert.deepEqual(codes(stamp(`(?<at>\\d+)(?<id>\\w+)${'x'.repeat(400)}`)), ['policy.type p.trusted_sections[0].stamp']);
  assert.deepEqual(codes(stamp('')), ['policy.type p.trusted_sections[0].stamp']);
});

test('doc_import.trusted_sections: validated through the whole policy with the usual diagnostic path', () => {
  const diagnostics = validatePolicy({ version: 1, doc_import: { trusted_sections: [{ doc: 'a.md', stamp: '(' }] } }, { file: 'policy.yaml' });
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].path, 'policy.yaml:$.doc_import.trusted_sections[0].stamp');
});

// ---------------------------------------------------------------------------
// Section state

test('state: a section is current when its stamp is newer than every applied change row', () => {
  const [section] = analyze(stateDoc()).sections;
  assert.equal(section.heading, 'Service limits — verified 2026-01-10T08:00Z against cfg a1b2c3d');
  assert.equal(section.identity, 'Service limits');
  assert.equal(section.stamp, 'a1b2c3d');
  assert.equal(section.verified_at, '2026-01-10T08:00:00Z');
  assert.equal(section.day, '2026-01-10');
  assert.equal(section.state, 'current');
  assert.equal(section.newest_applied, '2026-01-05');
});

test('state: a PENDING, STAGED or PLANNED row newer than the stamp never makes a section stale', () => {
  for (const row of [
    '| 2026-02-01 | PENDING | request limit 600 → 900 |',
    '| 2026-02-01 | STAGED | request limit 600 → 900 |',
    '| 2026-02-01 | PLANNED | request limit 600 → 900 |',
    '| 2026-02-01 | PENDING DEPLOY | request limit 600 → 900 |',
    '| 2026-02-01 | planned set | request limit 600 → 900 |',
  ]) {
    const [section] = analyze(stateDoc({ rows: ['| 2026-01-05 | APPLIED | worker pool size 8 → 12 |', row] })).sections;
    assert.equal(section.state, 'current', row);
  }
});

test('state: an applied change dated after the stamp makes the section stale', () => {
  for (const word of ['APPLIED', 'DEPLOYED', 'DEPLOY', 'CHANGED', 'SET', 'LIVE', 'applied']) {
    const [section] = analyze(stateDoc({ rows: [`| 2026-01-11 | ${word} | worker pool size 12 → 16 |`] })).sections;
    assert.equal(section.state, 'stale', word);
    assert.equal(section.newest_applied, '2026-01-11');
  }
  // A list-style change row counts too, anywhere in the doc.
  const [listed] = analyze(`${stateDoc()}\n- 2026-03-01: DEPLOYED the new pool size\n`).sections;
  assert.equal(listed.state, 'stale');
});

test('state: a change on the stamp\'s own day does not outrank the stamp (day precision)', () => {
  const [same] = analyze(stateDoc({ at: '2026-01-10T08:00Z', rows: ['| 2026-01-10 | APPLIED | worker pool size 8 → 12 |'] })).sections;
  assert.equal(same.state, 'current');
  // Even a stamp earlier in the day than the row's (rows have no time).
  const [early] = analyze(stateDoc({ at: '2026-01-10T00:01Z', rows: ['| 2026-01-10 | APPLIED | pool 8 → 12 |'] })).sections;
  assert.equal(early.state, 'current');
});

test('state: a doc with no change rows is current; headings and stamps follow the entry', () => {
  assert.equal(analyze('## Limits — verified 2026-01-10 against a1b2c3d\n\n- Worker pool size: 12\n').sections[0].state, 'current');
  assert.deepEqual(analyze(stateDoc(), []).sections, []);
  assert.deepEqual(analyze(stateDoc(), [{ doc: STATE, heading: '^Other' }]).sections, [], 'the heading regex narrows the sections');
  assert.equal(analyze(stateDoc(), [{ doc: STATE, heading: '^service limits' }]).sections.length, 1, 'headings match case-insensitively');
  const custom = '## Limits (checked 2026-03-04 by ops-team)\n\n- Worker pool size: 12\n';
  assert.deepEqual(analyze(custom).sections, [], 'the default stamp does not match a custom wording');
  const [section] = analyze(custom, [{ doc: STATE, stamp: 'checked (?<at>\\d{4}-\\d{2}-\\d{2}) by (?<id>[\\w-]+)' }]).sections;
  assert.deepEqual([section.stamp, section.day, section.verified_at], ['ops-team', '2026-03-04', '2026-03-04T00:00:00Z']);
});

test('state: sub-sections belong to the trusted section above them, siblings do not', () => {
  const text = '## Limits — verified 2026-01-10 against a1b2c3d\n\n### Pools\n\n- Worker pool size: 12\n\n## Elsewhere\n\n- Other: 1\n';
  const parsed = parseMarkdownDoc(text);
  const { sections, owner } = analyzeTrustedSections(parsed, DEFAULT_ENTRY);
  assert.equal(sections.length, 1);
  const owned = parsed.sections.filter((section) => owner.has(section)).map((section) => section.title);
  assert.deepEqual(owned, ['Limits — verified 2026-01-10 against a1b2c3d', 'Pools']);
});

test('stamps: the time is normalized to UTC and a stamp with no date is refused', () => {
  assert.deepEqual(normalizeStampAt('2026-01-10T08:00Z'), { day: '2026-01-10', verified_at: '2026-01-10T08:00:00Z' });
  assert.deepEqual(normalizeStampAt('2026-01-10 08:00:30Z'), { day: '2026-01-10', verified_at: '2026-01-10T08:00:30Z' });
  assert.deepEqual(normalizeStampAt('2026-01-10'), { day: '2026-01-10', verified_at: '2026-01-10T00:00:00Z' });
  assert.equal(normalizeStampAt('January 10'), null);
  assert.equal(normalizeStampAt('2026-13-45'), null);
  assert.equal(headingIdentity('Service limits — verified 2026-02-01 against cfg f9e8d7c', DEFAULT_ENTRY), 'Service limits');
  assert.equal(headingIdentity('Service limits', DEFAULT_ENTRY), 'Service limits');
});

// ---------------------------------------------------------------------------
// Extraction

test('import: short "Key: value" items in a trusted section become live-value facts with `trusted`', async () => {
  const root = await fixtureProject();
  const result = await importDocs(root);
  const inbox = await jsonl(root, 'inbox.jsonl');
  assert.deepEqual(statements(inbox.filter((record) => record.trusted)), ['Cache TTL: 300 seconds', 'Request limit per minute: 600', 'Worker pool size: 12']);
  for (const record of inbox.filter((item) => item.trusted)) {
    assert.deepEqual(Object.keys(record.trusted).sort(), ['doc', 'heading', 'stamp', 'verified_at']);
    assert.equal(record.trusted.doc, STATE);
    assert.equal(record.trusted.heading, 'Service limits — verified 2026-01-10T08:00Z against cfg a1b2c3d');
    assert.equal(record.trusted.stamp, 'a1b2c3d');
    assert.equal(record.trusted.verified_at, '2026-01-10T08:00:00Z');
    assert.equal(record.type, 'result');
    assert.ok(!('as_of' in record), 'a current fact has no era');
    assert.ok(record.tags.includes('live'));
    assert.match(record.section, /^Current State > Service limits/);
    assert.equal(record.status, 'candidate');
    // The statement is the item text, and the quote is in the doc.
    assert.equal(record.evidence.length, 1);
    assert.match(record.evidence[0].ref, /^docs\/state\.md:\d+$/);
  }
  assert.deepEqual(validateMemoryRecords(inbox, { requireSupersessionBacklinks: false }), []);
  // The types the briefing and reconciliation read as live state.
  const pool = inbox.find((record) => record.statement === 'Worker pool size: 12');
  assert.equal(isCurrentStateFact(pool), true);
  assert.equal(isLiveValueFact(pool), true);
  // The change log is not under the stamp: no row of it is trusted.
  assert.ok(inbox.filter((record) => !record.trusted).every((record) => !/Service limits/.test(record.section ?? '')));
  const entry = result.docs.find((doc) => doc.path === STATE);
  assert.deepEqual(entry.trusted_sections, [{ heading: 'Service limits — verified 2026-01-10T08:00Z against cfg a1b2c3d', state: 'current', stamp: 'a1b2c3d', facts: 3 }]);
  assert.match(result.text, /trusted section "Service limits[^"]*": current, stamp a1b2c3d, 3 fact\(s\)/);
});

test('import: the same short items outside a trusted section follow the old rules', async () => {
  const plain = await fixtureProject({ trusted: null });
  await importDocs(plain);
  const inbox = await jsonl(plain, 'inbox.jsonl');
  assert.ok(inbox.every((record) => !record.trusted));
  assert.ok(!statements(inbox).includes('Worker pool size: 12'), 'a three-word item was never a fact');

  // A policy that trusts another doc, or a heading that does not match, changes nothing here.
  for (const trusted of [[{ doc: 'docs/other.md' }], [{ doc: STATE, heading: '^Nothing' }]]) {
    const root = await fixtureProject({ trusted });
    const result = await importDocs(root);
    const other = await jsonl(root, 'inbox.jsonl');
    assert.deepEqual(other.map((record) => record.id).sort(), inbox.map((record) => record.id).sort());
    assert.ok(other.every((record) => !record.trusted));
    assert.equal(result.docs.find((doc) => doc.path === STATE).trusted_sections, undefined, 'no trusted section is reported');
  }
});

test('import: every row of a table in a trusted section is its own live value', async () => {
  const text = [
    '# State',
    '',
    '## Service limits — verified 2026-01-10T08:00Z against cfg a1b2c3d',
    '',
    'The limits as deployed.',
    '',
    '| Setting | Value |',
    '| --- | --- |',
    '| Worker pool size | 12 |',
    '| Request limit per minute | 600 |',
    '| Cache TTL | 300 s |',
    '| Retired flag | - |',
    '',
    'Burst limit: 50',
    'Idle timeout: 30 seconds',
    '',
  ].join('\n');
  const root = await fixtureProject({ files: { [STATE]: text } });
  await importDocs(root);
  const inbox = await jsonl(root, 'inbox.jsonl');
  const trusted = inbox.filter((record) => record.trusted);
  assert.deepEqual(statements(trusted), [
    'Burst limit: 50',
    'Cache TTL: 300 s',
    'Idle timeout: 30 seconds',
    'Request limit per minute: 600',
    'Worker pool size: 12',
  ], 'a table is not collapsed to one record here; a row with no value is not a fact');
  for (const record of trusted) assert.ok(record.evidence[0].ref.match(/:\d+$/), 'each fact cites its own line');
  const row = trusted.find((record) => record.statement === 'Worker pool size: 12');
  assert.equal(row.evidence[0].ref, 'docs/state.md:9');
  assert.deepEqual(validateMemoryRecords(inbox, { requireSupersessionBacklinks: false }), []);
});

test('import: a re-stamp with the same values imports new records, and an unchanged doc adds nothing', async () => {
  const root = await fixtureProject();
  const first = await importDocs(root);
  assert.equal(first.appended, 3);
  const again = await importDocs(root);
  assert.equal(again.appended, 0);
  // A change elsewhere in the doc re-reads it; the same stamp makes the same ids.
  await writeFile(join(root, STATE), `${stateDoc()}| 2026-01-09 | PENDING | something else |\n`, 'utf8');
  const touched = await importDocs(root);
  assert.equal(touched.appended, 0);
  assert.deepEqual(touched.trusted_retired, []);
});

test('import: a section made stale by an applied change is imported as ordinary facts dated by its stamp', async () => {
  const root = await fixtureProject({ files: { [STATE]: stateDoc({ rows: ['| 2026-02-01 | DEPLOYED | worker pool size 12 → 16 |'] }) } });
  const result = await importDocs(root);
  const inbox = await jsonl(root, 'inbox.jsonl');
  const live = inbox.filter((record) => /^(Worker pool size|Request limit per minute|Cache TTL):/.test(record.statement));
  assert.equal(live.length, 3);
  // Phase 41.1b: only the value the later row touches is history; the others are carried forward.
  for (const record of live.filter((item) => /^Worker pool size:/.test(item.statement))) {
    assert.ok(!('trusted' in record), 'a touched value confers no trust');
    assert.equal(record.as_of, '2026-01-10', 'dated by the stamp');
    assert.equal(record.type, 'result');
    assert.ok(!record.tags.includes('live'));
  }
  for (const record of live.filter((item) => !/^Worker pool size:/.test(item.statement))) assert.equal(record.trusted.carried, true);
  assert.equal(result.docs.find((doc) => doc.path === STATE).trusted_sections[0].state, 'stale');
  assert.match(result.text, /trusted section "Service limits[^"]*": stale/);
});

// ---------------------------------------------------------------------------
// Auto-review

test('auto-review accepts trusted candidates with zero AI calls, whatever the risk tier', async () => {
  // `result` is not a low-risk type here, so ordinary review would need the model at high confidence.
  const root = await fixtureProject({ autoReview: { low_risk_types: ['script'], ai: COMMAND_AI } });
  await importDocs(root);
  const run = await review(root);
  assert.equal(run.ai_calls, 0);
  assert.equal(await requestCount(root), 0, 'the provider was never called');
  assert.equal(run.counts.accepted, 3);
  assert.deepEqual(run.free_path, { queued: 3, pending: 0 }, 'trusted candidates ride the free path');
  const ledger = (await jsonl(root, 'events.jsonl')).filter((record) => record.trusted);
  assert.equal(ledger.length, 3);
  for (const record of ledger) {
    assert.equal(record.status, 'accepted');
    assert.equal(record.review.reviewed_by, 'auto');
    assert.match(record.review.auto_review.reason, /trusted_section/);
    assert.equal(record.review.auto_review.decision, 'accept');
    assert.equal(record.review.auto_review.ai, null);
    assert.equal(record.review.auto_review.model, null);
    assert.deepEqual(record.review.auto_review.stages.map((item) => `${item.stage}:${item.status}`), ['schema:pass', 'evidence:pass', 'duplicates:pass', 'trusted:pass']);
    assert.equal(record.trusted.stamp, 'a1b2c3d');
    assert.ok(!record.as_of);
  }
  assert.deepEqual(validateMemoryRecords(await jsonl(root, 'events.jsonl')), []);
  assert.deepEqual(await jsonl(root, 'inbox.jsonl'), []);
});

test('auto-review: the free path is never limited by the reviewer budget', async () => {
  const root = await fixtureProject({ autoReview: { limit: 1, ai: { ...COMMAND_AI, max_reviews_per_run: 1 } } });
  await importDocs(root);
  const run = await review(root, { limit: 3 });
  assert.equal(run.counts.accepted, 3);
  assert.equal(run.ai_calls, 0);
  assert.equal(mayAcceptWithoutAi({ trusted: { doc: STATE } }, { inventory_without_ai: false }), true);
  assert.equal(mayAcceptWithoutAi({ type: 'result' }, { inventory_without_ai: true, low_risk_types: [] }), false);
});

test('auto-review: a stale section\'s facts go through ordinary review, dated by the stamp', async () => {
  const root = await fixtureProject({
    files: { [STATE]: stateDoc({ rows: ['| 2026-02-01 | DEPLOYED | worker pool size 12 → 16 |'] }) },
    // The values are verbatim rule facts, which skip the model by default; this
    // test is about the trusted path, so ordinary review is asked for.
    autoReview: { verbatim_without_ai: false, ai: COMMAND_AI },
  });
  await importDocs(root);
  const run = await review(root);
  assert.ok(run.ai_calls > 0 && await requestCount(root) > 0, 'ordinary review asks the model');
  // Phase 41.1b: only the value the later row touches goes through ordinary review.
  for (const record of (await jsonl(root, 'events.jsonl')).filter((item) => /^Worker pool size:/.test(item.statement))) {
    assert.ok(!('trusted' in record));
    assert.equal(record.as_of, '2026-01-10');
    assert.doesNotMatch(record.review.auto_review.reason, /trusted_section/);
  }
});

test('auto-review: a candidate whose section went stale between import and review is not trusted-accepted', async () => {
  const root = await fixtureProject({ autoReview: { verbatim_without_ai: false, ai: COMMAND_AI } });
  await importDocs(root);
  // The doc moves on after the import: a change applied after the stamp.
  await writeFile(join(root, STATE), stateDoc({ rows: ['| 2026-01-05 | APPLIED | worker pool size 8 → 12 |', '| 2026-02-01 | DEPLOYED | worker pool size 12 → 16 |'] }), 'utf8');
  const run = await review(root);
  assert.ok(await requestCount(root) > 0, 'it fell to ordinary review');
  const records = [...await jsonl(root, 'events.jsonl'), ...await jsonl(root, 'inbox.jsonl')].filter((record) => /^(Worker pool size|Request limit per minute|Cache TTL):/.test(record.statement));
  assert.equal(records.length, 3);
  for (const record of records) {
    assert.ok(!('trusted' in record), 'the mark was taken back');
    assert.equal(record.as_of, '2026-01-10');
    assert.ok(!record.tags.includes('live'));
    assert.doesNotMatch(record.review.auto_review?.reason ?? '', /trusted_section/);
  }
  const stages = records.flatMap((record) => record.review.auto_review.stages).filter((item) => item.stage === 'trusted');
  assert.equal(stages.length, 3);
  assert.ok(stages.every((item) => item.status === 'skip' && /change applied on 2026-02-01/.test(item.detail)));
  assert.deepEqual(validateMemoryRecords(await jsonl(root, 'events.jsonl'), { requireSupersessionBacklinks: false }), []);
  assert.equal(run.counts.failed, 0);
});

test('auto-review: a stamp that is gone from the doc, or a doc no longer listed, is not trusted-accepted either', async () => {
  for (const change of ['unstamp', 'unlist']) {
    const root = await fixtureProject();
    await importDocs(root);
    if (change === 'unstamp') await writeFile(join(root, STATE), stateDoc().replace(/ — verified [^\n]*/, ''), 'utf8');
    else await writeFile(join(root, '.mnema', 'policy.yaml'), `${JSON.stringify(withAiOff(defaultPolicy()))}\n`, 'utf8');
    await review(root, { noAi: true });
    const records = (await jsonl(root, 'events.jsonl')).filter((record) => /^(Worker pool size|Request limit per minute|Cache TTL):/.test(record.statement));
    assert.equal(records.length, 3, change);
    for (const record of records) assert.doesNotMatch(record.review.auto_review.reason, /trusted_section/, change);
  }
});

test('auto-review: a trusted candidate whose quote is gone is rejected, not trusted-accepted', async () => {
  const root = await fixtureProject();
  await importDocs(root);
  await writeFile(join(root, STATE), stateDoc({ values: ['Worker pool size: 14'] }), 'utf8');
  await review(root, { noAi: true });
  const ledger = await jsonl(root, 'events.jsonl');
  const gone = ledger.filter((record) => record.status === 'rejected');
  assert.deepEqual(statements(gone), ['Cache TTL: 300 seconds', 'Request limit per minute: 600', 'Worker pool size: 12']);
  assert.ok(ledger.every((record) => !record.trusted || record.status !== 'accepted'));
});

// ---------------------------------------------------------------------------
// Re-stamp

const NEW_STAMP = { at: '2026-02-01T09:30Z', id: 'f9e8d7c' };

test('re-stamp: the old stamp\'s accepted records are retired as a group, and the new ones import', async () => {
  const root = await fixtureProject();
  await importDocs(root);
  await review(root, { noAi: true });
  const accepted = (await jsonl(root, 'events.jsonl')).filter((record) => record.trusted);
  assert.equal(accepted.length, 3);
  let found = await searchMemory(root, 'worker pool size', {});
  assert.ok(found.records.some((record) => record.statement === 'Worker pool size: 12'));

  // The section is re-verified: the pool grew, the cache line was dropped.
  await writeFile(join(root, STATE), stateDoc({ ...NEW_STAMP, values: ['Worker pool size: 16', 'Request limit per minute: 600'], rows: ['| 2026-01-05 | APPLIED | worker pool size 8 → 12 |', '| 2026-01-30 | APPLIED | worker pool size 12 → 16 |'] }), 'utf8');
  const result = await importDocs(root);
  assert.equal(result.trusted_retired.length, 1);
  const [group] = result.trusted_retired;
  assert.equal(group.doc, STATE);
  assert.match(group.heading, /^Service limits .* a1b2c3d$|^Service limits .* f9e8d7c$/);
  assert.deepEqual([group.from, group.to], ['a1b2c3d', 'f9e8d7c']);
  assert.deepEqual(group.retired.sort(), accepted.map((record) => record.id).sort());
  assert.deepEqual(group.rejected, []);
  assert.match(result.text, /Retired 3 accepted fact\(s\) and rejected 0 candidate\(s\) of the trusted section "Service limits[^"]*" in docs\/state\.md: it was re-stamped \(a1b2c3d → f9e8d7c\)/);

  const ledger = await jsonl(root, 'events.jsonl');
  assert.deepEqual(validateMemoryRecords(ledger), []);
  const tombstones = ledger.filter((record) => record.status === 'retired');
  assert.equal(tombstones.length, 3);
  for (const tombstone of tombstones) {
    assert.equal(tombstone.review.reviewed_by, 'auto');
    assert.equal(tombstone.review.auto_review.decision, 'retire');
    assert.equal(tombstone.review.auto_review.reason, 'trusted section re-stamped a1b2c3d → f9e8d7c');
  }
  for (const old of accepted) {
    const now = ledger.find((record) => record.id === old.id);
    assert.equal(now.status, 'superseded');
    assert.ok(tombstones.some((tombstone) => tombstone.supersedes.includes(old.id) && now.superseded_by.includes(tombstone.id)));
  }
  found = await searchMemory(root, 'worker pool size', {});
  assert.ok(found.records.every((record) => !accepted.some((old) => old.id === record.id)), 'search no longer returns the retired records by default');
  assert.ok(found.records.every((record) => record.statement !== 'Worker pool size: 12'));

  // The new stamp's facts are new candidates, and review accepts them the same way.
  const inbox = await jsonl(root, 'inbox.jsonl');
  assert.deepEqual(statements(inbox), ['Request limit per minute: 600', 'Worker pool size: 16']);
  assert.ok(inbox.every((record) => record.trusted.stamp === 'f9e8d7c' && record.trusted.verified_at === '2026-02-01T09:30:00Z'));
  const next = await review(root, { noAi: true });
  assert.equal(next.counts.accepted, 2);
  found = await searchMemory(root, 'worker pool size', {});
  assert.equal(found.records[0].statement, 'Worker pool size: 16');
  assert.deepEqual(validateMemoryRecords(await jsonl(root, 'events.jsonl')), []);
});

test('re-stamp: the old stamp\'s inbox candidates are rejected by reviewer auto', async () => {
  const root = await fixtureProject();
  await importDocs(root);
  const old = await jsonl(root, 'inbox.jsonl');
  assert.equal(old.length, 3);
  await writeFile(join(root, STATE), stateDoc({ ...NEW_STAMP }), 'utf8');
  const result = await importDocs(root);
  assert.equal(result.trusted_retired[0].retired.length, 0);
  assert.deepEqual(result.trusted_retired[0].rejected.sort(), old.map((record) => record.id).sort());
  const ledger = await jsonl(root, 'events.jsonl');
  const rejected = ledger.filter((record) => record.status === 'rejected');
  assert.equal(rejected.length, 3);
  for (const record of rejected) {
    assert.equal(record.review.reviewed_by, 'auto');
    assert.equal(record.review.auto_review.decision, 'reject');
    assert.equal(record.review.auto_review.reason, 'trusted section re-stamped a1b2c3d → f9e8d7c');
    assert.equal(record.trusted.stamp, 'a1b2c3d');
  }
  // The same three values under the new stamp are new candidates, not duplicates of the rejected ones.
  const inbox = await jsonl(root, 'inbox.jsonl');
  assert.equal(inbox.length, 3);
  assert.ok(inbox.every((record) => record.trusted.stamp === 'f9e8d7c' && !old.some((item) => item.id === record.id)));
  assert.deepEqual(validateMemoryRecords(ledger, { requireSupersessionBacklinks: false }), []);
});

test('re-stamp: a dry run reports the group and writes nothing', async () => {
  const root = await fixtureProject();
  await importDocs(root);
  await review(root, { noAi: true });
  const before = await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8');
  await writeFile(join(root, STATE), stateDoc({ ...NEW_STAMP }), 'utf8');
  const result = await importDocs(root, { dryRun: true });
  assert.equal(result.trusted_retired[0].retired.length, 3);
  assert.match(result.text, /Would retire 3 accepted fact\(s\) and reject 0 candidate\(s\)/);
  assert.equal(await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8'), before);
});

test('re-stamp: a section that is not trusted keeps the report-only behaviour of Phase 34', async () => {
  const doc = (stamp) => [
    '# Limits',
    '',
    `## Service limits — verified ${stamp}`,
    '',
    '- The worker pool must run at most twelve workers per host.',
    '',
  ].join('\n');
  const root = await fixtureProject({ trusted: null, files: { [STATE]: doc('2026-01-10T08:00Z against cfg a1b2c3d') } });
  await importDocs(root);
  const before = await jsonl(root, 'inbox.jsonl');
  assert.equal(before.length, 1);
  await writeFile(join(root, STATE), doc('2026-02-01T09:30Z against cfg f9e8d7c'), 'utf8');
  const result = await importDocs(root);
  assert.equal(result.sections_restamped.length, 1);
  assert.deepEqual(result.trusted_retired, []);
  assert.deepEqual((await jsonl(root, 'inbox.jsonl')).map((record) => record.id), before.map((record) => record.id), 'nothing is retired');
  assert.deepEqual(await jsonl(root, 'events.jsonl'), []);
});

test('re-stamp: a heading that is only renamed, or a stamp that did not change, retires nothing', async () => {
  const root = await fixtureProject();
  await importDocs(root);
  await review(root, { noAi: true });
  await writeFile(join(root, STATE), stateDoc().replace('Service limits', 'Live service limits'), 'utf8');
  const result = await importDocs(root);
  assert.deepEqual(result.trusted_retired, []);
  const ledger = await jsonl(root, 'events.jsonl');
  assert.equal(ledger.filter((record) => record.status === 'accepted').length, 3);
});

test('import: identical live values in a trusted section are not folded as near-duplicates', () => {
  const draft = (extra) => ({ type: 'result', statement: 'Worker pool size for the primary region: 12', section: 'S', start: 3, end: 3, quote: 'q', ...extra });
  assert.equal(mergeNearDuplicates([draft({ start: 3 }), draft({ start: 4 })]).merged, 1, 'ordinary facts still merge');
  const live = { state: 'current' };
  assert.equal(mergeNearDuplicates([draft({ trusted_section: live }), draft({ start: 4, trusted_section: live })]).merged, 0);
});

// ---------------------------------------------------------------------------
// Stale without a re-stamp

const APPLIED_AFTER = ['| 2026-01-05 | APPLIED | worker pool size 8 \u2192 12 |', '| 2026-02-01 | DEPLOYED | worker pool size 12 \u2192 16 |'];

test('stale: a newer applied change demotes the accepted trusted records in place, and they stay searchable but dated', async () => {
  const root = await fixtureProject();
  await importDocs(root);
  await review(root, { noAi: true });
  const before = (await jsonl(root, 'events.jsonl')).filter((record) => record.trusted);
  assert.equal(before.length, 3);

  await writeFile(join(root, STATE), stateDoc({ rows: APPLIED_AFTER }), 'utf8');
  const result = await importDocs(root);
  assert.equal(result.trusted_demoted.length, 1);
  const [group] = result.trusted_demoted;
  assert.deepEqual([group.doc, group.stamp, group.newest_applied], [STATE, 'a1b2c3d', '2026-02-01']);
  assert.deepEqual(group.facts.sort(), before.map((record) => record.id).sort());
  assert.match(result.text, /3 fact\(s\) from docs\/state\.md \u00a7 Service limits[^\n]* are no longer trusted: a change applied on 2026-02-01 is newer than the stamp/);
  assert.deepEqual(result.trusted_retired, []);

  const ledger = await jsonl(root, 'events.jsonl');
  assert.deepEqual(validateMemoryRecords(ledger), []);
  for (const old of before) {
    const now = ledger.find((record) => record.id === old.id);
    assert.ok(!('trusted' in now));
    assert.equal(now.as_of, '2026-01-10');
    assert.ok(!now.tags.includes('live'));
    const { trusted: _trusted, as_of: _asOf, tags: _tags, ...rest } = now;
    const { trusted: _t, as_of: _a, tags: _g, ...oldRest } = old;
    assert.deepEqual(rest, oldRest, 'id, statement, status, and review are untouched');
  }
  const found = await searchMemory(root, 'worker pool size', {});
  const pool = found.records.find((record) => record.statement === 'Worker pool size: 12');
  assert.ok(pool, 'search still finds it');
  assert.equal(pool.as_of, '2026-01-10');
});

test('stale: inbox candidates are demoted too, a dry run only reports, and the section is never re-promoted without a re-stamp', async () => {
  const root = await fixtureProject();
  await importDocs(root);
  const candidates = await jsonl(root, 'inbox.jsonl');
  await writeFile(join(root, STATE), stateDoc({ rows: APPLIED_AFTER }), 'utf8');
  const dry = await importDocs(root, { dryRun: true });
  assert.equal(dry.trusted_demoted[0].facts.length, 3);
  assert.match(dry.text, /would no longer be trusted/);
  assert.ok((await jsonl(root, 'inbox.jsonl')).every((record) => record.trusted), 'a dry run writes nothing');

  const result = await importDocs(root);
  assert.equal(result.trusted_demoted[0].facts.length, 3);
  const inbox = await jsonl(root, 'inbox.jsonl');
  for (const old of candidates) {
    const now = inbox.find((record) => record.id === old.id);
    assert.ok(now && !('trusted' in now) && now.as_of === '2026-01-10' && !now.tags.includes('live'));
  }

  // The newer row goes away: the stamp is the same, so nothing is promoted back.
  await writeFile(join(root, STATE), stateDoc(), 'utf8');
  const again = await importDocs(root);
  assert.deepEqual(again.trusted_demoted, []);
  assert.ok((await jsonl(root, 'inbox.jsonl')).filter((record) => candidates.some((old) => old.id === record.id)).every((record) => !record.trusted));
  assert.deepEqual(validateMemoryRecords(await jsonl(root, 'inbox.jsonl'), { requireSupersessionBacklinks: false }), []);
});

// ---------------------------------------------------------------------------
// The group retirement

test('retireRecordGroup: one commit for the whole group; a target that moved on is skipped; a bad tombstone changes nothing', async () => {
  const root = await fixtureProject();
  await importDocs(root);
  await review(root, { noAi: true });
  const accepted = (await jsonl(root, 'events.jsonl')).filter((record) => record.trusted);
  const change = { doc: STATE, heading: accepted[0].trusted.heading, from: 'a1b2c3d', to: 'f9e8d7c', verified_at: '2026-02-01T09:30:00Z' };
  const queue = projectReviewQueue(root);
  const before = await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8');

  const bad = { ...restampTombstone(accepted[1], change, NOW), review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: '2026-10-08T10:00:00Z' } };
  const refused = await retireRecordGroup(queue, { retire: [{ id: accepted[0].id, tombstone: restampTombstone(accepted[0], change, NOW) }, { id: accepted[1].id, tombstone: bad }] }, { now: NOW });
  assert.equal(refused.ok, false);
  assert.equal(await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8'), before, 'the first retirement was not applied alone');

  const retire = accepted.map((record) => ({ id: record.id, tombstone: restampTombstone(record, change, NOW) }));
  retire.push({ id: 'mem_not_there', tombstone: { ...retire[0].tombstone, supersedes: ['mem_not_there'] } });
  const done = await retireRecordGroup(queue, { retire }, { now: NOW });
  assert.equal(done.ok, true);
  assert.deepEqual(done.retired.sort(), accepted.map((record) => record.id).sort());
  assert.deepEqual(done.skipped.map((item) => item.id), ['mem_not_there']);
  const ledger = await jsonl(root, 'events.jsonl');
  assert.equal(ledger.filter((record) => record.status === 'superseded').length, 3);
  assert.deepEqual(validateMemoryRecords(ledger), []);
  // Retiring again finds nothing current to retire.
  const again = await retireRecordGroup(queue, { retire }, { now: NOW });
  assert.equal(again.ok, true);
  assert.deepEqual(again.retired, []);
});

// ---------------------------------------------------------------------------
// The record field

test('the `trusted` field is validated: four bounded one-line strings', () => {
  const base = {
    schema_version: 'project-memory.event.v1',
    id: 'mem_trusted_field',
    type: 'result',
    scope: 'project',
    subject: 'worker pool size',
    statement: 'Worker pool size: 12',
    status: 'candidate',
    valid_from: '2026-10-08T10:00:00Z',
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'docs/state.md:5', quote: 'Worker pool size: 12', observed_at: '2026-10-08T10:00:00Z' }],
    confidence: 'medium',
    review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
    tags: ['live'],
    created_by: 'importer',
    created_at: '2026-10-08T10:00:00Z',
  };
  const good = { doc: 'docs/state.md', heading: 'Service limits', stamp: 'a1b2c3d', verified_at: '2026-01-10T08:00:00Z' };
  const codes = (trusted) => validateMemoryRecord({ ...base, trusted }).map((item) => `${item.code} ${item.path}`);
  assert.deepEqual(codes(good), []);
  assert.deepEqual(codes({ ...good, verified_at: '2026-01-10' }), []);
  assert.deepEqual(codes('yes'), ['schema.type $.trusted']);
  assert.deepEqual(codes({ ...good, stamp: '' }), ['schema.trusted $.trusted.stamp']);
  assert.deepEqual(codes({ ...good, heading: 'a\nb' }), ['schema.trusted $.trusted.heading']);
  assert.deepEqual(codes({ ...good, doc: 'x'.repeat(301) }), ['schema.trusted $.trusted.doc']);
  assert.deepEqual(codes({ ...good, verified_at: 'yesterday' }), ['schema.trusted $.trusted.verified_at']);
  assert.deepEqual(codes({ ...good, extra: 1 }), ['schema.unknown_field $.trusted.extra']);
  const { doc: _doc, ...partial } = good;
  assert.deepEqual(codes(partial), ['schema.trusted $.trusted.doc']);
});

// ---------------------------------------------------------------------------
// Phase 36.5: a value-stating sub-heading is a live fact

const ROSTER = 'Roster — 11 workers since 2026-02-02T06:50Z: four hand-managed plus 7 of pool B';

// A state doc whose stamped section has a value-stating sub-heading, a heading
// that states no value, a heading that is only a date, and a deeper one.
function rosterDoc({ rows } = {}) {
  return [
    '# Current State',
    '',
    '## Service limits — verified 2026-03-01T08:00Z against cfg a1b2c3d',
    '',
    '- Worker pool size: 12',
    '',
    `### ${ROSTER}`,
    '',
    '### Pools',
    '',
    '### Reviewed 2026-02-20 by ops',
    '',
    '#### Spare capacity — 3 idle workers',
    '',
    '## Elsewhere — 4 notes',
    '',
    '## Change log',
    '',
    '| Date | State | Change |',
    '| --- | --- | --- |',
    ...(rows ?? ['| 2026-01-05 | APPLIED | worker pool size 8 → 12 |']),
    '',
  ].join('\n');
}

test('import: a value-stating sub-heading of a current trusted section is a live fact', async () => {
  const root = await fixtureProject({ files: { [STATE]: rosterDoc() } });
  await importDocs(root);
  const inbox = await jsonl(root, 'inbox.jsonl');
  const trusted = inbox.filter((record) => record.trusted);
  assert.deepEqual(statements(trusted), [
    'Spare capacity — 3 idle workers',
    ROSTER,
    'Worker pool size: 12',
  ].sort(), 'the stamped heading, "Pools", the date-only heading and a heading outside the section are not facts');
  const roster = trusted.find((record) => record.statement === ROSTER);
  assert.equal(roster.type, 'result');
  assert.ok(roster.tags.includes('live'));
  assert.ok(!('as_of' in roster), 'a current fact has no era, whatever "since" it states');
  assert.equal(roster.trusted.stamp, 'a1b2c3d');
  assert.equal(roster.trusted.verified_at, '2026-03-01T08:00:00Z');
  assert.equal(roster.subject, 'roster — 11 workers since 2026-02-02t06:50z: four hand-managed');
  assert.equal(roster.section, `Current State > Service limits — verified 2026-03-01T08:00Z against cfg a1b2c3d > ${ROSTER}`);
  assert.deepEqual(roster.evidence.map((item) => item.ref), ['docs/state.md:7']);
  assert.equal(roster.evidence[0].quote, 'Roster — 11 workers since 2026-02-02T06:50Z: four hand-managed plus 7 of pool B');
  assert.deepEqual(validateMemoryRecords(inbox, { requireSupersessionBacklinks: false }), []);
  assert.equal(isCurrentStateFact(roster), true);
  assert.equal(isLiveValueFact(roster), true);
});

test('import: a stale section\'s sub-headings stay metadata, and a doc with no trusted section is unchanged', async () => {
  const stale = await fixtureProject({ files: { [STATE]: rosterDoc({ rows: ['| 2026-04-01 | DEPLOYED | worker pool size 12 → 16 |'] }) } });
  await importDocs(stale);
  const staleInbox = await jsonl(stale, 'inbox.jsonl');
  // Only change-row records (Phase 41) are trusted in a stale section: the section's own facts are not.
  assert.ok(staleInbox.every((record) => !record.trusted || record.trusted.row_day));
  assert.ok(!statements(staleInbox).includes(ROSTER));

  const plain = await fixtureProject({ trusted: null, files: { [STATE]: rosterDoc() } });
  await importDocs(plain);
  assert.ok(!statements(await jsonl(plain, 'inbox.jsonl')).includes(ROSTER));
});

test('auto-review accepts the heading fact with no AI call, and search answers "how many workers" with it', async () => {
  const root = await fixtureProject({ files: { [STATE]: rosterDoc() }, autoReview: { ai: COMMAND_AI } });
  await importDocs(root);
  const run = await review(root);
  assert.equal(run.ai_calls, 0);
  assert.equal(await requestCount(root), 0);
  const ledger = await jsonl(root, 'events.jsonl');
  const roster = ledger.find((record) => record.statement === ROSTER);
  assert.equal(roster.status, 'accepted');
  assert.match(roster.review.auto_review.reason, /trusted_section/);

  const found = await searchMemory(root, 'how many workers are on the roster now', {});
  assert.equal(found.ok, true, found.ok ? '' : JSON.stringify(found.diagnostics));
  assert.equal(found.records[0].statement, ROSTER);
});

// ---------------------------------------------------------------------------
// Phase 36.5: the default stamp reads common phrasings

test('the default stamp takes the id from a backticked token, a parenthesised one, a hex-looking one, else the last word', () => {
  const stampOf = (heading) => {
    const [section] = analyze(`## ${heading}\n\n- Worker pool size: 12\n`).sections;
    return section ? { id: section.stamp, at: section.verified_at, identity: section.identity } : null;
  };
  assert.deepEqual(stampOf('Limits — verified 2026-01-10T08:00Z against cfg a1b2c3d'), { id: 'a1b2c3d', at: '2026-01-10T08:00:00Z', identity: 'Limits' });
  assert.deepEqual(stampOf('Limits — verified 2026-01-10T08:00Z against the box config (`a1b2c3d4`)'), { id: 'a1b2c3d4', at: '2026-01-10T08:00:00Z', identity: 'Limits' });
  assert.deepEqual(stampOf('Limits — verified 2026-01-10 against config a1b2c3d4'), { id: 'a1b2c3d4', at: '2026-01-10T00:00:00Z', identity: 'Limits' });
  assert.deepEqual(stampOf('Limits — verified 2026-01-10T08:00:00Z against `cfg-17`'), { id: 'cfg-17', at: '2026-01-10T08:00:00Z', identity: 'Limits' });
  // The stamp that failed on a real project: `box` was read as the id.
  assert.deepEqual(stampOf('Limits — verified 2026-10-06T02:21Z against the box config (`a9fca731`)'), { id: 'a9fca731', at: '2026-10-06T02:21:00Z', identity: 'Limits' });
  // Order of preference: a backticked token wins over a parenthesised one and a hex one.
  assert.equal(stampOf('Limits — verified 2026-01-10 against a1b2c3d4 (prod) and `cfg-17`').id, 'cfg-17');
  assert.equal(stampOf('Limits — verified 2026-01-10 against a1b2c3d4 (prod)').id, 'prod');
  assert.equal(stampOf('Limits — verified 2026-01-10 against box (see the runbook) a1b2c3d4').id, 'a1b2c3d4', 'a parenthesis of several words is not a token');
  // No token at all: the last word, as before for a single-word id.
  assert.equal(stampOf('Limits — verified 2026-01-10 against cfg-17').id, 'cfg-17');
  assert.equal(stampOf('Limits — verified 2026-01-10 against the box config').id, 'config');
  // Still no stamp without "against".
  assert.equal(stampOf('Limits — verified 2026-01-10'), null);
});

test('the same heading re-verified under a new id is still the same section (identity ignores the stamp)', () => {
  const entries = DEFAULT_ENTRY;
  assert.equal(headingIdentity('Limits — verified 2026-10-06T02:21Z against the box config (`a9fca731`)', entries), 'Limits');
  assert.equal(headingIdentity('Limits — verified 2026-10-09T11:00Z against the box config (`b7c6d5e4`)', entries), 'Limits');
});

test('re-stamp: a fact a person corrected is kept and named, not retired', async () => {
  const root = await fixtureProject();
  await importDocs(root);
  await review(root, { noAi: true });
  const [first] = (await jsonl(root, 'events.jsonl')).filter((record) => record.trusted);
  const amended = await runReviewAction(root, { action: 'amend', id: first.id, reviewer: 'human', edits: { confidence: 'medium' } });
  assert.equal(amended.ok, true, JSON.stringify(amended.diagnostics));

  await writeFile(join(root, STATE), stateDoc({ ...NEW_STAMP, values: ['Worker pool size: 16'] }), 'utf8');
  const result = await importDocs(root);
  assert.deepEqual(result.trusted_retired[0].kept, [amended.new]);
  assert.equal(result.trusted_retired[0].retired.length, 2);
  assert.match(result.text, new RegExp(`Kept 1 fact\\(s\\) a person reviewed[^\\n]*${amended.new}`));
  assert.equal((await jsonl(root, 'events.jsonl')).find((record) => record.id === amended.new).status, 'accepted');
});
