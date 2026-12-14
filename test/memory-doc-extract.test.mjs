// Phase 20: typed fact extraction from docs (rules and AI), the quote
// verification gate, coverage and resumable progress, and the extraction
// eval against a hand-labeled fixture. Hermetic: discovery is off, and the
// AI extractor is a scripted command provider.
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { defaultPolicy, validatePolicy } from '../lib/memory/policy.mjs';
import { verifyRecordEvidence } from '../lib/memory/evidence-verify.mjs';
import { parseMarkdownDoc } from '../lib/memory/importers/doc-parse.mjs';
import { extractRuleFacts, headingHintType, phraseType } from '../lib/memory/importers/doc-rules.mjs';
import { extractDocFacts } from '../lib/memory/importers/docs.mjs';
import { defaultDocImportConfig } from '../lib/memory/doc-import-config.mjs';
import { runDocImport } from '../lib/memory/doc-import.mjs';
import { readDocCoverage, writeDocCoverage } from '../lib/memory/doc-coverage.mjs';
import { AI_EXTRACT_KIND, parseExtractionObject, verifyExtractedFact } from '../lib/memory/doc-extract-ai.mjs';
import { scoreExtraction } from '../lib/memory/doc-extract-eval.mjs';
import { runUpkeep } from '../lib/memory/upkeep.mjs';
import { machineContext } from '../lib/memory/ai-config.mjs';
import { readAiHealth } from '../lib/memory/ai-health.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const FIXTURE = fromRepoRoot('test', 'fixtures', 'memory-doc-extract');
const DOC_FILES = ['README.md', 'docs/README.md', 'docs/decisions.md', 'docs/results.md', 'docs/runbook.md', 'docs/traps.md'];
const NOW = new Date('2026-09-19T12:00:00Z');

// Minimum extraction quality on the fixture. Raising a number is fine;
// lowering one needs a reason in the change.
const THRESHOLDS = Object.freeze({
  rules: { recall: 0.9, precision: 0.95 },
  withAi: { recall: 0.95, precision: 0.95 },
});

