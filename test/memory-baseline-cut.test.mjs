// `mnema review triage --before <iso>`: the baseline cut that bulk-rejects
// old candidates, keeping risky types unless an accepted near-duplicate exists.
//
// Hermetic: discovery off, temp projects, no network, no model (the embeddings
// provider is a deterministic command stub).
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
import { BASELINE_KEEP_TYPES, runAutoReview, runTriage } from '../lib/memory/auto-review.mjs';
import { runDocImport } from '../lib/memory/doc-import.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const CLI = join(import.meta.dirname, '..', 'bin', 'mnema.mjs');
const T0 = '2026-08-01T10:00:00Z';
const PRE = '2026-08-20T10:00:00Z';
const POST = '2026-10-01T10:00:00Z';
const CUT = '2026-09-15T00:00:00Z';
const REASON = `baseline cut ${CUT}: superseded by the reviewed baseline`;
const BUILD_DOC = ['# Build', '', 'Run npm run build before every release.', ''].join('\n');

function cleanEnv() {
  const env = { ...process.env };
  for (const name of ['CLAUDE_PROJECT_DIR', 'MNEMA_BIN', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY', 'OLLAMA_HOST', 'MNEMA_EMBEDDINGS_PROVIDER']) delete env[name];
  return env;
}

async function git(cwd, args) {
  return (await execFile('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, env: cleanEnv() })).stdout.trim();
}

function record(id, overrides = {}) {
  return {
    schema_version: 'project-memory.event.v1',
    id,
    type: 'script',
    scope: 'project',
    subject: id.replace(/^mem_/, '').replace(/_/g, ' '),
    statement: `placeholder statement for ${id}`,
    status: 'candidate',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'docs/build.md:3', quote: 'npm run build', observed_at: T0 }],
    confidence: 'medium',
    review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
    tags: [],
    created_by: 'agent',
    created_at: PRE,
    ...overrides,
  };
}

const accepted = (id, overrides = {}) => record(id, { status: 'accepted', review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 }, ...overrides });
const escalated = (id, by, overrides = {}) => record(id, { review: { state: 'needs-human', reviewed_by: by, reviewed_at: PRE }, ...overrides });
const toJsonl = (records) => records.map((item) => JSON.stringify(item)).join('\n') + (records.length > 0 ? '\n' : '');

// Counts concept groups per text: a stand-in for an embedding model.
const CONCEPT_EMBEDDER = `
import { readFileSync } from 'node:fs';
const concepts = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const input = JSON.parse(readFileSync(0, 'utf8'));
const vector = (text) => {
  const words = String(text).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return concepts.map((stems) => words.filter((word) => stems.some((stem) => word.startsWith(stem))).length);
};
process.stdout.write(JSON.stringify({ vectors: input.texts.map(vector) }));
`;

async function project({ policy = {}, events = [], inbox = [], embeddings = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-baseline-'));
  await git(root, ['init', '-q']);
  await mkdir(join(root, 'docs'), { recursive: true });
  await writeFile(join(root, 'docs', 'build.md'), BUILD_DOC, 'utf8');
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-q', '-m', 'docs']);
  await initMemoryProject(root, { now: new Date(T0) });
  const dir = join(root, '.mnema');
  await writeFile(join(dir, 'events.jsonl'), toJsonl(events), 'utf8');
  await writeFile(join(dir, 'inbox.jsonl'), toJsonl(inbox), 'utf8');
  const merged = { ...defaultPolicy(), ...policy };
  if (embeddings) {
    await writeFile(join(root, 'embed.mjs'), CONCEPT_EMBEDDER, 'utf8');
    await writeFile(join(root, 'concepts.json'), JSON.stringify([['build'], ['releas'], ['cach'], ['clear']]), 'utf8');
    merged.retrieval = { adapters: { embeddings: { enabled: true, provider: 'command', command: ['node', join(root, 'embed.mjs'), join(root, 'concepts.json')], model: 'concept-stub' } } };
    merged.semantic = { duplicate_threshold: 0.9 };
  }
  await writeFile(join(dir, 'policy.yaml'), `${JSON.stringify(withAiOff(merged), null, 2)}\n`, 'utf8');
  return root;
}

const read = (root, name) => readFile(join(root, '.mnema', name), 'utf8');
const readJsonl = async (root, name) => (await read(root, name)).split('\n').filter(Boolean).map((line) => JSON.parse(line));
const cli = (args, root) => execFile(process.execPath, [CLI, ...args, '--root', root], { env: cleanEnv() });

// Pre-cut: a script, a distinct trap, a decision, a lexical near-duplicate trap.
const ACCEPTED_TRAP = 'Never run the cache purge during a release build.';
function standardProject() {
  return project({
    events: [accepted('mem_known_trap', { type: 'trap', statement: ACCEPTED_TRAP })],
    inbox: [
      record('mem_pre_script', { statement: 'Run the seed script first.' }),
      record('mem_pre_trap', { type: 'trap', statement: 'Rotating the signing key breaks old tokens.' }),
      record('mem_pre_decision', { type: 'decision', statement: 'Releases are built with npm.' }),
      record('mem_pre_dup_trap', { type: 'trap', statement: 'Never run the cache purge during release builds.' }),
      record('mem_post_script', { statement: 'Run the lint script on commit.', created_at: POST }),
    ],
  });
}

test('dry run counts the cut and writes nothing', async () => {
  const root = await standardProject();
  const [events, inbox] = [await read(root, 'events.jsonl'), await read(root, 'inbox.jsonl')];
  const result = await runTriage(root, { dryRun: true, before: CUT });
  assert.equal(result.ok, true);
  assert.equal(result.baseline.before, CUT);
  assert.deepEqual(result.baseline.keep_types, [...BASELINE_KEEP_TYPES]);
  assert.equal(result.baseline.rejected, 2, result.text);
  assert.equal(result.baseline.near_duplicate_rejected, 1);
  assert.deepEqual(result.baseline.kept_by_type, { trap: 1, decision: 1 });
  assert.deepEqual(result.baseline.kept_by_doc, { 'docs/build.md': 2 });
  assert.match(result.baseline.dedupe, /^lexical \(/);
  assert.match(result.text, /Baseline cut 2026-09-15T00:00:00Z: 2 rejected/);
  assert.equal(result.before, 5);
  assert.equal(await read(root, 'events.jsonl'), events);
  assert.equal(await read(root, 'inbox.jsonl'), inbox);
});

test('a write run rejects as reviewer auto and leaves post-cut candidates and accepted rows alone', async () => {
  const root = await standardProject();
  const result = await runTriage(root, { before: CUT, now: new Date('2026-11-13T10:00:00Z') });
  assert.equal(result.baseline.rejected, 2);
  assert.equal(result.failed, 0);
  const events = await readJsonl(root, 'events.jsonl');
  for (const id of ['mem_pre_script', 'mem_pre_dup_trap']) {
    const row = events.find((item) => item.id === id);
    assert.equal(row.status, 'rejected');
    assert.equal(row.review.reviewed_by, 'auto');
    assert.equal(row.review.auto_review.decision, 'reject');
    assert.equal(row.review.auto_review.reason, REASON);
  }
  assert.equal(events.filter((item) => item.id === 'mem_known_trap').length, 1);
  assert.equal(events.find((item) => item.id === 'mem_known_trap').status, 'accepted');
  const open = (await readJsonl(root, 'inbox.jsonl')).filter((item) => item.review.state === 'unreviewed').map((item) => item.id).sort();
  assert.deepEqual(open, ['mem_post_script', 'mem_pre_decision', 'mem_pre_trap']);
  assert.equal(result.after, 3);
});

test('embeddings off: a lexical near-duplicate of accepted memory is rejected, a distinct trap is kept', async () => {
  const root = await standardProject();
  const result = await runTriage(root, { dryRun: true, before: CUT, keepTypes: ['trap'] });
  assert.equal(result.baseline.near_duplicate_rejected, 1);
  assert.equal(result.baseline.kept_by_type.trap, 1);
  assert.match(result.baseline.dedupe, /^lexical \(/);
});

test('stub embeddings: a near-duplicate is rejected, a merely similar candidate is kept', async () => {
  const root = await project({
    embeddings: true,
    events: [accepted('mem_known_trap', { type: 'trap', subject: 'cache purge', statement: 'Always clear the build cache before release.' })],
    inbox: [
      record('mem_pre_dup', { type: 'trap', subject: 'cache purge', statement: 'Always clear the build cache before each release.' }),
      record('mem_pre_similar', { type: 'trap', subject: 'cache purge', statement: 'Build the release notes after cache warmup.' }),
    ],
  });
  const result = await runTriage(root, { dryRun: true, before: CUT });
  assert.doesNotMatch(result.baseline.dedupe, /^lexical/, result.text);
  assert.equal(result.baseline.near_duplicate_rejected, 1, result.text);
  assert.deepEqual(result.baseline.kept_by_type, { trap: 1 });
});

test('--keep-types limits what is kept; auto-escalated candidates are cut, others escalated are not', async () => {
  const root = await project({
    inbox: [
      record('mem_pre_trap', { type: 'trap', statement: 'Rotating the signing key breaks old tokens.' }),
      record('mem_pre_decision', { type: 'decision', statement: 'Releases are built with npm.' }),
      escalated('mem_auto_escalated', 'auto', { type: 'decision', statement: 'Staging deploys run nightly.' }),
      escalated('mem_agent_escalated', 'agent', { type: 'decision', statement: 'Prod deploys need two approvers.' }),
      escalated('mem_human_escalated', 'human', { type: 'script', statement: 'Run the audit script.' }),
    ],
  });
  const result = await runTriage(root, { before: CUT, keepTypes: ['trap'] });
  assert.equal(result.baseline.rejected, 2);
  const events = await readJsonl(root, 'events.jsonl');
  assert.deepEqual(events.map((item) => item.id).sort(), ['mem_auto_escalated', 'mem_pre_decision']);
  assert.deepEqual(result.baseline.kept_by_type, { trap: 1 });
  const none = await runTriage(root, { dryRun: true, before: CUT, keepTypes: [] });
  assert.equal(none.baseline.rejected, 1);
});

test('without --before triage ignores escalated candidates and reports no baseline', async () => {
  const root = await project({ inbox: [escalated('mem_auto_escalated', 'auto', { type: 'decision' })] });
  const result = await runTriage(root, { dryRun: true });
  assert.equal(result.before, 0);
  assert.equal(result.baseline, undefined);
});

test('after the cut, re-importing the same doc does not re-propose the rejected fact', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-baseline-import-'));
  await git(root, ['init', '-q']);
  await mkdir(join(root, 'docs'), { recursive: true });
  await writeFile(join(root, 'docs', 'traps.md'), '# Traps\n\nTrap: never run the migration twice because it corrupts the ledger.\n', 'utf8');
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-q', '-m', 'docs']);
  await initMemoryProject(root, { now: new Date('2026-09-01T00:00:00Z') });
  const first = await runDocImport(root, { now: new Date('2026-09-02T00:00:00Z') });
  assert.equal(first.appended, 1);
  const cut = await runTriage(root, { before: CUT, keepTypes: [] });
  assert.equal(cut.baseline.rejected, 1, cut.text);
  const again = await runDocImport(root, { now: new Date('2026-09-20T00:00:00Z') });
  assert.equal(again.appended, 0);
});

test('CLI rejects --keep-types without --before, a bad date, and an unknown type', async () => {
  const root = await standardProject();
  await assert.rejects(cli(['review', 'triage', '--keep-types', 'trap'], root), /--keep-types requires --before/);
  await assert.rejects(cli(['review', 'triage', '--before', '2026-09-15'], root), /--before requires a timestamp with Z or an explicit offset/);
  await assert.rejects(cli(['review', 'triage', '--before', 'yesterday'], root), /--before requires a timestamp/);
  await assert.rejects(cli(['review', 'triage', '--before', CUT, '--keep-types', 'trap,bogus'], root), /unknown type bogus/);
  const ok = await cli(['review', 'triage', '--before', '2026-09-15T02:00:00+02:00', '--keep-types', 'none', '--dry-run', '--json'], root);
  const payload = JSON.parse(ok.stdout);
  assert.equal(payload.baseline.before, '2026-09-15T00:00:00Z');
  assert.deepEqual(payload.baseline.keep_types, []);
});

test('review auto --since reviews only candidates created at or after it; older ones stay untouched', async () => {
  const root = await project({
    inbox: [
      record('mem_old_script', { statement: 'Run the seed script first.', created_at: '2026-11-01T10:00:00Z' }),
      record('mem_new_script', { statement: 'Run the lint script on commit.', created_at: '2026-11-20T10:00:00Z' }),
    ],
  });
  const result = await runAutoReview(root, { noAi: true, since: '2026-11-13T00:00:00Z', now: new Date('2026-11-23T10:00:00Z'), env: cleanEnv() });
  assert.equal(result.ok, true);
  assert.equal(result.since, '2026-11-13T00:00:00Z');
  assert.deepEqual(result.items.map((item) => item.id), ['mem_new_script']);
  const events = await readJsonl(root, 'events.jsonl');
  assert.deepEqual(events.map((item) => item.id), ['mem_new_script']);
  const old = (await readJsonl(root, 'inbox.jsonl')).find((item) => item.id === 'mem_old_script');
  assert.equal(old.review.state, 'unreviewed');
  assert.equal(old.review.auto_review, undefined);
});

test('CLI review auto rejects a bad --since with a clear error', async () => {
  const root = await standardProject();
  await assert.rejects(cli(['review', 'auto', '--no-ai', '--since', 'yesterday'], root), /since/);
  const ok = await cli(['review', 'auto', '--no-ai', '--dry-run', '--since', '7d', '--json'], root);
  assert.equal(JSON.parse(ok.stdout).since.length, 20);
});
