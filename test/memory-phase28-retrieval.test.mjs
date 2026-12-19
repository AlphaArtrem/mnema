// Phase 28: retrieval ranking, accepted-vs-accepted disputes, briefing
// selection, doc-import path safety, the retired-tool signal, and the
// escalation retry loop.
//
// Six defects from the second independent verification of the pilot, each
// with its own fixture:
//
//   D1 the lexical scorer had no inverse document frequency and no length
//      normalisation, so eight facts memory already held as accepted records
//      stopped ranking for natural phrasing as the ledger grew;
//   D2 the scripts importer marked a script retired whenever the words
//      "retired" or "legacy" appeared anywhere in the file, which caught
//      thirteen current, load-bearing tools;
//   D3 two accepted records gave the same live quantity two different values
//      with nothing marking either;
//   D4 the briefing showed no live state, no standing operator boundary, and
//      a trap that was a SQL date filter;
//   D5 `review auto --retry-escalated` re-queued the same head of the list
//      forever;
//   D6 `import docs` with no paths walked other sessions' git worktrees.
//
// Hermetic: discovery off, temp projects only, no network, no model.
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { rankLexical, tokenize, queryTerms } from '../lib/memory/lexical.mjs';
import { searchMemory, bootMemory } from '../lib/memory/operations.mjs';
import {
  annotateDisputes,
  disputedRecords,
  explainBootSelection,
  findDisputedFacts,
  preferCurrentOfDisputed,
  quantityClaims,
  recordLine,
} from '../lib/memory/projections.mjs';
import { isRetiredTool } from '../lib/memory/schema.mjs';
import { isImportedScriptInventory } from '../lib/memory/auto-review-config.mjs';
import { importScriptCandidates, retirementDeclaration } from '../lib/memory/importers/scripts.mjs';
import { selectDocFiles } from '../lib/memory/doc-scan.mjs';
import { runDocImport } from '../lib/memory/doc-import.mjs';
import { isRetryableEscalation, MAX_ESCALATION_RETRIES } from '../lib/memory/auto-review.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const T0 = '2026-09-01T10:00:00Z';
const DAY = (day) => `2026-09-${String(day).padStart(2, '0')}T10:00:00Z`;
const evalDir = join(import.meta.dirname, 'fixtures', 'evals', 'expected');
const fixtureDir = join(import.meta.dirname, 'fixtures', 'evals', 'fixtures');

function accepted(id, overrides = {}) {
  return {
    schema_version: 'project-memory.event.v1',
    id,
    type: 'invariant',
    scope: 'project',
    subject: id.replace(/^mem_/, '').replace(/_/g, ' '),
    statement: `Statement for ${id}.`,
    status: 'accepted',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'docs/notes.md:1', quote: 'cited text', observed_at: T0 }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 },
    tags: [],
    created_by: 'agent',
    created_at: T0,
    ...overrides,
  };
}