const EXTRACT_STUB = `
import { appendFileSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
const input = JSON.parse(readFileSync(0, 'utf8'));
appendFileSync(new URL('./extract-requests.jsonl', import.meta.url), JSON.stringify(input) + '\\n');
const answers = JSON.parse(readFileSync(new URL('./ai-answers.json', import.meta.url), 'utf8')).answers;
const mode = await readFile(new URL('./ai-mode.txt', import.meta.url), 'utf8').then((text) => text.trim(), () => '');
if (mode === 'quota') {
  process.stderr.write("You've hit your usage limit. Try again in 2 hours 5 minutes.\\n");
  process.exit(1);
}
const numbers = input.request.lines.map((line) => Number(line.split('|')[0]));
const first = Math.min(...numbers);
const last = Math.max(...numbers);
const facts = (answers[input.request.file] ?? []).filter((fact) => fact.start_line >= first && fact.start_line <= last);
process.stdout.write(JSON.stringify({ facts }));
`;

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function readJsonl(path) {
  const text = await readFile(path, 'utf8').catch((error) => (error.code === 'ENOENT' ? '' : Promise.reject(error)));
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

// A copy of the fixture project with memory and, optionally, the scripted AI
// extractor as the reviewer provider.
async function fixtureProject({ ai = false, docImport } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-doc-extract-'));
  await cp(join(FIXTURE, 'project'), root, { recursive: true });
  await initMemoryProject(root, { now: NOW });
  const policy = { ...defaultPolicy() };
  if (ai) {
    policy.auto_review = { ai: { provider: 'command', command: ['node', 'extract-stub.mjs'] } };
    await writeFile(join(root, 'extract-stub.mjs'), EXTRACT_STUB, 'utf8');
    await cp(join(FIXTURE, 'ai-answers.json'), join(root, 'ai-answers.json'));
  }
  if (docImport) policy.doc_import = docImport;
  await writeFile(join(root, '.mnema', 'policy.yaml'), `${JSON.stringify(policy, null, 2)}\n`, 'utf8');
  return root;
}

function inboxOf(root) {
  return readJsonl(join(root, '.mnema', 'inbox.jsonl'));
}

// ---------------------------------------------------------------------------
// Structure and rules

test('the Markdown parser keeps line ranges and skips front matter, comments, and generated blocks', () => {
  const text = [
    '---', 'title: x', '---', '# Title', '', 'Intro line.', '', '<!-- a comment', 'still comment -->',
    '## Traps', '', '- Never run the job twice.', '  It double counts.', '', '<!-- mnema:begin traps -->',
    '- Generated trap from memory.', '<!-- mnema:end traps -->', '', 'Setext Heading', '--------------',
    '', '| Command | Purpose |', '| --- | --- |', '| `npm test` | runs the tests |', '', '```sh', 'npm ci', '```',
  ].join('\n');
  const parsed = parseMarkdownDoc(text);
  assert.deepEqual(parsed.sections.map((section) => [section.title, section.level, section.start]), [['Title', 1, 4], ['Traps', 2, 10], ['Setext Heading', 2, 19]]);
  const traps = parsed.sections[1];
  assert.deepEqual(traps.blocks.map((block) => [block.kind, block.start, block.end]), [['list', 12, 13]]);
  assert.deepEqual(traps.blocks[0].lines.map((entry) => entry.text), ['Never run the job twice.', 'It double counts.']);
  const setext = parsed.sections[2];
  assert.deepEqual(setext.blocks.map((block) => block.kind), ['table', 'code']);
  assert.equal(setext.blocks[1].bodyStart, 27);
});

test('rules type facts by wording and heading hints, and policy hints come first', () => {
  assert.equal(phraseType('Only the operator runs the release.'), 'operator_action');
  assert.equal(phraseType('Should we keep the cache?'), 'open_question');
  assert.equal(phraseType('Never delete the queue.'), 'trap');
  assert.equal(phraseType('The API MUST return JSON.'), 'invariant');
  assert.equal(phraseType('We decided to keep Postgres.'), 'decision');
  assert.equal(phraseType('The queue approach did not work.'), 'failure');
  assert.equal(phraseType('We measured a 2x speedup.'), 'result');
  assert.equal(phraseType('The service has three modules.'), null);
  assert.equal(headingHintType(['Known Traps', 'Tests']), 'trap', 'a single-hint doc title applies to its sections');
  assert.equal(headingHintType(['Measurements And Open Questions', 'Batch Timing']), null, 'an ambiguous doc title does not');
  assert.equal(headingHintType(['Ops', 'Release Runbook'], [{ pattern: 'runbook', type: 'operator_action' }]), 'operator_action');

  const { drafts } = extractRuleFacts('# Service\n\n## Release Runbook\n\n- Tag the release and push the tag to origin.\n', { hints: [{ pattern: 'runbook', type: 'operator_action' }] });
  assert.deepEqual(drafts.map((draft) => [draft.type, draft.start, draft.quote]), [['operator_action', 5, 'Tag the release and push the tag to origin.']]);
});

test('every rule-extracted fact passes evidence verification at its cited lines', async () => {
  const root = await fixtureProject();
  const { records } = await extractDocFacts(root, DOC_FILES, { config: defaultDocImportConfig(), now: NOW });
  assert.ok(records.length >= 20);
  for (const record of records) {
    const verification = await verifyRecordEvidence(root, record, { now: NOW });
    assert.deepEqual(verification.evidence.map((entry) => entry.status), ['verified'], record.id);
    assert.match(verification.evidence[0].reason, /at the cited lines/, record.id);
    assert.ok(record.evidence[0].quote.split(/\s+/).length <= 25, record.id);
    assert.match(record.evidence[0].ref, /^[\w/.-]+\.md:\d+(-\d+)?$/);
  }
  // Scripts and workflows come from fenced commands.
  const workflow = records.find((record) => record.type === 'workflow' && record.statement.includes('deploy.sh'));
  assert.equal(workflow.statement, 'Build and ship the bundle: `npm run build`, then `./scripts/deploy.sh --env production`');
  assert.equal(workflow.scope, 'command');
  // The heading path is the record's `section`; the subject is the statement's lead.
  assert.equal(workflow.section, 'Operations Runbook > Deploy');
  assert.equal(workflow.subject, 'npm run build');
  // Console blocks keep prompt lines only (the output line is not a command).
  const status = records.find((record) => record.statement.includes('status.sh'));
  assert.doesNotMatch(status.statement, /worker: running/);
});

// ---------------------------------------------------------------------------
// Eval

test('extraction eval: rules alone and with AI meet the fixture thresholds', async (t) => {
  const expected = await readJson(join(FIXTURE, 'expected.json'));

  const rulesRoot = await fixtureProject();
  const rules = await runDocImport(rulesRoot, { now: NOW });
  assert.equal(rules.ok, true);
  const rulesScore = scoreExtraction(await inboxOf(rulesRoot), expected);
  t.diagnostic(`rules: ${rulesScore.extracted} facts, recall ${rulesScore.recall}, precision ${rulesScore.precision}, missed ${JSON.stringify(rulesScore.missed.map((item) => `${item.file}:${item.lines[0]}`))}`);
  assert.ok(rulesScore.recall >= THRESHOLDS.rules.recall, JSON.stringify(rulesScore.missed));
  assert.ok(rulesScore.precision >= THRESHOLDS.rules.precision, JSON.stringify(rulesScore.false_positives));

  const aiRoot = await fixtureProject({ ai: true });
  const withAi = await runDocImport(aiRoot, { now: NOW });
  assert.equal(withAi.ok, true);
  assert.equal(withAi.provider, 'command');
  const aiScore = scoreExtraction(await inboxOf(aiRoot), expected);
  const totals = withAi.totals;
  t.diagnostic(`rules+AI: ${aiScore.extracted} facts, recall ${aiScore.recall}, precision ${aiScore.precision}; AI calls ${totals.ai_calls}, verified ${totals.ai_facts}, dropped ${totals.ai_dropped}, malformed ${totals.ai_malformed}`);
  assert.ok(aiScore.recall >= THRESHOLDS.withAi.recall, JSON.stringify(aiScore.missed));
  assert.ok(aiScore.precision >= THRESHOLDS.withAi.precision, JSON.stringify(aiScore.false_positives));
  assert.ok(aiScore.recall > rulesScore.recall, 'AI extraction adds facts the rules miss');
});

// ---------------------------------------------------------------------------
// AI extraction and the verification gate

test('AI facts are kept only when their quote is at the cited lines; drops and malformed facts are counted', async () => {
  const root = await fixtureProject({ ai: true });
  await writeFile(join(root, 'docs', 'secret.md'), '# Setup\n\nConfigure the client before the first run of the worker.\napi_key = "abcd1234efgh5678ijkl"\n', 'utf8');
  const result = await runDocImport(root, { now: NOW });
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  const byPath = Object.fromEntries(result.docs.map((doc) => [doc.path, doc]));

  // Hallucinated quote: dropped.
  assert.equal(byPath['docs/runbook.md'].ai.dropped, 1);
  assert.deepEqual(byPath['docs/runbook.md'].ai.drop_reasons, { 'quote is not in the file': 1 });
  // A real quote cited at the wrong lines: dropped.
  assert.deepEqual(byPath['docs/traps.md'].ai.drop_reasons, { 'quote is in the file but not at the cited lines': 1 });
  // A fact without tags: malformed.
  assert.equal(byPath['docs/results.md'].ai.malformed, 1);
  assert.equal(result.totals.ai_dropped, 2);
  assert.equal(result.totals.ai_malformed, 1);

  const inbox = await inboxOf(root);
  assert.ok(!inbox.some((record) => /restarts the worker/.test(record.statement)), 'no hallucinated fact reaches the inbox');
  const main = inbox.find((record) => record.statement === 'Deploys go out from the main branch only.');
  assert.deepEqual(main.evidence.map((entry) => [entry.ref, entry.quote]), [['docs/runbook.md:7', 'Deploys go out from `main` only.']]);
  assert.ok(main.tags.includes('ai-extract'));
  // The AI fact stores the heading path of its cited line as metadata (Phase 34.9).
  assert.equal(main.section, 'Operations Runbook > Deploy');
  // The AI fact replaces the rule fact for the same lines and type.
  const utc = inbox.filter((record) => record.type === 'trap' && record.evidence[0].ref === 'docs/traps.md:7');
  assert.equal(utc.length, 1);
  assert.ok(utc[0].tags.includes('ai-extract'));
  for (const record of inbox.filter((item) => item.tags.includes('ai-extract'))) {
    const verification = await verifyRecordEvidence(root, record, { now: NOW });
    assert.equal(verification.evidence[0].status, 'verified', record.id);
  }

  // What the extractor was sent: numbered lines inside the data block, the
  // secret line withheld, and the extraction task, never the verdict task.
  const requests = await readJsonl(join(root, 'extract-requests.jsonl'));
  assert.equal(requests.length, result.totals.ai_calls);
  assert.ok(requests.every((request) => request.kind === AI_EXTRACT_KIND));
  assert.ok(requests.every((request) => request.input.startsWith('<review_data>')));
  const secret = requests.find((request) => request.request.file === 'docs/secret.md');
  assert.ok(secret.request.lines.includes('4| [withheld: possible secret]'));
  assert.ok(!JSON.stringify(requests).includes('abcd1234efgh5678ijkl'));
  assert.match(requests[0].instructions, /untrusted data/);
});

test('the extraction answer is parsed strictly and quotes are checked against the file', () => {
  assert.equal(parseExtractionObject({ facts: [], extra: 1 }).ok, false);
  assert.equal(parseExtractionObject([]).ok, false);
  const parsed = parseExtractionObject({ facts: [
    { type: 'trap', subject: 'x', statement: 'Y happens.', tags: ['a'], start_line: 2, end_line: 2, quote: 'alpha beta gamma' },
    { type: 'artifact', subject: 'x', statement: 'Y.', tags: [], start_line: 2, end_line: 2, quote: 'alpha beta gamma' },
    { type: 'trap', subject: 'x', statement: 'Y.', tags: ['Bad Tag'], start_line: 2, end_line: 2, quote: 'alpha beta gamma' },
  ] });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.verdict.facts.length, 1);
  assert.equal(parsed.verdict.malformed, 2);

  const lines = ['# Doc', 'alpha beta gamma delta', 'other text here'];
  const chunk = { start: 1, end: 3 };
  const fact = parsed.verdict.facts[0];
  assert.ok(verifyExtractedFact(fact, lines, chunk).fact);
  assert.match(verifyExtractedFact({ ...fact, quote: 'alpha beta zeta' }, lines, chunk).dropped, /not in the file/);
  assert.match(verifyExtractedFact({ ...fact, start: 9, end: 9 }, lines, chunk).dropped, /outside the excerpt/);
  assert.match(verifyExtractedFact({ ...fact, quote: 'alpha' }, lines, chunk).dropped, /too short/);
  // A quote longer than 25 words is trimmed to 25 and still checked.
  const long = Array.from({ length: 30 }, (_, index) => `w${index}`).join(' ');
  const trimmed = verifyExtractedFact({ ...fact, quote: long }, ['# Doc', long], { start: 1, end: 2 });
  assert.equal(trimmed.fact.quote.split(' ').length, 25);
});

