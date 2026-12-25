// The review queue drains: the freshness recheck leaves reviewer calls for the
// inbox, a failed call is retried once, whole-file citations share a call, and
// a batch sees related accepted memory and only text from this checkout.
//
// Hermetic: temp git repositories and a local stub reviewer that logs requests.
import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { withAiOff } from './helpers/policy.mjs';
import { runAutoReview } from '../lib/memory/auto-review.mjs';
import { storedVerification, verifyRecordEvidence } from '../lib/memory/evidence-verify.mjs';
import { compactFreshnessEvents } from '../lib/memory/freshness-state.mjs';
import { checkFreshness, recheckFreshness } from '../lib/memory/freshness.mjs';
import { defaultPolicy } from '../lib/memory/policy.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { runUpkeep } from '../lib/memory/upkeep.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const T0 = '2026-09-01T10:00:00Z';
const NOW = new Date('2026-09-10T12:00:00Z');
const dirs = [];
test.after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

const STUB = `
import { appendFileSync, readFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
const candidates = input.request.kind === 'batch_review' ? input.request.candidates : null;
appendFileSync(new URL('./ai-requests.jsonl', import.meta.url), JSON.stringify({
  batch: Boolean(candidates),
  ids: candidates ? candidates.map(({ id }) => id) : [input.request.candidate.id],
  text: input.input,
}) + '\\n');
const { confidence } = JSON.parse(readFileSync(new URL('./ai-mode.json', import.meta.url), 'utf8'));
const verdict = { verdict: 'supports', confidence, reason: 'The text states it.' };
if (confidence === null) process.stdout.write('no idea');
else process.stdout.write(JSON.stringify(candidates ? { verdicts: candidates.map(({ id }) => ({ id, ...verdict })) } : verdict));
`;

