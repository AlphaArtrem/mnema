import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ACCEPTED_BY_VALUES } from '../lib/memory/schema.mjs';
import { validateMemoryRecord, validateMemoryRecords } from '../lib/memory/validate.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { bootMemory, closeSession, recordMemoryCandidate, searchMemory } from '../lib/memory/operations.mjs';
import { WRITE_SYNTAX } from '../lib/memory/boot-card.mjs';
import { inSessionReviewReason } from '../lib/memory/in-session-review.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const NOW = new Date('2026-10-01T12:00:00Z');
const ISO = '2026-10-01T12:00:00Z';

async function tempProject({ withGit = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-direct-'));
  await initMemoryProject(root, { now: NOW, setup: false });
  if (withGit) {
    await execFile('git', ['init', '-q'], { cwd: root });
    await writeFile(join(root, 'app.mjs'), 'export const port = 3000;\n', 'utf8');
    await execFile('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'add', '-A'], { cwd: root });
    await execFile('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'Initial commit'], { cwd: root });
  }
  return root;
}

async function readJsonl(path) {
  const text = await readFile(path, 'utf8');
  return text.trim() === '' ? [] : text.trim().split('\n').map((line) => JSON.parse(line));
}

function baseAcceptedRecord(overrides = {}) {
  return {
    schema_version: 'project-memory.event.v1',
    id: 'mem_direct_0001',
    type: 'decision',
    scope: 'project',
    subject: 'port config',
    statement: 'Service listens on port 3000.',
    status: 'accepted',
    valid_from: ISO,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'app.mjs', observed_at: ISO }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'agent', reviewed_at: ISO },
    tags: [],
    created_by: 'agent',
    created_at: ISO,
    ...overrides,
  };
}

test('ACCEPTED_BY_VALUES and validateMemoryRecord enforce accepted_by schema rules', () => {
  assert.deepEqual(ACCEPTED_BY_VALUES, ['agent-direct', 'human', 'agent', 'auto']);

  // Existing records without accepted_by remain valid.
  assert.deepEqual(validateMemoryRecord(baseAcceptedRecord()), []);

  // All allowed enum values pass on accepted/superseded/retired records.
  for (const value of ACCEPTED_BY_VALUES) {
    assert.deepEqual(validateMemoryRecord(baseAcceptedRecord({ accepted_by: value })), [], value);
    assert.deepEqual(validateMemoryRecord(baseAcceptedRecord({ status: 'superseded', valid_until: ISO, accepted_by: value })), [], value);
    assert.deepEqual(validateMemoryRecord(baseAcceptedRecord({ status: 'retired', valid_until: ISO, accepted_by: value })), [], value);
  }

  // Invalid enum value fails with schema.enum.
  const badEnum = validateMemoryRecord(baseAcceptedRecord({ accepted_by: 'bot' }));
  assert.equal(badEnum[0].code, 'schema.enum');
  assert.equal(badEnum[0].path, '$.accepted_by');

  // Disallowed on candidate and rejected records.
  const onCandidate = validateMemoryRecord(baseAcceptedRecord({
    status: 'candidate',
    review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
    accepted_by: 'agent-direct',
  }));
  assert.ok(onCandidate.some((d) => d.code === 'schema.accepted_by' && d.path === '$.accepted_by'));

  const onRejected = validateMemoryRecord(baseAcceptedRecord({
    status: 'rejected',
    valid_until: ISO,
    review: { state: 'rejected', reviewed_by: 'agent', reviewed_at: ISO },
    accepted_by: 'agent',
  }));
  assert.ok(onRejected.some((d) => d.code === 'schema.accepted_by' && d.path === '$.accepted_by'));
});

test('recordMemoryCandidate accepts verified records directly into events.jsonl and skips inbox.jsonl', async () => {
  const root = await tempProject();
  await mkdir(join(root, 'docs'), { recursive: true });
  await writeFile(join(root, 'docs', 'notes.md'), 'Column names are reused across export versions.\n', 'utf8');

  const result = await recordMemoryCandidate(root, {
    type: 'trap',
    scope: 'file',
    subject: 'column drift',
    statement: 'Raw exports reuse column names across versions.',
    evidence: [{ kind: 'file', ref: 'docs/notes.md:1', quote: 'Column names are reused' }],
    tags: ['data'],
  }, { now: NOW });

  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  assert.equal(result.record.status, 'accepted');
  assert.equal(result.record.accepted_by, 'agent-direct');
  assert.equal(result.record.review.state, 'reviewed');
  assert.equal(result.record.review.reviewed_by, 'agent');
  assert.equal(result.record.review.verification.evidence[0].status, 'verified');
  assert.deepEqual(result.superseded, []);

  const ledger = await readJsonl(join(root, '.mnema', 'events.jsonl'));
  const inbox = await readJsonl(join(root, '.mnema', 'inbox.jsonl'));
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].id, result.record.id);
  assert.equal(inbox.length, 0);

  // Immediately visible in bootMemory and searchMemory without review accept.
  const boot = await bootMemory(root, { task: 'column drift', includeCoverage: false });
  assert.equal(boot.ok, true);
  assert.ok(boot.records.some((r) => r.id === result.record.id));

  const search = await searchMemory(root, 'column drift', { noRerank: true, rerank: false });
  assert.equal(search.ok, true);
  assert.ok(search.records.some((r) => r.id === result.record.id));
});