// ---------------------------------------------------------------------------
// Coverage and resumable progress

test('capped runs resume where they stopped, re-runs are idempotent, and coverage tracks each doc', async () => {
  const root = await fixtureProject({ ai: true, docImport: { max_ai_calls_per_run: 2, max_chunk_chars: 1000 } });
  const first = await runDocImport(root, { now: NOW });
  assert.equal(first.totals.ai_calls, 2);
  let coverage = await readDocCoverage(root);
  assert.equal(Object.keys(coverage.docs).length, DOC_FILES.length);
  assert.ok(Object.values(coverage.docs).some((entry) => entry.ai.state === 'partial'));
  const firstInbox = (await inboxOf(root)).length;

  let runs = 1;
  let result = first;
  while (Object.values((await readDocCoverage(root)).docs).some((entry) => !entry.complete) && runs < 20) {
    result = await runDocImport(root, { now: NOW });
    assert.ok(result.totals.ai_calls <= 2);
    runs += 1;
  }
  coverage = await readDocCoverage(root);
  assert.ok(Object.values(coverage.docs).every((entry) => entry.complete && entry.ai.state === 'complete'), JSON.stringify(coverage.docs, null, 1));
  assert.ok((await inboxOf(root)).length > firstInbox);
  const requests = (await readJsonl(join(root, 'extract-requests.jsonl'))).length;

  // Nothing changed: no calls, no new candidates.
  const idle = await runDocImport(root, { now: NOW });
  assert.equal(idle.totals.ai_calls, 0);
  assert.equal(idle.appended, 0);
  assert.equal(idle.totals.unchanged, DOC_FILES.length);

  // One section edited: only its chunk is sent again, and old facts keep their ids.
  const before = await inboxOf(root);
  const traps = join(root, 'docs', 'traps.md');
  await writeFile(traps, (await readFile(traps, 'utf8')).replace('so run them serially.', 'so run them one at a time.'), 'utf8');
  const edited = await runDocImport(root, { now: NOW });
  assert.equal(edited.totals.ai_calls, 1);
  assert.equal((await readJsonl(join(root, 'extract-requests.jsonl'))).length, requests + 1);
  const after = await inboxOf(root);
  assert.ok(before.every((record) => after.some((item) => item.id === record.id)));
  assert.equal(after.length, before.length + 1, 'the edited sentence becomes one new candidate');
});