function toJsonl(records) {
  return records.length === 0 ? '' : `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

async function fixtureProject(records = [], { policy = { version: 1 }, inbox = [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-p28-'));
  await initMemoryProject(root);
  await writeFile(join(root, '.mnema', 'events.jsonl'), toJsonl(records), 'utf8');
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), toJsonl(inbox), 'utf8');
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify(policy), 'utf8');
  return root;
}

// ---------------------------------------------------------------------------
// D1: ranking

test('D1: tokenization splits identifiers and folds word forms, and stopwords carry no weight', () => {
  // The stem of each camelCase atom, beside the whole identifier. The stems
  // are the shared ones (embeddings.mjs re-exports them), so a query and a
  // record fold the same way even where a stem is not a word ("daily" -> "dai").
  assert.deepEqual(tokenize('dailyTipCeilingSol'), ['dailytipceilingsol', 'dai', 'tip', 'ceil', 'sol']);
  // The whole word survives beside its parts, so a path is searchable as itself.
  assert.ok(tokenize('realised-round-trips.mjs').includes('realised-round-trips.mj'));
  for (const part of ['realis', 'round', 'trip', 'mjs']) assert.ok(tokenize('realised-round-trips.mjs').includes(part), part);
  // A possessive folds into the plain word instead of leaving a one-letter token.
  assert.deepEqual(tokenize("a wallet's cap"), tokenize('a wallets cap'));
  assert.equal(tokenize("a wallet's cap").includes('s'), false);
  // A question's function words are dropped when anything else remains.
  assert.deepEqual(queryTerms('What is the live value of dailyTipCeilingSol?').terms,
    ['live', 'valu', 'dailytipceilingsol', 'dai', 'tip', 'ceil', 'sol']);
  // A query of nothing but stopwords still has terms rather than none.
  assert.ok(queryTerms('what is it').terms.length > 0);
});

test('D1: a short precise fact outranks long records that only share common words', () => {
  // The shape that broke on the pilot: one record answers the question, and
  // many long records repeat the question's ordinary words and answer nothing.
  const target = accepted('mem_target', {
    subject: 'daily tip ceiling',
    statement: 'dailyTipCeilingSol is 2.0 and refuses every buy once reached; sells are never gated.',
  });
  const noise = Array.from({ length: 40 }, (_, index) => accepted(`mem_noise_${index}`, {
    subject: `review note ${index}`,
    statement: 'What the value is and what it does and what is live and what it blocks, with the daily review of every buy and sell, is described at length here without naming any setting.',
  }));

  const ranked = rankLexical([...noise, target], 'What is dailyTipCeilingSol, what does it block, and what is the live value?');
  assert.equal(ranked[0].record.id, 'mem_target');
});

test('D1: a retired record is returned as a warning but never above the current tool', () => {
  const current = accepted('mem_current', {
    type: 'script',
    scope: 'command',
    subject: 'migration runner',
    statement: 'Run `node scripts/migrate.mjs --plan` before applying schema migrations.',
  });
  const old = accepted('mem_old', {
    type: 'script',
    scope: 'command',
    status: 'retired',
    subject: 'legacy migration script',
    statement: 'scripts/old-migrate.sh applied schema migrations without a plan and is retired.',
  });
  const ranked = rankLexical([old, current], 'migrating the schema');
  assert.deepEqual(ranked.map((match) => match.record.id), ['mem_current', 'mem_old']);
});

test('D1: the large corpus eval meets its recorded numbers', async () => {
  const spec = JSON.parse(await readFile(join(evalDir, 'retrieval-eval-large.json'), 'utf8'));
  const records = (await readFile(join(fixtureDir, spec.corpus), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(records.length >= 300, 'the corpus is meant to be large enough for ranking to matter');
  const root = await fixtureProject(records);

  let recall = 0;
  let reciprocal = 0;
  const misses = [];
  for (const query of spec.queries) {
    const search = await searchMemory(root, query.query, { adapters: spec.configurations.baseline, limit: spec.limit });
    assert.equal(search.ok, true, query.id);
    const ids = search.records.map((record) => record.id);
    const rank = ids.findIndex((id) => query.relevant.includes(id));
    if (rank !== 0) misses.push(`${query.id} rank ${rank + 1}`);
    recall += rank >= 0 && rank < spec.k ? 1 : 0;
    reciprocal += rank === -1 ? 0 : 1 / (rank + 1);
  }
  const measured = {
    recall_at_k: Number((recall / spec.queries.length).toFixed(4)),
    mrr: Number((reciprocal / spec.queries.length).toFixed(4)),
  };
  assert.deepEqual(measured, spec.measured.baseline, `update "measured" in retrieval-eval-large.json if this is intended (${misses.join(', ')})`);
  assert.ok(measured.recall_at_k >= spec.minimums.baseline.recall_at_k && measured.mrr >= spec.minimums.baseline.mrr);
});

// ---------------------------------------------------------------------------
// D2: the retired-tool signal

test('D2: a script is retired only when its own header says so', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-p28-scripts-'));
  await mkdir(join(root, 'scripts'), { recursive: true });
  // Talks about retiring things; is not retired.
  await writeFile(join(root, 'scripts', 'retire-wallet.sh'), [
    '#!/usr/bin/env bash',
    '# Retire a source account: close its positions and remove it from the roster.',
    'echo "legacy accounts are deprecated by this script"',
    '',
  ].join('\n'), 'utf8');
  // Declares itself retired, in its header.
  await writeFile(join(root, 'scripts', 'old-export.mjs'), [
    '// DEPRECATED: superseded by scripts/export.mjs on 2026-08-01.',
    'export const run = () => {};',
    '',
  ].join('\n'), 'utf8');
  // A comment about retirement below the code cannot retire the file.
  await writeFile(join(root, 'scripts', 'audit.mjs'), [
    '// Audit the roster and print what changed.',
    'export const run = () => {};',
    '// Deprecated: the old audit format, kept for reference.',
    '',
  ].join('\n'), 'utf8');

  const records = await importScriptCandidates(root, ['scripts']);
  const byPath = new Map(records.map((record) => [record.evidence[0].ref, record]));

  const keeps = byPath.get('scripts/retire-wallet.sh');
  assert.equal(isRetiredTool(keeps), false);
  assert.equal(keeps.retired, undefined);
  assert.equal(isImportedScriptInventory(keeps), true, 'a current tool must reach the free review path');

  const retired = byPath.get('scripts/old-export.mjs');
  assert.equal(retired.retired, true);
  assert.equal(isRetiredTool(retired), true);
  assert.equal(isImportedScriptInventory(retired), false);
  // The declaration it acted on is quoted, so the claim is checkable.
  assert.match(retired.statement, /DEPRECATED: superseded by/);
  assert.match(retired.evidence[0].quote, /DEPRECATED: superseded by/);

  assert.equal(isRetiredTool(byPath.get('scripts/audit.mjs')), false);
  assert.equal(retirementDeclaration('// Audit the roster.\nconst x = 1;\n// Retired: no.\n'), null);
});

test('D2: a record tagged retired-tool by hand still counts as retired', () => {
  assert.equal(isRetiredTool(accepted('mem_tagged', { type: 'script', tags: ['retired-tool'] })), true);
  assert.equal(isRetiredTool(accepted('mem_plain', { type: 'script' })), false);
});

// ---------------------------------------------------------------------------
// D3: accepted records that disagree

const DISPUTED_NEW = accepted('mem_alloc_new', {
  // Phase 36.4: records with no section need three shared subject words.
  subject: 'collector alpha allocation configuration',
  statement: 'Collector alpha runs with a 0.30 batch size, a 0.90 host cap, and follow-on reads only.',
  valid_from: DAY(20),
  created_at: DAY(20),
});
const DISPUTED_OLD = accepted('mem_alloc_old', {
  type: 'decision',
  subject: 'collector alpha configuration',
  statement: 'Collector alpha is live with follow-on reads only and a 0.02 batch size.',
  valid_from: DAY(6),
  created_at: DAY(6),
});

test('D3: two accepted records giving one quantity two values are found and labelled', () => {
  const disputes = findDisputedFacts([DISPUTED_NEW, DISPUTED_OLD]);
  assert.equal(disputes.length, 1);
  assert.match(disputes[0].detail, /batch is 0\.02 in `mem_alloc_old` and 0\.30 in `mem_alloc_new`|batch is 0\.30 in `mem_alloc_new` and 0\.02 in `mem_alloc_old`/);
  assert.deepEqual(disputes[0].records.map((record) => record.id).sort(), ['mem_alloc_new', 'mem_alloc_old']);

  const labelled = annotateDisputes([DISPUTED_NEW, DISPUTED_OLD]);
  for (const record of labelled) {
    assert.ok(record.disputed, record.id);
    assert.match(recordLine(record), /DISPUTED \(two current records disagree: mem_alloc_\w+ on batch; check which is current before acting\)/);
  }
});

test('D3: the newer record is read first and the older one is never dropped', () => {
  const labelled = annotateDisputes([DISPUTED_OLD, DISPUTED_NEW]);
  const ordered = preferCurrentOfDisputed(labelled);
  assert.deepEqual(ordered.map((record) => record.id), ['mem_alloc_new', 'mem_alloc_old']);
  assert.equal(ordered.length, labelled.length, 'nothing is hidden by preferring one side');
});

test('D3: a record describing the change disputes neither side, and siblings of one table do not dispute', () => {
  const change = accepted('mem_alloc_change', {
    type: 'decision',
    subject: 'collector alpha promotion',
    statement: 'Collector alpha batch size was promoted from 0.02 to 0.30 and the host cap from 0.2 to 0.90.',
    valid_from: DAY(20),
  });
  const withChange = findDisputedFacts([DISPUTED_NEW, DISPUTED_OLD, change]);
  assert.equal(withChange.some((dispute) => dispute.records.some((record) => record.id === 'mem_alloc_change')), false);

  const rowA = accepted('mem_row_a', { subject: '3. release history — newest first: 2026-09-18', statement: 'when: 2026-09-18; what changed: batch size 0.50 to 0.30.' });
  const rowB = accepted('mem_row_b', { subject: '3. release history — newest first: 2026-09-12', statement: 'when: 2026-09-12; what changed: batch size 0.75 to 0.50.' });
  assert.deepEqual(findDisputedFacts([rowA, rowB]), []);
});

test('D3: quantity claims ignore dates and read thousands separators as one number', () => {
  const claims = quantityClaims('The limit is 52,002 rows since 2026-09-20T22:44:25Z at 10:15.');
  assert.ok(claims.values.has('52002'));
  assert.equal([...claims.values].some((value) => value.startsWith('2026')), false);
  assert.ok(claims.labels.get('limit')?.has('52002'));
});

test('D3: doctor and the disputed map agree, and an unrelated pair is not a dispute', () => {
  const unrelated = accepted('mem_other', { subject: 'index size', statement: 'The index holds 41 gigabytes after compaction.' });
  assert.equal(disputedRecords([DISPUTED_NEW, unrelated]).size, 0);
  assert.equal(disputedRecords([DISPUTED_NEW, DISPUTED_OLD]).size, 2);
});

// ---------------------------------------------------------------------------
// D4: what the briefing picks, and why

// Keep the fixture's expiry and query range in the future on every run.
const BRIEFING_AS_OF = new Date('2026-09-21T00:00:00Z');

function briefingMemory() {
  return [
    // A retention setting whose only date is in the future. It used to lead
    // Current State because the scan read the expiry as its freshness.
    accepted('mem_retention', {
      type: 'decision',
      subject: 'observation retention period',
      statement: 'Observation retention is set to 90 days, expiring 2026-12-19, to keep real history.',
      valid_from: DAY(4),
      created_at: DAY(4),
      evidence: [{ kind: 'file', ref: 'docs/notes.md:20', quote: 'retention', observed_at: DAY(4) }],
    }),
    accepted('mem_live_roster', {
      type: 'result',
      subject: 'live collector roster',
      statement: 'Three collectors are running live against the primary queue since 2026-09-18, with a per-host cap of 2.',
      valid_from: DAY(18),
      created_at: DAY(18),
      evidence: [{ kind: 'file', ref: 'docs/status.md:4', quote: 'roster', observed_at: DAY(18) }],
    }),
    // A one-off task whose text contains "never", next to the standing rule.
    accepted('mem_task', {
      type: 'operator_action',
      subject: 'deploy the specs script',
      statement: 'Run `./scripts/deploy-specs.sh` as a dry run, then with `--apply`. It changes nothing by itself and never stops the service.',
      valid_from: DAY(19),
      created_at: DAY(19),
      evidence: [{ kind: 'file', ref: 'docs/handoff-next-session.md:191', quote: 'deploy', observed_at: DAY(19) }],
    }),
    accepted('mem_boundary', {
      type: 'operator_action',
      subject: 'who presses send',
      statement: 'Every `--send`, every `--apply`, and every service start is the operator\'s, never an agent\'s.',
      valid_from: DAY(2),
      created_at: DAY(2),
      evidence: [{ kind: 'file', ref: 'docs/rules.md:4', quote: 'send', observed_at: DAY(2) }],
    }),
    // A query filter whose range bound is in the future.
    accepted('mem_filter', {
      type: 'trap',
      subject: 'date filter for corrupt rows',
      statement: "Filter every query with observed_at BETWEEN '2026-01-01' AND '2027-01-01'; corrupt rows break MIN and MAX silently.",
      valid_from: DAY(3),
      created_at: DAY(3),
      evidence: [{ kind: 'file', ref: 'docs/queries.md:453', quote: 'filter', observed_at: DAY(3) }],
    }),
    accepted('mem_trap_live', {
      type: 'trap',
      subject: 'restarting the live service',
      statement: 'Never restart the live service with `pkill`; it leaves the lock file behind and the next start silently does nothing.',
      valid_from: DAY(17),
      created_at: DAY(17),
      evidence: [{ kind: 'file', ref: 'docs/traps.md:12', quote: 'restart', observed_at: DAY(17) }],
    }),
    // A handoff fact whose subject says nothing about handoff.
    accepted('mem_handoff', {
      type: 'invariant',
      subject: 'daily loss limit',
      statement: 'The daily loss limit of 6 is book-wide and gross, and applies from 2026-09-19.',
      valid_from: DAY(19),
      created_at: DAY(19),
      evidence: [{ kind: 'file', ref: 'docs/handoff-next-session.md:234', quote: 'limit', observed_at: DAY(19) }],
    }),
  ];
}

test('D4: a date in the future is not freshness, so the briefing leads with live state and a real trap', async () => {
  const root = await fixtureProject(briefingMemory());
  const boot = await bootMemory(root, { budget: 4000, now: BRIEFING_AS_OF });
  assert.equal(boot.ok, true);

  const section = (title) => boot.text.split(`## ${title}`)[1]?.split('\n##')[0] ?? '';
  const leads = (text, first, second) => text.indexOf(first) >= 0 && (text.indexOf(second) === -1 || text.indexOf(first) < text.indexOf(second));
  // A retention setting expiring in December is not the newest thing memory
  // knows, and a query filter bounded at 2027-01-01 is not the newest trap.
  assert.ok(leads(section('Current State (what is live or configured now)'), 'mem_live_roster', 'mem_retention'));
  assert.ok(leads(section('Traps (known ways this project bites)'), 'mem_trap_live', 'mem_filter'));

  // With room for one record per section, the future-dated pair drops out.
  const tight = await bootMemory(root, { budget: 1500, now: BRIEFING_AS_OF });
  assert.match(tight.text, /mem_live_roster/);
  assert.match(tight.text, /mem_trap_live/);
  assert.equal(tight.text.includes('mem_retention'), false);
  assert.equal(tight.text.includes('mem_filter'), false);
});