test('recordMemoryCandidate fails closed on unverified or contradicted evidence and hints --candidate', async () => {
  const root = await tempProject({ withGit: true });
  await writeFile(join(root, 'real.txt'), 'actual line content\n', 'utf8');

  // Missing file -> evidence.unverified
  const missingFile = await recordMemoryCandidate(root, {
    type: 'result',
    subject: 'missing file',
    statement: 'Claims a file that does not exist.',
    evidence: [{ kind: 'file', ref: 'does-not-exist.md' }],
  }, { now: NOW });
  assert.equal(missingFile.ok, false);
  assert.equal(missingFile.diagnostics[0].code, 'evidence.unverified');
  assert.match(missingFile.diagnostics[0].message, /does-not-exist\.md/);
  assert.match(missingFile.diagnostics[0].message, /--candidate|candidate: true/);

  // Contradicted quote -> evidence.unverified
  const badQuote = await recordMemoryCandidate(root, {
    type: 'result',
    subject: 'bad quote',
    statement: 'Claims a quote not present in real.txt.',
    evidence: [{ kind: 'file', ref: 'real.txt:1', quote: 'completely wrong quote' }],
  }, { now: NOW });
  assert.equal(badQuote.ok, false);
  assert.equal(badQuote.diagnostics[0].code, 'evidence.unverified');
  assert.match(badQuote.diagnostics[0].message, /real\.txt/);

  // Missing commit -> evidence.unverified
  const badCommit = await recordMemoryCandidate(root, {
    type: 'result',
    subject: 'bad commit',
    statement: 'Claims a nonexistent commit.',
    evidence: [{ kind: 'commit', ref: '0000000' }],
  }, { now: NOW });
  assert.equal(badCommit.ok, false);
  assert.equal(badCommit.diagnostics[0].code, 'evidence.unverified');

  assert.deepEqual(await readJsonl(join(root, '.mnema', 'events.jsonl')), []);
  assert.deepEqual(await readJsonl(join(root, '.mnema', 'inbox.jsonl')), []);

  // With candidate: true, unverified file queues into inbox.jsonl cleanly.
  const queued = await recordMemoryCandidate(root, {
    type: 'result',
    subject: 'missing file queued',
    statement: 'Queued explicitly as candidate.',
    evidence: [{ kind: 'file', ref: 'does-not-exist.md' }],
    candidate: true,
  }, { now: NOW });
  assert.equal(queued.ok, true);
  assert.equal(queued.record.status, 'candidate');
  assert.equal(Object.hasOwn(queued.record, 'accepted_by'), false);
  assert.equal((await readJsonl(join(root, '.mnema', 'inbox.jsonl'))).length, 1);
  assert.equal((await readJsonl(join(root, '.mnema', 'events.jsonl'))).length, 0);
});