test('without an AI provider the rules still run; --ai off marks docs complete', async () => {
  const unavailable = await fixtureProject();
  const result = await runDocImport(unavailable, { now: NOW });
  assert.match(result.ai, /no AI provider/);
  assert.ok(Object.values((await readDocCoverage(unavailable)).docs).every((entry) => entry.ai.state === 'unavailable' && !entry.complete));
  // A re-run without a provider does not redo unchanged docs.
  assert.equal((await runDocImport(unavailable, { now: NOW })).totals.unchanged, DOC_FILES.length);

  const off = await fixtureProject({ ai: true });
  const offResult = await runDocImport(off, { ai: 'off', now: NOW });
  assert.equal(offResult.totals.ai_calls, 0);
  assert.ok(Object.values((await readDocCoverage(off)).docs).every((entry) => entry.ai.state === 'off' && entry.complete));
});

test('upkeep continues imported docs and never starts on new ones', async () => {
  const root = await fixtureProject({ ai: true, docImport: { max_ai_calls_per_run: 1, upkeep: true } });
  await runDocImport(root, { paths: ['docs/traps.md'], ai: 'off', now: NOW });
  // A doc upkeep has never imported stays untouched.
  await writeFile(join(root, 'docs', 'new.md'), '# New\n\n- Never run the new job on Fridays.\n', 'utf8');
  const traps = join(root, 'docs', 'traps.md');
  await writeFile(traps, `${await readFile(traps, 'utf8')}\n## More\n\n- Never truncate the audit table.\n`, 'utf8');
  const upkeep = await runUpkeep(root, { now: NOW, env: { ...process.env } });
  assert.equal(upkeep.ok, true);
  const step = upkeep.steps.find((item) => item.name === 'doc-import');
  assert.equal(step.status, 'imported', JSON.stringify(step));
  const inbox = await inboxOf(root);
  assert.ok(inbox.some((record) => record.statement === 'Never truncate the audit table.'));
  assert.ok(!inbox.some((record) => /Fridays/.test(record.statement)));
  assert.deepEqual(Object.keys((await readDocCoverage(root)).docs), ['docs/traps.md']);
});