test('D4: the standing operator boundary comes before a one-off task that merely says "never"', async () => {
  const root = await fixtureProject(briefingMemory());
  const boot = await bootMemory(root, { budget: 4000, now: BRIEFING_AS_OF });
  const boundary = boot.text.split('## Operator Boundary (the operator does this, not you)')[1].split('\n##')[0];
  assert.match(boundary, /mem_boundary/);
  assert.equal(boundary.indexOf('mem_task') === -1 || boundary.indexOf('mem_boundary') < boundary.indexOf('mem_task'), true);
});

test('D4: a fact from a handoff document reaches the handoff section without saying so in its subject', async () => {
  const root = await fixtureProject(briefingMemory());
  const boot = await bootMemory(root, { budget: 4000, now: BRIEFING_AS_OF });
  const handoff = boot.text.split('## Handoff And Next Steps (what changed recently)')[1].split('\n##')[0];
  assert.match(handoff, /mem_handoff/);
});

test('D4: boot --explain says what each section chose and what it nearly chose', async () => {
  const root = await fixtureProject(briefingMemory());
  const boot = await bootMemory(root, { budget: 1500, explain: true, now: BRIEFING_AS_OF });
  assert.match(boot.text, /## Briefing selection/);
  assert.match(boot.text, /Current State \(what is live or configured now\)\n\n\d+ candidate\(s\), \d+ shown\./);
  assert.match(boot.text, /mem_boundary chosen: newest date it is about 2026-09-02, severe wording, standing boundary/);
  // The runner-up says what a section nearly chose, which is what makes a
  // wrong pick diagnosable without reading the ranking code.
  assert.match(boot.text, /next in line mem_retention: newest date it is about 2026-09-04/);
  assert.match(boot.text, /next in line mem_filter/);
  // And an empty section says why it is empty.
  assert.match(boot.text, /Invariants \(rules that must keep holding\)\n\n0 candidate\(s\), 0 shown\.\nEmpty: no current accepted record belongs to this section\./);

  const explain = explainBootSelection(briefingMemory(), { budget: 4000, now: BRIEFING_AS_OF });
  assert.equal(explain.eligible, 7);
  const state = explain.sections.find((section) => section.title.startsWith('Current State'));
  assert.equal(state.records[0].id, 'mem_live_roster');
  assert.equal(state.records[0].recency_day, '2026-09-18');
  // Without a task there is no retrieval to explain, so nothing claims there is.
  assert.equal(boot.text.includes('## Retrieval'), false);
});

// ---------------------------------------------------------------------------
// D5: the escalation retry loop

function escalated(id, { retry } = {}) {
  return {
    ...accepted(id, { status: 'candidate', created_by: 'importer' }),
    review: {
      state: 'needs-human',
      reviewed_by: 'auto',
      reviewed_at: T0,
      auto_review: {
        decision: 'escalate',
        tier: 'high',
        reason: 'no evidence entry could be machine-verified',
        stages: [{ stage: 'evidence', status: 'escalate', detail: 'unverifiable' }],
        model: null,
        ai: null,
        input_hash: `sha256:${'a'.repeat(64)}`,
        ...(retry ? { retry } : {}),
      },
    },
  };
}

test('D5: an escalation is retried once per input hash, not forever', () => {
  assert.equal(isRetryableEscalation(escalated('mem_first')), true);
  assert.equal(isRetryableEscalation(escalated('mem_again', { retry: MAX_ESCALATION_RETRIES })), false);
  // A duplicate or schema escalation is a question for a human, never retried.
  const duplicate = escalated('mem_dup');
  duplicate.review.auto_review.stages = [{ stage: 'duplicates', status: 'escalate', detail: 'conflicts with an accepted record' }];
  assert.equal(isRetryableEscalation(duplicate), false);
});

test('D5: the retry count is a valid stored field and a zero count is never written', async () => {
  const { validateMemoryRecord } = await import('../lib/memory/validate.mjs');
  assert.deepEqual(validateMemoryRecord(escalated('mem_ok', { retry: 1 })), []);
  const bad = escalated('mem_bad');
  bad.review.auto_review.retry = 0;
  assert.equal(validateMemoryRecord(bad).some((issue) => issue.path.endsWith('retry')), true);
});

// ---------------------------------------------------------------------------
// D6: which docs an import reads

const DOC_EXTENSIONS = new Set(['.md', '.mdx', '.markdown', '.txt']);

async function docTree() {
  const root = await mkdtemp(join(tmpdir(), 'mnema-p28-docs-'));
  const write = async (path, body) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), body, 'utf8');
  };
  await write('README.md', '# Project\n');
  await write('docs/runbook.md', '# Runbook\n');
  await write('docs/deep/notes.md', '# Notes\n');
  await write('notes-elsewhere.md', '# Loose note\n');
  // Another session's worktree: a whole second checkout of the same docs.
  await write('.claude/worktrees/agent-1/docs/runbook.md', '# Runbook (stale copy)\n');
  await mkdir(join(root, '.claude', 'worktrees', 'agent-1', '.git'), { recursive: true });
  // A sibling checkout that is not under a tool directory.
  await write('vendored/other-repo/docs/runbook.md', '# Someone else\n');
  await mkdir(join(root, 'vendored', 'other-repo', '.git'), { recursive: true });
  await write('outputs/box-archive-2026-09-01/docs/runbook.md', '# Frozen copy\n');
  await write('node_modules/pkg/README.md', '# Dependency\n');
  return root;
}