test('recordMemoryCandidate supports explicit supersedes and atomic same-subject supersession', async () => {
  const root = await tempProject();
  await writeFile(join(root, 'spec.md'), 'v1 rate limit 10\nv2 rate limit 20\nv3 rate limit 30\n', 'utf8');

  const first = await recordMemoryCandidate(root, {
    type: 'decision',
    scope: 'project',
    subject: 'rate limit',
    statement: 'Rate limit is 10 req/s.',
    evidence: [{ kind: 'file', ref: 'spec.md:1', quote: 'v1 rate limit 10' }],
  }, { now: new Date('2026-10-01T10:00:00Z') });
  assert.equal(first.ok, true);

  // Same type + scope + subject automatically supersedes first.
  const second = await recordMemoryCandidate(root, {
    type: 'decision',
    scope: 'project',
    subject: 'rate limit',
    statement: 'Rate limit is 20 req/s.',
    evidence: [{ kind: 'file', ref: 'spec.md:2', quote: 'v2 rate limit 20' }],
  }, { now: new Date('2026-10-01T11:00:00Z') });
  assert.equal(second.ok, true);
  assert.deepEqual(second.superseded, [first.record.id]);
  assert.deepEqual(second.record.supersedes, [first.record.id]);

  // Different scope with same subject does NOT supersede second.
  const differentScope = await recordMemoryCandidate(root, {
    type: 'decision',
    scope: 'module',
    subject: 'rate limit',
    statement: 'Module override is 5 req/s.',
    evidence: [{ kind: 'file', ref: 'spec.md:2', quote: 'v2 rate limit 20' }],
  }, { now: new Date('2026-10-01T11:30:00Z') });
  assert.equal(differentScope.ok, true);
  assert.deepEqual(differentScope.superseded, []);

  // Explicit supersedes against already-superseded first fails with review.not_current.
  const notCurrent = await recordMemoryCandidate(root, {
    type: 'decision',
    scope: 'repo',
    subject: 'rate limit alt',
    statement: 'Tries to supersede stale record.',
    evidence: [{ kind: 'file', ref: 'spec.md:3', quote: 'v3 rate limit 30' }],
    supersedes: [first.record.id],
  }, { now: new Date('2026-10-01T12:00:00Z') });
  assert.equal(notCurrent.ok, false);
  assert.equal(notCurrent.diagnostics[0].code, 'review.not_current');

  // Explicit supersedes against missing id fails with review.missing_target.
  const missingTarget = await recordMemoryCandidate(root, {
    type: 'decision',
    scope: 'repo',
    subject: 'rate limit alt',
    statement: 'Tries to supersede missing record.',
    evidence: [{ kind: 'file', ref: 'spec.md:3', quote: 'v3 rate limit 30' }],
    supersedes: ['mem_missing_9999'],
  }, { now: new Date('2026-10-01T12:00:00Z') });
  assert.equal(missingTarget.ok, false);
  assert.equal(missingTarget.diagnostics[0].code, 'review.missing_target');

  // Explicit supersedes of second (plus different subject) works atomically.
  const third = await recordMemoryCandidate(root, {
    type: 'decision',
    scope: 'repo',
    subject: 'global rate limit',
    statement: 'Global rate limit is 30 req/s.',
    evidence: [{ kind: 'file', ref: 'spec.md:3', quote: 'v3 rate limit 30' }],
    supersedes: [second.record.id],
  }, { now: new Date('2026-10-01T12:30:00Z') });
  assert.equal(third.ok, true);
  assert.deepEqual(third.superseded, [second.record.id]);
  assert.deepEqual(third.record.supersedes, [second.record.id]);

  const ledger = await readJsonl(join(root, '.mnema', 'events.jsonl'));
  assert.deepEqual(validateMemoryRecords(ledger), []);
  const byId = new Map(ledger.map((r) => [r.id, r]));
  assert.equal(byId.get(first.record.id).status, 'superseded');
  assert.deepEqual(byId.get(first.record.id).superseded_by, [second.record.id]);
  assert.equal(byId.get(second.record.id).status, 'superseded');
  assert.deepEqual(byId.get(second.record.id).superseded_by, [third.record.id]);
  assert.equal(byId.get(third.record.id).status, 'accepted');
  assert.equal(byId.get(differentScope.record.id).status, 'accepted');
});