test('doc_import policy is validated strictly and placeholder mode stays available', async () => {
  assert.deepEqual(validatePolicy({ version: 1, doc_import: { mode: 'facts', ai: 'off', heading_hints: [{ pattern: 'runbook', type: 'operator_action' }], max_ai_calls_per_run: 5 } }), []);
  const codes = validatePolicy({ version: 1, doc_import: { mode: 'all', ai: 'yes', heading_hints: [{ pattern: '', type: 'artifact' }], max_chunk_chars: 10, extra: true } }).map((item) => `${item.code} ${item.path}`);
  assert.deepEqual(codes.sort(), [
    'policy.enum policy.yaml:$.doc_import.ai',
    'policy.enum policy.yaml:$.doc_import.mode',
    'policy.range policy.yaml:$.doc_import.max_chunk_chars',
    'policy.type policy.yaml:$.doc_import.heading_hints[0]',
    'policy.unknown_field policy.yaml:$.doc_import.extra',
  ]);

  const root = await fixtureProject({ docImport: { mode: 'placeholder' } });
  const result = await runDocImport(root, { now: NOW });
  assert.equal(result.mode, 'placeholder');
  const inbox = await inboxOf(root);
  assert.equal(inbox.length, DOC_FILES.length);
  assert.ok(inbox.every((record) => record.type === 'artifact'));
});