test('D6: with no paths the import reads the tracked doc set and no nested checkout', async () => {
  const root = await docTree();
  const chosen = await selectDocFiles(root, { extensions: DOC_EXTENSIONS, globs: ['docs/**'], covered: new Set(), maxNewDocs: 50 });
  assert.equal(chosen.ok, true);
  assert.deepEqual(chosen.files, ['README.md', 'docs/deep/notes.md', 'docs/runbook.md']);
  assert.equal(chosen.new_docs, 3);
  for (const skipped of ['.claude', 'node_modules', 'outputs', 'vendored/other-repo']) {
    assert.ok(chosen.skipped_dirs.includes(skipped), `${skipped} should not be entered`);
  }
  // A doc outside the tracked set is counted, not silently ignored.
  assert.equal(chosen.excluded.not_tracked, 1);
});

test('D6: include and exclude globs narrow the set, and a named file is always read', async () => {
  const root = await docTree();
  const included = await selectDocFiles(root, { extensions: DOC_EXTENSIONS, globs: ['docs/**'], include: ['docs/deep/**'] });
  assert.deepEqual(included.files, ['docs/deep/notes.md']);

  const excluded = await selectDocFiles(root, { extensions: DOC_EXTENSIONS, globs: ['docs/**'], exclude: ['docs/deep/**'] });
  assert.deepEqual(excluded.files, ['README.md', 'docs/runbook.md']);

  // Naming a path explicitly reads it even where the default walk would not
  // go: the caller said which tree they mean.
  const named = await selectDocFiles(root, { extensions: DOC_EXTENSIONS, paths: ['outputs/box-archive-2026-09-01/docs/runbook.md'] });
  assert.deepEqual(named.files, ['outputs/box-archive-2026-09-01/docs/runbook.md']);
  const namedDir = await selectDocFiles(root, { extensions: DOC_EXTENSIONS, paths: ['outputs'] });
  assert.deepEqual(namedDir.files, ['outputs/box-archive-2026-09-01/docs/runbook.md']);
  // The skip rules still apply below a named directory, so naming the root
  // never reaches another session's checkout.
  const namedRoot = await selectDocFiles(root, { extensions: DOC_EXTENSIONS, paths: ['.'] });
  assert.equal(namedRoot.files.some((path) => path.startsWith('.claude/') || path.startsWith('vendored/')), false);
  assert.ok(namedRoot.files.includes('notes-elsewhere.md'), 'an explicit path is not narrowed to the tracked doc set');
});

