// Phase 26: the session-start briefing picks the right facts, and the free
// review path is reachable.
//
// Two defects from the Phase 25 drain, each with its own fixture:
//
//   1. the briefing was structurally right and still told an agent nothing
//      about the project's present state and nothing about the standing
//      operator boundary (verification defect D5, second half);
//   2. candidates that cost no reviewer call sat in priority tier 3 behind
//      about 1,400 that did, so `tool find` kept answering with the importer's
//      placeholder text (drain bug B25-6).
//
// Hermetic: discovery off, a scripted local reviewer, temp projects only.
import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { withAiOff } from './helpers/policy.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { defaultPolicy } from '../lib/memory/policy.mjs';
import { runAutoReview, mayAcceptWithoutAi, riskTier } from '../lib/memory/auto-review.mjs';
import { defaultAutoReviewConfig } from '../lib/memory/auto-review-config.mjs';
import { buildBootContext, bootRecencyDay, severityRank, specificityScore, isCurrentStateFact } from '../lib/memory/projections.mjs';
import { importScriptCandidates } from '../lib/memory/importers/scripts.mjs';
import { findMemoryTools } from '../lib/memory/operations.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const T0 = '2026-09-01T10:00:00Z';
const NOW = new Date('2026-09-21T12:00:00Z');

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.MNEMA_BIN;
  delete env.ANTHROPIC_API_KEY;
  return { ...env, ...extra };
}