async function git(cwd, ...args) {
  await execFile('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd });
}

const steps = (name, count, tail = '') => `# ${name}\n${Array.from({ length: count }, (_, i) => `${name} ${i} runs scripts/${name}${i}.sh${tail}.\n`).join('')}`;
const answer = (root, confidence) => writeFile(join(root, 'ai-mode.json'), JSON.stringify({ confidence }));
const save = (root, name, records) => writeFile(join(root, '.mnema', name), records.map((item) => `${JSON.stringify(item)}\n`).join(''));
const load = async (root, name) => (await readFile(join(root, name), 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
const requests = (root) => load(root, 'ai-requests.jsonl');

async function project(ai = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-queue-'));
  dirs.push(root);
  await git(root, 'init', '-q', '-b', 'main');
  await mkdir(join(root, 'docs'));
  await writeFile(join(root, 'docs', 'old.md'), steps('old', 6));
  await writeFile(join(root, 'docs', 'new.md'), steps('new', 6));
  await git(root, 'add', '-A');
  await git(root, 'commit', '-qm', 'docs');
  await initMemoryProject(root, { now: new Date(T0), setup: false });
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify(withAiOff({
    ...defaultPolicy(),
    auto_review: { ai: { provider: 'command', command: ['node', 'ai-stub.mjs'], concurrency: 1, ...ai } },
    upkeep: { steps: ['freshness', 'auto-review'] },
  })));
  await writeFile(join(root, 'ai-stub.mjs'), STUB);
  await answer(root, 0.95);
  return root;
}

function candidate(name, i, overrides = {}) {
  return {
    schema_version: 'project-memory.event.v1', id: `mem_${name}_${i}`, type: 'workflow', scope: 'project',
    subject: `${name} step ${i}`, statement: `${name} step ${i} runs scripts/${name}${i}.sh.`, status: 'candidate',
    valid_from: T0, valid_until: null, supersedes: [], superseded_by: [],
    evidence: [{ kind: 'file', ref: `docs/${name}.md:${i + 2}`, quote: `scripts/${name}${i}.sh`, observed_at: T0 }],
    confidence: 'medium', review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null }, tags: [], created_by: 'agent', created_at: T0,
    ...overrides,
  };
}
const many = (name, count, overrides) => Array.from({ length: count }, (_, i) => candidate(name, i, overrides));

// Accepted records whose doc was edited afterwards, so each waits for a recheck.
async function stale(root, candidates) {
  const accepted = [];
  for (const item of candidates) {
    const verification = storedVerification(await verifyRecordEvidence(root, item, { now: new Date(T0) }));
    accepted.push({ ...item, status: 'accepted', review: { state: 'reviewed', reviewed_by: 'auto', reviewed_at: T0, verification } });
  }
  await save(root, 'events.jsonl', accepted);
  await writeFile(join(root, 'docs', 'old.md'), steps('old', 6, ' --all'));
  const flagged = await checkFreshness(root, { now: NOW });
  assert.equal(flagged.possibly_stale.length, candidates.length);
}

const recheck = async (root) => {
  const result = await recheckFreshness(root, { now: NOW });
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  return result.counts;
};

test('upkeep leaves half the reviewer calls for candidates that wait, and none when nothing waits', async () => {
  const perStep = async (inbox, calls = 4) => {
    const root = await project({ max_reviews_per_run: calls, batch_size: 1 });
    await stale(root, many('old', 6));
    await save(root, 'inbox.jsonl', inbox);
    const result = await runUpkeep(root, { now: NOW });
    assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
    const ids = (await requests(root)).flatMap((request) => request.ids);
    return [ids.filter((id) => id.startsWith('mem_old')).length, ids.filter((id) => id.startsWith('mem_new')).length];
  };
  assert.deepEqual(await perStep(many('new', 4)), [2, 2]);
  assert.deepEqual(await perStep([]), [4, 0]);
  assert.deepEqual(await perStep(many('new', 4), 1), [0, 1], 'a single call goes to a waiting candidate');
});

test('a failed recheck call is retried once, then the flag stands', async () => {
  const root = await project();
  await stale(root, many('old', 1));
  await answer(root, null);
  assert.equal((await recheck(root)).escalated, 1);
  assert.equal((await recheck(root)).escalated, 1, 'one retry');
  assert.equal((await recheck(root)).unchanged, 1, 'no third call');
  assert.equal((await requests(root)).length, 2);
  // Compaction keeps only the last escalation; it still says that it was the retry.
  await save(root, 'freshness.jsonl', compactFreshnessEvents(await load(root, '.mnema/freshness.jsonl'), new Set(['mem_old_0'])));
  assert.equal((await recheck(root)).unchanged, 1);

  const recovered = await project();
  await stale(recovered, many('old', 1));
  await answer(recovered, null);
  await recheck(recovered);
  await answer(recovered, 0.95);
  assert.equal((await recheck(recovered)).reconfirmed, 1);
});

test('records that cite a whole file share a call when their quote is in one place', async () => {
  const root = await project();
  const whole = many('old', 3).map((item) => ({ ...item, evidence: [{ ...item.evidence[0], ref: 'docs/old.md' }] }));
  const repeated = candidate('old', 3, { evidence: [{ kind: 'file', ref: 'docs/old.md', quote: 'runs scripts/old', observed_at: T0 }] });
  await stale(root, [...whole, repeated]);
  assert.equal((await recheck(root)).reconfirmed, 4);
  const calls = (await requests(root)).map(({ batch, ids }) => [batch, ids.sort()]).sort();
  assert.deepEqual(calls, [[false, ['mem_old_3']], [true, ['mem_old_0', 'mem_old_1', 'mem_old_2']]]);
});

test('a recheck supports a high-risk record at the confidence that would accept it', async () => {
  const root = await project();
  await stale(root, many('old', 1, { type: 'decision' }));
  await answer(root, 0.75);
  assert.equal((await recheck(root)).reconfirmed, 1);
  const unsure = await project();
  await stale(unsure, many('old', 1, { type: 'decision' }));
  await answer(unsure, 0.5);
  assert.equal((await recheck(unsure)).escalated, 1);
});

test('a candidate from an unmerged branch is checked against that branch, in a call of its own', async () => {
  const root = await project();
  await git(root, 'checkout', '-qb', 'feature');
  await writeFile(join(root, 'docs', 'new.md'), steps('new', 6).replace('scripts/new0.sh', 'scripts/renamed.sh'));
  await git(root, 'commit', '-qam', 'rename');
  await git(root, 'checkout', '-q', 'main');
  const branch = candidate('branch', 0, {
    origin_branch: 'feature', statement: 'Step 0 runs scripts/renamed.sh.',
    evidence: [{ kind: 'file', ref: 'docs/new.md:2', quote: 'scripts/renamed.sh', observed_at: T0 }],
  });
  await save(root, 'inbox.jsonl', [branch, ...many('new', 3).slice(1)]);
  const result = await runAutoReview(root, { now: NOW });
  assert.equal(result.counts.accepted, 3, result.text);
  const calls = await requests(root);
  assert.deepEqual(calls.map(({ batch, ids }) => [batch, ids.sort()]).sort(), [[false, ['mem_branch_0']], [true, ['mem_new_1', 'mem_new_2']]]);
  assert.match(calls.find(({ batch }) => !batch).text, /new 0 runs scripts\/renamed\.sh/);
});

test('a batch shows the accepted memory its candidates may conflict with', async () => {
  const root = await project();
  await save(root, 'events.jsonl', [candidate('kept', 0, {
    subject: 'new step 1', statement: 'new step 1 runs scripts/other.sh, never scripts/new1.sh.', status: 'accepted',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 }, evidence: [{ kind: 'file', ref: 'docs/new.md:3', observed_at: T0 }],
  })]);
  await save(root, 'inbox.jsonl', many('new', 3));
  await runAutoReview(root, { now: NOW });
  const batch = (await requests(root)).find((request) => request.batch);
  const data = JSON.parse(batch.text.replace(/^<review_data>\n/, '').replace(/\n<\/review_data>$/, ''));
  assert.deepEqual(data.accepted_memory.map(({ id, statement }) => [id, statement]), [['mem_kept_0', 'new step 1 runs scripts/other.sh, never scripts/new1.sh.']]);
  assert.equal(data.accepted_memory_omitted, 0);
});