test('D6: a run over the new-doc cap stops with an error that names the cap and the docs', async () => {
  const root = await docTree();
  const capped = await selectDocFiles(root, { extensions: DOC_EXTENSIONS, globs: ['docs/**'], covered: new Set(), maxNewDocs: 2 });
  assert.equal(capped.ok, false);
  assert.equal(capped.diagnostics[0].code, 'docs.too_many_new');
  assert.match(capped.diagnostics[0].message, /3 doc\(s\) memory has never seen, over the 2 allowed by doc_import\.max_new_docs/);
  assert.match(capped.diagnostics[0].message, /README\.md/);
});

test('D6: a dry run lists exactly which files it would import', async () => {
  const root = await docTree();
  await initMemoryProject(root);
  await writeFile(join(root, '.mnema', 'policy.yaml'),
    JSON.stringify({ version: 1, context: { human_docs: ['docs/**'] }, doc_import: { ai: 'off' } }), 'utf8');

  const result = await runDocImport(root, { dryRun: true, ai: 'off' });
  assert.equal(result.ok, true);
  assert.equal(result.selection.source, 'tracked-docs');
  assert.deepEqual(result.docs.map((doc) => doc.path), ['README.md', 'docs/deep/notes.md', 'docs/runbook.md']);
  assert.match(result.text, /Would import:\n- `README\.md`\n- `docs\/deep\/notes\.md`\n- `docs\/runbook\.md`/);
  assert.match(result.text, /Directories not entered \(nested checkout, tool, build, or archive\)/);
  assert.match(result.text, /3 doc\(s\)/);
  // Nothing was written.
  assert.equal((await readFile(join(root, '.mnema', 'inbox.jsonl'), 'utf8')).trim(), '');
});

test('D6: the new-doc cap is enforced through the import command with a clear error', async () => {
  const root = await docTree();
  await initMemoryProject(root);
  await writeFile(join(root, '.mnema', 'policy.yaml'),
    JSON.stringify({ version: 1, context: { human_docs: ['docs/**'] }, doc_import: { ai: 'off', max_new_docs: 1 } }), 'utf8');
  const result = await runDocImport(root, { dryRun: true, ai: 'off' });
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics[0].code, 'docs.too_many_new');
});