test('closeSession accepts directly on verified evidence and queues only when candidate or candidateOnly is set', async () => {
  const root = await tempProject({ withGit: true });
  await writeFile(join(root, 'app.mjs'), 'export const port = 4000;\n', 'utf8');

  // Direct closeSession verifies changed file app.mjs and writes accepted records to events.jsonl.
  const direct = await closeSession(root, {
    decisions: ['app.mjs listens on port 4000.'],
    strict: true,
  }, { now: NOW, semantic: false });
  assert.equal(direct.ok, true, JSON.stringify(direct.diagnostics));
  assert.equal(direct.events, '.mnema/events.jsonl');
  assert.deepEqual(direct.candidates, []);
  assert.equal(direct.accepted.length, 1);
  assert.equal(direct.accepted[0].status, 'accepted');
  assert.equal(direct.accepted[0].accepted_by, 'agent-direct');
  assert.equal(direct.accepted[0].review.verification.evidence.find((e) => e.kind === 'file').status, 'verified');
  assert.equal(direct.strict.passed, true);
  assert.match(direct.text, /Accepted 1 record\(s\) directly into \.mnema\/events\.jsonl/);
  assert.equal((await readJsonl(join(root, '.mnema', 'inbox.jsonl'))).length, 0);

  // candidateOnly: true (hooks path) queues to inbox.jsonl instead of events.jsonl.
  const eventsBefore = await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8');
  const hookCapture = await closeSession(root, {
    learned: ['Auto-captured learning goes to inbox.'],
  }, { now: NOW, semantic: false, candidateOnly: true });
  assert.equal(hookCapture.ok, true);
  assert.equal(hookCapture.candidates.length, 1);
  assert.equal(hookCapture.accepted, undefined);
  assert.equal(hookCapture.candidates[0].status, 'candidate');
  assert.equal(await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8'), eventsBefore);
  assert.equal((await readJsonl(join(root, '.mnema', 'inbox.jsonl'))).length, 1);

  // Explicit candidate: true in input also queues to inbox.jsonl.
  const inputCandidate = await closeSession(root, {
    traps: ['Explicit candidate stays in inbox.'],
    candidate: true,
  }, { now: NOW, semantic: false });
  assert.equal(inputCandidate.ok, true);
  assert.equal(inputCandidate.candidates.length, 1);
  assert.equal((await readJsonl(join(root, '.mnema', 'inbox.jsonl'))).length, 2);
  assert.equal(await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8'), eventsBefore);

  // A file git reports as deleted cannot be cited, so it is not required as evidence.
  await execFile('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'add', 'app.mjs'], { cwd: root });
  await execFile('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'Bump port'], { cwd: root });
  const { rm } = await import('node:fs/promises');
  await rm(join(root, 'app.mjs'));
  const deletedClose = await closeSession(root, {
    decisions: ['Removed app.mjs after verification.'],
    commits: 1,
  }, { now: NOW, semantic: false });
  assert.equal(deletedClose.ok, true, JSON.stringify(deletedClose.diagnostics));
  assert.equal(deletedClose.accepted[0].evidence.some(({ kind }) => kind === 'file'), false);
});

test('boot-card WRITE_SYNTAX and in-session-review wording reflect direct acceptance', () => {
  assert.ok(WRITE_SYNTAX.length <= 220, `WRITE_SYNTAX length ${WRITE_SYNTAX.length} > 220`);
  assert.match(WRITE_SYNTAX, /record <trap\|decision\|result>/);
  assert.doesNotMatch(WRITE_SYNTAX, /review accept <id> --reviewer agent/);
  assert.match(WRITE_SYNTAX, /--candidate/);

  const reason = inSessionReviewReason([{ id: 'mem_1', type: 'decision', subject: 'test' }], 1, 'mnema');
  assert.match(reason, /passive\/escalated/);
});