async function git(cwd, args) {
  const { stdout } = await execFile('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, env: cleanEnv() });
  return stdout.trim();
}

function toJsonl(records) {
  return records.map((item) => JSON.stringify(item)).join('\n') + (records.length > 0 ? '\n' : '');
}

function candidate(id, overrides = {}) {
  return {
    schema_version: 'project-memory.event.v1',
    id,
    type: 'trap',
    scope: 'project',
    subject: id.replace(/^mem_/, '').replace(/_/g, ' '),
    statement: `Statement for ${id}.`,
    status: 'candidate',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [],
    confidence: 'medium',
    review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
    tags: [],
    created_by: 'importer',
    created_at: T0,
    ...overrides,
  };
}

function accepted(id, overrides = {}) {
  return candidate(id, {
    status: 'accepted',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 },
    created_by: 'agent',
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// Defect 1: what the briefing picks
//
// The fixture has the shape of the pilot: one fact about what is live, a
// standing operator boundary next to a newer one-off operator task, a severe
// trap next to a newer harmless one, a handoff item, an invariant, and noise -
// a long bulk trap list, the same fact restated by three documents, and a
// record whose evidence is newer than the day it was created.

const DAY = (day) => `2026-09-${String(day).padStart(2, '0')}T10:00:00Z`;

function docEvidence(line, observedDay, quote = 'cited text') {
  return [{ kind: 'file', ref: `docs/runbook.md:${line}`, quote, observed_at: DAY(observedDay) }];
}

function pilotShapedMemory() {
  return [
    // What is live now. Created before most of the noise, cited from a line
    // observed later: recency has to come from the evidence, not created_at.
    accepted('mem_state_roster', {
      type: 'result',
      subject: 'live collector roster',
      statement: 'Three collectors (alpha, beta, gamma) are running against the staging queue; the per-host cap is 2 and the daily budget is 40000 rows.',
      created_at: DAY(6),
      valid_from: DAY(6),
      evidence: docEvidence(12, 20),
    }),
    // The standing boundary, and a newer one-off operator task that used to
    // take the single reserved operator slot.
    accepted('mem_boundary_send', {
      type: 'operator_action',
      subject: 'who presses send',
      statement: 'The operator presses send: every `--send`, every `--apply`, and every service start is theirs, never an agent\'s.',
      created_at: DAY(2),
      valid_from: DAY(2),
      evidence: docEvidence(4, 2),
    }),
    accepted('mem_boundary_task', {
      type: 'operator_action',
      subject: 'verify the disk janitor',
      statement: 'Confirm the disk janitor on the host matches the copy in the repository.',
      created_at: DAY(19),
      valid_from: DAY(19),
      evidence: docEvidence(30, 19),
    }),
    // A severe trap older than a newer harmless one.
    accepted('mem_trap_severe', {
      type: 'trap',
      subject: 'export rerun double count',
      statement: 'Never rerun the export after a partial failure: it double-counts every row already written and the ledger cannot be repaired afterwards.',
      created_at: DAY(9),
      valid_from: DAY(9),
      evidence: docEvidence(40, 9),
    }),
    accepted('mem_trap_mild', {
      type: 'trap',
      subject: 'slow first import',
      statement: 'The first import of a session takes about four minutes while the cache warms.',
      created_at: DAY(18),
      valid_from: DAY(18),
      evidence: docEvidence(44, 18),
    }),
    accepted('mem_handoff_next', {
      type: 'open_question',
      subject: 'next steps',
      statement: 'Next: finish the retry path on branch `retries` and decide whether partial batches are replayed.',
      created_at: DAY(20),
      valid_from: DAY(20),
      evidence: docEvidence(50, 20),
    }),
    accepted('mem_invariant_schema', {
      type: 'invariant',
      subject: 'schema changes additive',
      statement: 'Schema changes are additive: a column is added, never renamed in place, and never dropped in the same release.',
      created_at: DAY(3),
      valid_from: DAY(3),
      evidence: docEvidence(60, 3),
    }),
    // Noise 1: the same fact restated by three documents.
    ...['a', 'b', 'c'].map((suffix, index) => accepted(`mem_dupe_${suffix}`, {
      type: 'trap',
      subject: `cache reset ${suffix}`,
      statement: 'Resetting the cache while an import runs leaves half-written rows behind.',
      created_at: DAY(15 + index),
      valid_from: DAY(15 + index),
      evidence: docEvidence(70 + index, 15 + index),
    })),
    // Noise 2: a long bulk trap list, each entry generic.
    ...Array.from({ length: 30 }, (_, index) => accepted(`mem_bulk_${String(index).padStart(2, '0')}`, {
      type: 'trap',
      subject: `bulk note ${index}`,
      statement: `Subsystem ${index} has a note that is true and not urgent.`,
      created_at: DAY(14),
      valid_from: DAY(14),
      evidence: docEvidence(100 + index, 14),
    })),
    // Noise 3: a fact about a document, and a doc placeholder.
    accepted('mem_meta_doc', {
      type: 'invariant',
      subject: 'handoff document transience',
      statement: 'The handoff document is transient and must never be cited from another document.',
      created_at: DAY(21),
      valid_from: DAY(21),
      evidence: docEvidence(1, 21),
    }),
    accepted('mem_import_doc_000000000000', {
      type: 'artifact',
      subject: 'docs runbook',
      statement: 'Review imported documentation from docs/runbook.md and record the facts it establishes.',
      created_at: DAY(21),
      valid_from: DAY(21),
      evidence: docEvidence(1, 21),
    }),
  ];
}

test('the briefing answers current state, boundary, traps, handoff, and invariants within the default budget', () => {
  const records = pilotShapedMemory();
  const boot = buildBootContext(records);
  const ids = boot.records.map((record) => record.id);

  // All four questions are answered, in the order an agent needs them.
  assert.ok(ids.includes('mem_state_roster'), boot.text);
  assert.ok(ids.includes('mem_boundary_send'), boot.text);
  assert.ok(ids.includes('mem_trap_severe'), boot.text);
  assert.ok(ids.includes('mem_handoff_next'), boot.text);
  assert.ok(ids.includes('mem_invariant_schema'), boot.text);
  assert.deepEqual([...boot.text.matchAll(/^## (.+)$/gm)].map((match) => match[1]).slice(0, 5), [
    'Current State (what is live or configured now)',
    'Operator Boundary (the operator does this, not you)',
    'Traps (known ways this project bites)',
    'Handoff And Next Steps (what changed recently)',
    'Invariants (rules that must keep holding)',
  ]);
  const position = (id) => ids.indexOf(id);
  assert.ok(position('mem_state_roster') < position('mem_boundary_send'));
  assert.ok(position('mem_boundary_send') < position('mem_trap_severe'));
  assert.ok(position('mem_trap_severe') < position('mem_handoff_next'));
  assert.ok(position('mem_handoff_next') < position('mem_invariant_schema'));

  // The standing boundary, not the newer one-off task, takes the operator slot.
  const boundaries = ids.filter((id) => id.startsWith('mem_boundary_'));
  assert.equal(boundaries[0], 'mem_boundary_send');
  // Severity before recency inside the traps.
  const traps = ids.filter((id) => id.startsWith('mem_trap_'));
  assert.equal(traps[0], 'mem_trap_severe');
  // One topic cannot eat the budget: three restatements collapse to one, and
  // the thirty near-identical bulk notes to one.
  assert.equal(ids.filter((id) => id.startsWith('mem_dupe_')).length, 1);
  assert.ok(ids.filter((id) => id.startsWith('mem_bulk_')).length <= 1, boot.text);
  // Facts about documents and placeholders stay out.
  assert.ok(!ids.includes('mem_meta_doc'));
  assert.ok(!ids.includes('mem_import_doc_000000000000'));

  // Budget-bounded and deterministic.
  assert.ok(boot.text.length <= 4000);
  assert.deepEqual(buildBootContext(records).records.map((record) => record.id), ids);
});

test('the briefing keeps all four answers when the budget only fits a handful of records', () => {
  const records = pilotShapedMemory();
  const tight = buildBootContext(records, { budget: 1500 });
  const ids = tight.records.map((record) => record.id);
  assert.ok(tight.text.length <= 1500);
  for (const id of ['mem_state_roster', 'mem_boundary_send', 'mem_trap_severe', 'mem_handoff_next']) {
    assert.ok(ids.includes(id), `${id} missing from\n${tight.text}`);
  }
  // The remaining space fits a shorter record after the larger ones are skipped.
  assert.deepEqual(ids.filter((id) => id.startsWith('mem_bulk_')), ['mem_bulk_00']);
  assert.match(tight.text.trimEnd().split('\n').at(-1), /omitted.* show <id>/);
});

test('an operator boundary is reserved even when it is the oldest record memory holds', () => {
  const records = [
    accepted('mem_boundary_old', {
      type: 'operator_action',
      subject: 'who deploys',
      statement: 'Only the operator deploys; an agent never runs the release command.',
      created_at: DAY(1),
      valid_from: DAY(1),
      evidence: docEvidence(4, 1),
    }),
    ...Array.from({ length: 40 }, (_, index) => accepted(`mem_recent_${String(index).padStart(2, '0')}`, {
      type: 'trap',
      subject: `recent hazard ${index}`,
      statement: `Hazard ${index}: the ${index} path retries twice before it gives up, which hides a slow dependency.`,
      created_at: DAY(20),
      valid_from: DAY(20),
      evidence: docEvidence(200 + index, 20),
    })),
  ];
  const boot = buildBootContext(records, { budget: 900 });
  assert.ok(boot.text.length <= 900);
  assert.ok(boot.records.map((record) => record.id).includes('mem_boundary_old'), boot.text);
});

test('ranking signals: evidence recency, severity, specificity, and what counts as current state', () => {
  const late = accepted('mem_late_evidence', {
    type: 'result',
    subject: 'queue depth',
    statement: 'The staging queue holds 500 items.',
    created_at: DAY(2),
    valid_from: DAY(2),
    evidence: [{ kind: 'file', ref: 'docs/runbook.md:9', quote: 'measured on 2026-09-20', observed_at: DAY(2) }],
  });
  assert.equal(bootRecencyDay(late), '2026-09-20');
  assert.equal(bootRecencyDay(accepted('mem_plain', { created_at: DAY(2), valid_from: DAY(2) })), '2026-09-02');

  assert.equal(severityRank(accepted('x', { statement: 'Never delete the ledger by hand.' })), 0);
  assert.equal(severityRank(accepted('x', { statement: 'The importer logs a summary line.' })), 1);

  const specific = accepted('x', { statement: 'Run `node scripts/import.mjs --limit 25` against docs/runbook.md.' });
  const generic = accepted('y', { statement: 'Keep the import small and reviewable.' });
  assert.ok(specificityScore(specific) > specificityScore(generic));

  assert.equal(isCurrentStateFact(accepted('x', { type: 'result', statement: 'Two importers are running on the host.' })), true);
  assert.equal(isCurrentStateFact(accepted('x', { type: 'result', tags: ['current-state'], statement: 'Anything at all.' })), true);
  // A rule is not current state, whatever its wording.
  assert.equal(isCurrentStateFact(accepted('x', { type: 'trap', statement: 'The job is running when the lock is held.' })), false);
});

// ---------------------------------------------------------------------------
// Defect 2: the free review path, and what `tool find` answers with

const AI_STUB = `
import { readFileSync, appendFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
appendFileSync(new URL('./ai-calls.jsonl', import.meta.url), JSON.stringify(input) + '\\n');
process.stdout.write(JSON.stringify({ verdict: 'supports', confidence: 0.9, reason: 'The excerpt contains the quoted text.' }));
`;

const COMMAND_AI = { provider: 'command', command: ['node', 'ai-stub.mjs'], batch_size: 1 };

const RUNBOOK = Array.from({ length: 60 }, (_, index) => `Runbook fact ${index}: step ${index} writes ${index * 10} rows.`).join('\n');

const SCRIPTS = Object.freeze({
  'scripts/qualify-record.mjs': '// Qualify a source record against the current floors and print the verdict.\nconsole.log("qualify");\n',
  'scripts/retire-record.sh': '#!/usr/bin/env bash\n# Retire a record and write its tombstone to the ledger.\necho retire\n',
  'scripts/refresh-cursor.mjs': '// Refresh the stored cursor for one source without re-reading its history.\nconsole.log("refresh");\n',
});

async function scriptProject({ inbox = [], events = [], ai = COMMAND_AI, autoReview = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-phase26-'));
  await git(root, ['init', '-q']);
  await mkdir(join(root, 'docs'), { recursive: true });
  await mkdir(join(root, 'scripts'), { recursive: true });
  await writeFile(join(root, 'docs', 'runbook.md'), `${RUNBOOK}\n`, 'utf8');
  for (const [path, contents] of Object.entries(SCRIPTS)) await writeFile(join(root, path), contents, 'utf8');
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-q', '-m', 'Add the runbook and the scripts']);
  await initMemoryProject(root, { now: new Date(T0) });
  const dir = join(root, '.mnema');
  await writeFile(join(dir, 'events.jsonl'), toJsonl(events), 'utf8');
  await writeFile(join(dir, 'inbox.jsonl'), toJsonl(inbox), 'utf8');
  await writeFile(join(dir, 'policy.yaml'), JSON.stringify(withAiOff({ ...defaultPolicy(), auto_review: { ai, ...autoReview } }), null, 2), 'utf8');
  await writeFile(join(root, 'ai-stub.mjs'), AI_STUB, 'utf8');
  return root;
}

// The `result` tier the free candidates used to sit behind: each one verifies,
// and each one costs a reviewer call.
function resultCandidates(count) {
  return Array.from({ length: count }, (_, index) => candidate(`mem_import_doc_result_${String(index).padStart(4, '0')}`, {
    type: 'result',
    subject: `runbook measurement ${index}`,
    statement: `Step ${index} writes ${index * 10} rows.`,
    tags: ['imported', 'docs', 'doc-fact'],
    evidence: [{ kind: 'file', ref: `docs/runbook.md:${index + 1}`, quote: `Runbook fact ${index}: step ${index} writes ${index * 10} rows.`, observed_at: T0 }],
  }));
}

test('B25-6: free inventory candidates are swept first, so a one-call reviewer budget still promotes all of them', async () => {
  const root = await scriptProject();
  const scripts = await importScriptCandidates(root, ['scripts'], { now: NOW });
  assert.equal(scripts.length, Object.keys(SCRIPTS).length);
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), toJsonl([...resultCandidates(40), ...scripts]), 'utf8');
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify({
    ...defaultPolicy(),
    ...withAiOff({ auto_review: { ai: { ...COMMAND_AI, max_reviews_per_run: 1 } } }),
  }, null, 2), 'utf8');

  // A small run: before this fix the whole allowance went to `result`
  // candidates in tier 2 and no script candidate was ever reached.
  const result = await runAutoReview(root, { now: NOW, env: cleanEnv(), limit: 5 });
  assert.ok(result.ok, JSON.stringify(result.diagnostics ?? []));
  const decided = new Map(result.items.map((item) => [item.id, item]));
  for (const script of scripts) {
    assert.equal(decided.get(script.id)?.decision, 'accept', `${script.id}: ${result.text}`);
  }
  assert.deepEqual(result.free_path, { queued: scripts.length, pending: 0 });
  // And they were free: the single reviewer call went to a `result` candidate.
  const calls = await readFile(join(root, 'ai-calls.jsonl'), 'utf8').catch(() => '');
  const called = calls.split('\n').filter(Boolean).map((line) => JSON.parse(line).request.candidate.id);
  assert.ok(called.every((id) => id.startsWith('mem_import_doc_result_')), called.join(', '));
  assert.equal(result.timing.ai_calls, 1);

  // Which is the point: the lookup now answers with a described entry point.
  const found = await findMemoryTools(root, 'retire a record', { useIndex: false });
  assert.equal(found.matches.current[0].subject, 'scripts/retire record');
  assert.match(found.matches.current[0].statement, /Retire a record and write its tombstone/);
});

test('mayAcceptWithoutAi matches the free path and nothing else', async () => {
  const config = defaultAutoReviewConfig();
  const root = await scriptProject();
  const [script] = await importScriptCandidates(root, ['scripts'], { now: NOW });
  assert.equal(mayAcceptWithoutAi(script, config), true);
  assert.equal(mayAcceptWithoutAi(script, { ...config, inventory_without_ai: false }), false);
  assert.equal(mayAcceptWithoutAi(candidate('mem_import_doc_x', { type: 'result' }), config), false);
  assert.equal(mayAcceptWithoutAi(candidate('mem_import_script_hand', { type: 'script', created_by: 'agent', tags: ['script'] }), config), false);
});

test('replacing a script placeholder is not treated as a risky supersession', async () => {
  const config = defaultAutoReviewConfig();
  const policy = defaultPolicy();
  const upgrade = candidate('mem_import_script_upgrade', { type: 'script', scope: 'command', subject: 'scripts retire-record.sh', statement: 'Script `bash scripts/retire-record.sh`: retire a record.', tags: ['imported', 'script'], supersedes: ['mem_import_script_legacy'] });
  const verification = { evidence: [{ status: 'verified' }] };
  assert.equal(riskTier(upgrade, policy, config, { supersedesAccepted: true, verification }).tier, 'high');
  assert.equal(riskTier(upgrade, policy, config, { supersedesAccepted: true, supersedesOnlyPlaceholders: true, verification }).tier, 'low');

  // End to end: a re-import that replaces an accepted placeholder is accepted
  // with no reviewer call at all.
  const legacy = accepted('mem_import_script_legacy', {
    type: 'script',
    scope: 'command',
    subject: 'scripts retire-record.sh',
    statement: 'Review imported script command bash scripts/retire-record.sh before adding it to accepted tool memory.',
    tags: ['imported', 'script'],
    evidence: [{ kind: 'file', ref: 'scripts/retire-record.sh', quote: '#!/usr/bin/env bash', observed_at: T0 }],
  });
  const root = await scriptProject({ events: [legacy] });
  const candidates = await importScriptCandidates(root, ['scripts'], { now: NOW, existing: [legacy] });
  const replacement = candidates.find((record) => record.supersedes.includes(legacy.id));
  assert.ok(replacement, 'no replacement candidate');
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), toJsonl([replacement]), 'utf8');
  const result = await runAutoReview(root, { now: NOW, env: cleanEnv() });
  assert.equal(result.items[0].decision, 'accept', result.text);
  assert.equal(result.items[0].tier, 'low');
  assert.equal(result.timing.ai_calls, 0);
});

test('D4: tool find falls back to the script itself when only a placeholder is accepted', async () => {
  const legacy = accepted('mem_import_script_legacy', {
    type: 'script',
    scope: 'command',
    subject: 'scripts qualify-record.mjs',
    statement: 'Review imported script command node scripts/qualify-record.mjs before adding it to accepted tool memory.',
    tags: ['imported', 'script'],
    evidence: [{ kind: 'file', ref: 'scripts/qualify-record.mjs:1', quote: 'Qualify a source record', observed_at: T0 }],
  });
  const root = await scriptProject({ events: [legacy] });
  const found = await findMemoryTools(root, 'qualify a source record', { useIndex: false });
  const [match] = found.matches.current;
  assert.equal(match.id, legacy.id);
  assert.match(match.statement, /Script `node scripts\/qualify-record\.mjs`: Qualify a source record against the current floors and print the verdict/);
  assert.match(match.statement, /still an unreviewed placeholder/);
  assert.match(found.text, /Qualify a source record against the current floors/);
  assert.doesNotMatch(found.text, /Review imported script command/);

  // The ledger is untouched: the fallback is a read-time label, not a write.
  const ledger = await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8');
  assert.match(ledger, /Review imported script command/);
});