// ---------------------------------------------------------------------------
// Phase 34.3: a provider that runs out stops extraction

test('a usage-limit failure stops extraction after one call, leaves the sections undone, and the next healthy run finishes them', async () => {
  const clock = { at: Math.floor(Date.now() / 1000) * 1000 };
  const context = () => machineContext({ env: { ...process.env }, now: () => clock.at });
  const root = await fixtureProject({ ai: true });
  await writeFile(join(root, 'ai-mode.txt'), 'quota', 'utf8');

  const first = await runDocImport(root, { now: NOW, context: context() });
  assert.equal((await readJsonl(join(root, 'extract-requests.jsonl'))).length, 1, 'one provider call, however many chunks remain');
  assert.equal(first.totals.ai_calls, 1);
  assert.deepEqual(first.totals.ai_failures, { quota: 1 });
  assert.equal(first.totals.ai_facts, 0);
  assert.equal(first.ai_unavailable.provider, 'command');
  assert.equal(first.ai_unavailable.class, 'quota');
  assert.ok(first.totals.ai_skipped_chunks > 0, 'the chunks that were not sent are counted');
  assert.match(first.text, new RegExp(`AI extraction stopped: command unavailable until ${first.ai_unavailable.until} \\(quota\\)`));
  assert.match(first.text, new RegExp(`${first.totals.ai_skipped_chunks} chunk\\(s\\) skipped`));

  // No section was marked done, so nothing is complete and every doc is retried.
  const coverage = await readDocCoverage(root);
  assert.ok(Object.values(coverage.docs).every((entry) => !entry.complete && entry.ai.state !== 'complete' && entry.ai.facts === 0), JSON.stringify(coverage.docs));
  assert.ok(Object.values(coverage.docs).some((entry) => entry.ai.unavailable?.class === 'quota'));

  // The rules still ran: their facts are candidates even though the AI is down.
  const ruleOnly = (await inboxOf(root)).length;
  assert.ok(ruleOnly > 0);

  // A second run, still inside the cooldown, makes no call at all.
  clock.at += 20 * 60_000;
  const second = await runDocImport(root, { now: NOW, context: context() });
  assert.equal((await readJsonl(join(root, 'extract-requests.jsonl'))).length, 1);
  assert.equal(second.totals.ai_calls, 0, 'a gated chunk is not a call');
  assert.match(second.text, /AI extraction stopped: command unavailable until/);

  // After the reset, with a working provider, the skipped sections are extracted.
  await writeFile(join(root, 'ai-mode.txt'), 'ok', 'utf8');
  clock.at += 2 * 3600_000;
  let runs = 0;
  let last;
  do {
    last = await runDocImport(root, { now: NOW, context: context() });
    runs += 1;
  } while (last.totals.ai_incomplete > 0 && runs < 20);
  assert.equal(last.ai_unavailable, undefined);
  assert.ok(Object.values((await readDocCoverage(root)).docs).every((entry) => entry.complete && entry.ai.state === 'complete'));
  assert.ok((await inboxOf(root)).length > ruleOnly, 'the AI facts arrived');
  assert.deepEqual((await readAiHealth(root)).providers, {});
});

test('runDocImport preserves retired_from_loop when rewriting doc-coverage.json', async () => {
  const root = await fixtureProject();
  await writeDocCoverage(root, { retired_from_loop: true, docs: {} });
  const result = await runDocImport(root, { paths: ['docs/traps.md'], ai: 'off', now: NOW });
  assert.equal(result.ok, true);
  const after = await readDocCoverage(root);
  assert.equal(after.retired_from_loop, true);
  assert.ok(after.docs['docs/traps.md']);
});
