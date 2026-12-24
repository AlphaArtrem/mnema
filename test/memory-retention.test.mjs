// Store growth and write cost (review slice S3): append-only supersession,
// freshness compaction, the cold archive, cache pruning, the once-a-day
// retention upkeep step, and the killed-run back-off.
import { execFile as execFileCallback, spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { appendInboxRecords, appendMemoryRecords, initMemoryProject, memoryPaths, readMemoryCorpus, readMemoryLedger } from '../lib/memory/store.mjs';
import { foldSupersession } from '../lib/memory/latest-wins.mjs';
import { currentStage, pickCurrent, writeStageOrHandoff } from '../lib/memory/stage-handoff.mjs';
import { writeAttempt } from '../lib/memory/attempts.mjs';
import { buildFreshnessEvent, foldFreshness, repeatsFreshnessState } from '../lib/memory/freshness-state.mjs';
import {
  ARCHIVE_FILENAME,
  archiveInactive,
  compactFreshness,
  findArchived,
  pruneCaches,
  readArchivedIds,
  retentionIsDue,
} from '../lib/memory/retention.mjs';
import { runUpkeep, upkeepIsDue, UPKEEP_ATTEMPT_FILENAME, UPKEEP_RECORD_SCHEMA } from '../lib/memory/upkeep.mjs';
import { normalizeUpkeepConfig } from '../lib/memory/upkeep-config.mjs';

process.env.MNEMA_DISCOVERY = 'off';
const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const T0 = '2026-01-01T10:00:00Z';
const NOW = new Date('2026-06-01T00:00:00Z');
const FP = (n) => `sha256:${String(n).padStart(64, '0')}`;

function record(overrides) {
  return {
    schema_version: 'project-memory.event.v1',
    id: 'mem_test_0001',
    type: 'decision',
    scope: 'project',
    subject: 'test subject',
    statement: 'Test statement.',
    status: 'accepted',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [
      { kind: 'file', ref: 'docs/a.md:1', quote: 'alpha', observed_at: T0 },
      { kind: 'file', ref: 'docs/b.md:1', quote: 'beta', observed_at: T0 },
    ],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 },
    tags: [],
    created_by: 'human',
    created_at: T0,
    ...overrides,
  };
}

function rejected(id, at = T0) {
  return record({ id, status: 'rejected', valid_until: at, review: { state: 'rejected', reviewed_by: 'agent', reviewed_at: at }, created_by: 'importer' });
}

function jsonl(records) {
  return records.length > 0 ? `${records.map((item) => JSON.stringify(item)).join('\n')}\n` : '';
}

async function project(records = [], freshness = []) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-retention-'));
  const paths = await initMemoryProject(root);
  await writeFile(paths.events, jsonl(records));
  if (freshness.length > 0) await writeFile(paths.freshness, jsonl(freshness));
  return root;
}

async function rawLines(path) {
  try {
    return (await readFile(path, 'utf8')).split('\n').filter(Boolean);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function cli(args) {
  try {
    const { stdout, stderr } = await execFile(process.execPath, [cliPath, ...args], { env: { ...process.env, MNEMA_SCHEDULE: 'off' } });
    return { code: 0, stdout, stderr };
  } catch (error) {
    if (typeof error.code !== 'number') throw error;
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

// Folded freshness state as plain data, so two folds compare with deepEqual.
function plainStates(states) {
  return [...states.entries()].map(([id, state]) => [id, Object.fromEntries(Object.entries(state).map(([key, value]) => [key, value instanceof Map ? [...value.entries()] : value]))]);
}

// ---------------------------------------------------------------------------
// 1. Append-only supersession

test('foldSupersession leaves an old ledger with in-place backlinks unchanged', () => {
  const old = record({ id: 'mem_s_1', type: 'state', status: 'superseded', valid_until: '2026-01-02T00:00:00Z', superseded_by: ['mem_s_2'] });
  const next = record({ id: 'mem_s_2', type: 'state', valid_from: '2026-01-02T00:00:00Z', supersedes: ['mem_s_1'] });
  const records = [old, next];
  assert.deepEqual(foldSupersession(records), records);
});

// A stage record as stage-handoff.mjs writes it (the latest-wins shape).
function stageRecord(overrides) {
  return record({ type: 'state', subject: 'project stage', created_by: 'agent', tags: ['stage'], review: { state: 'reviewed', reviewed_by: 'auto', reviewed_at: T0 }, evidence: [{ kind: 'conversation', ref: 'cli: mnema stage', observed_at: T0 }], ...overrides });
}

test('foldSupersession derives the backlink, status and end time an append-only write leaves out', () => {
  const old = stageRecord({ id: 'mem_s_1' });
  const next = stageRecord({ id: 'mem_s_2', valid_from: '2026-01-02T00:00:00Z', supersedes: ['mem_s_1'] });
  const [folded, kept] = foldSupersession([old, next]);
  assert.equal(folded.status, 'superseded');
  assert.deepEqual(folded.superseded_by, ['mem_s_2']);
  assert.equal(folded.valid_until, '2026-01-02T00:00:00Z');
  assert.equal(kept, next);
  assert.equal(old.status, 'accepted', 'the input record is not mutated');
});

test('foldSupersession ignores candidates and rejected records that name a supersedes target', () => {
  const current = stageRecord({ id: 'mem_s_1' });
  const proposal = stageRecord({ id: 'mem_c_1', status: 'candidate', review: { state: 'unreviewed', reviewed_by: 'auto', reviewed_at: null }, supersedes: ['mem_s_1'] });
  const refused = stageRecord({ id: 'mem_r_1', status: 'rejected', review: { state: 'rejected', reviewed_by: 'auto', reviewed_at: T0 }, supersedes: ['mem_s_1'] });
  const [folded] = foldSupersession([current, proposal, refused]);
  assert.equal(folded.status, 'accepted');
  assert.deepEqual(folded.superseded_by, []);
});

test('re-recording the stage appends one line and never rewrites the old one', async () => {
  const root = await project();
  const { events } = memoryPaths(root);
  await writeStageOrHandoff(root, 'state', 'one', { now: new Date('2026-02-01T00:00:00Z') });
  const before = await readFile(events, 'utf8');
  const beforeIno = (await stat(events)).ino;
  const second = await writeStageOrHandoff(root, 'state', 'two', { now: new Date('2026-02-02T00:00:00Z') });
  assert.equal(second.changed, true);
  const after = await readFile(events, 'utf8');
  assert.ok(after.startsWith(before), 'the old bytes are a prefix: nothing was rewritten');
  assert.equal((await stat(events)).ino, beforeIno, 'an append keeps the inode');
  assert.equal(after.split('\n').filter(Boolean).length, 2);

  const ledger = await readMemoryLedger(root);
  const [old, next] = ledger.records;
  assert.equal(old.status, 'superseded');
  assert.deepEqual(old.superseded_by, [next.id]);
  assert.equal((await currentStage(root)).text, 'two');
  assert.equal((await cli(['validate', '--root', root])).code, 0);

  // A third write chains on the derived state.
  await writeStageOrHandoff(root, 'state', 'three', { now: new Date('2026-02-03T00:00:00Z') });
  const chain = (await readMemoryLedger(root)).records;
  assert.deepEqual(chain.map((item) => item.status), ['superseded', 'superseded', 'accepted']);
  assert.equal((await currentStage(root)).text, 'three');
  assert.equal((await cli(['validate', '--root', root])).code, 0);
});

test('an old ledger with in-place backlinks keeps working when new writes append', async () => {
  const old = stageRecord({ id: 'mem_stage_0001', statement: 'zero', status: 'superseded', valid_until: '2026-01-02T00:00:00Z', superseded_by: ['mem_stage_0002'] });
  const mid = { ...old, id: 'mem_stage_0002', statement: 'one', status: 'accepted', valid_from: '2026-01-02T00:00:00Z', valid_until: null, supersedes: ['mem_stage_0001'], superseded_by: [] };
  const root = await project([old, mid]);
  const written = await writeStageOrHandoff(root, 'state', 'two', { now: new Date('2026-02-01T00:00:00Z') });
  assert.equal(written.ok, true, JSON.stringify(written.diagnostics));
  assert.equal((await currentStage(root)).text, 'two');
  const records = (await readMemoryLedger(root)).records;
  assert.deepEqual(records.map((item) => item.status), ['superseded', 'superseded', 'accepted']);
  assert.equal((await cli(['validate', '--root', root])).code, 0);
  // Ordinary appends still validate the folded ledger.
  const appended = await appendMemoryRecords(root, [record({ id: 'mem_test_0099' })]);
  assert.deepEqual(appended.diagnostics, []);
});

test('foldSupersession completes only latest-wins links: a one-sided link on a decision stays broken', async () => {
  const target = record({ id: 'mem_d_1' });
  const orphan = record({ id: 'mem_d_2', valid_from: '2026-01-02T00:00:00Z', supersedes: ['mem_d_1'] });
  const records = [target, orphan];
  assert.equal(foldSupersession(records), records);
  const root = await project(records);
  const result = await cli(['validate', '--root', root]);
  assert.notEqual(result.code, 0);
  assert.match(result.stdout + result.stderr, /ledger\.supersession_link/);
});

test('a latest-wins record folds only same-kind latest-wins targets: a spoofed stage cannot retire a trap', async () => {
  const trap = record({ id: 'mem_trap_1', type: 'trap', subject: 'deploy wipes prod' });
  const handoff = stageRecord({ id: 'mem_h_1', type: 'handoff', subject: 'session handoff', tags: ['handoff'] });
  const spoof = stageRecord({ id: 'mem_s_9', valid_from: '2026-01-02T00:00:00Z', supersedes: ['mem_trap_1', 'mem_h_1'] });
  const records = [trap, handoff, spoof];
  assert.equal(foldSupersession(records), records, 'nothing is derived');
  const root = await project(records);
  const result = await cli(['validate', '--root', root]);
  assert.notEqual(result.code, 0);
  assert.match(result.stdout + result.stderr, /ledger\.supersession_link/);

  // Attempts close only attempts of the same thread.
  const attempt = (id, thread, extra = {}) => stageRecord({ id, type: 'experiment', subject: `attempt ${thread}: relay`, tags: ['attempt', 'running', 'agent-recorded'], ...extra });
  const cross = [attempt('mem_a_1', 'speed'), attempt('mem_a_2', 'cost', { supersedes: ['mem_a_1'] })];
  assert.equal(foldSupersession(cross), cross);
  const same = [attempt('mem_a_1', 'speed'), attempt('mem_a_3', 'speed', { supersedes: ['mem_a_1'] })];
  assert.equal(foldSupersession(same)[0].status, 'superseded');
});

test('two current stages (a merge of two branches): the newest is current and the next write closes both', async () => {
  const base = stageRecord({ id: 'mem_stage_0001', statement: 'base', created_at: '2026-01-01T00:00:00Z' });
  const fromMain = stageRecord({ id: 'mem_stage_0002', statement: 'from main', valid_from: '2026-01-03T00:00:00Z', created_at: '2026-01-03T00:00:00Z', supersedes: ['mem_stage_0001'] });
  const fromBranch = stageRecord({ id: 'mem_stage_0003', statement: 'from branch', valid_from: '2026-01-02T00:00:00Z', created_at: '2026-01-02T00:00:00Z', supersedes: ['mem_stage_0001'] });
  // The merged-in branch line comes last but is older.
  const root = await project([base, fromMain, fromBranch]);
  assert.equal(pickCurrent(foldSupersession([base, fromMain, fromBranch]), 'state').statement, 'from main');
  assert.equal((await currentStage(root)).text, 'from main');
  const written = await writeStageOrHandoff(root, 'state', 'after merge', { now: new Date('2026-02-01T00:00:00Z') });
  assert.equal(written.changed, true);
  const states = (await readMemoryLedger(root)).records.filter((item) => item.type === 'state');
  assert.deepEqual(states.filter((item) => item.status === 'accepted').map((item) => item.statement), ['after merge']);
  assert.deepEqual([...states.at(-1).supersedes].sort(), ['mem_stage_0002', 'mem_stage_0003']);
  assert.equal((await cli(['validate', '--root', root])).code, 0);
});

test('two current attempts of one idea (a merge of two branches): the next write closes both', async () => {
  const root = await project();
  const first = await writeAttempt(root, { thread: 'speed', idea: 'relay', verdict: 'disproved', result: 'slower' }, { now: new Date('2026-02-01T00:00:00Z') });
  assert.equal(first.ok, true, JSON.stringify(first.diagnostics));
  const { events } = memoryPaths(root);
  const [original] = (await rawLines(events)).map((line) => JSON.parse(line));
  // The other branch recorded the same idea independently (no supersedes link between them).
  const twin = { ...original, id: 'mem_attempt_twin00000001', statement: original.statement.replace('slower', 'faster'), tags: original.tags.map((tag) => (tag === 'disproved' ? 'confirmed' : tag)), created_at: '2026-02-02T00:00:00Z', valid_from: '2026-02-02T00:00:00Z' };
  await writeFile(events, `${await readFile(events, 'utf8')}${JSON.stringify(twin)}\n`);
  const next = await writeAttempt(root, { thread: 'speed', idea: 'relay', verdict: 'inconclusive', result: 'mixed' }, { now: new Date('2026-02-03T00:00:00Z') });
  assert.equal(next.ok, true, JSON.stringify(next.diagnostics));
  const current = (await readMemoryLedger(root)).records.filter((item) => item.type === 'experiment' && item.status === 'accepted');
  assert.equal(current.length, 1);
  assert.deepEqual([...current[0].supersedes].sort(), [original.id, twin.id].sort());
  assert.equal((await cli(['validate', '--root', root])).code, 0);
});

test('federated search reads a project that re-recorded its stage', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'mnema-fed-'));
  const a = join(parent, 'a');
  const b = join(parent, 'b');
  await mkdir(a);
  await mkdir(b);
  await initMemoryProject(a);
  await initMemoryProject(b);
  await writeStageOrHandoff(a, 'state', 'first stage of a', { now: new Date('2026-02-01T00:00:00Z') });
  await writeStageOrHandoff(a, 'state', 'second stage of a', { now: new Date('2026-02-02T00:00:00Z') });
  await patchPolicy(b, (policy) => { policy.sharing = { ...(policy.sharing ?? {}), federated_projects: [{ name: 'a', root: '../a' }] }; });
  const result = await cli(['search', 'stage', '--federated', '--root', b]);
  assert.doesNotMatch(result.stdout + result.stderr, /supersession_link|Source unavailable/);
});

// ---------------------------------------------------------------------------
// 2. Freshness

function freshnessFixture() {
  const target = record({ id: 'mem_f_1' });
  const other = record({ id: 'mem_f_2' });
  const at = (minute) => `2026-03-01T10:${String(minute).padStart(2, '0')}:00Z`;
  const entry = (index, klass, ref, fp) => ({ index, kind: 'file', class: klass, ref, fingerprint: fp, reason: 'r' });
  const events = [
    buildFreshnessEvent({ recordId: 'mem_f_1', event: 'baseline', at: at(0), head: null, reason: 'b', evidence: [entry(0, 'fresh', 'docs/a.md:1', FP(1)), entry(1, 'fresh', 'docs/b.md:1', FP(2))] }),
    buildFreshnessEvent({ recordId: 'mem_f_2', event: 'baseline', at: at(0), head: null, reason: 'b', evidence: [entry(0, 'fresh', 'docs/a.md:9', FP(9))] }),
  ];
  for (let line = 2; line < 30; line += 1) {
    events.push(buildFreshnessEvent({ recordId: 'mem_f_1', event: 'reanchor', at: at(line), head: null, reason: 'moved', evidence: [entry(0, 'moved', `docs/a.md:${line}`, FP(1)), entry(1, 'fresh', 'docs/b.md:1', FP(2))] }));
  }
  events.push(buildFreshnessEvent({ recordId: 'mem_f_1', event: 'needs_recheck', at: at(40), head: null, reason: 'changed', evidence: [entry(0, 'fresh', 'docs/a.md:29', FP(1)), entry(1, 'changed', 'docs/b.md:1', FP(3))] }));
  events.push(buildFreshnessEvent({ recordId: 'mem_f_1', event: 'verify', at: at(50), head: null, reason: 'back', evidence: [entry(0, 'fresh', 'docs/a.md:29', FP(1)), entry(1, 'fresh', 'docs/b.md:1', FP(2))] }));
  events.push(buildFreshnessEvent({ recordId: 'mem_f_2', event: 'reanchor', at: at(51), head: null, reason: 'moved', evidence: [entry(0, 'moved', 'docs/a.md:10', FP(9))] }));
  return { ledger: [target, other], events };
}

test('compactFreshness keeps the folded state identical and drops superseded history', async () => {
  const { ledger, events } = freshnessFixture();
  const orphan = buildFreshnessEvent({ recordId: 'mem_gone_1', event: 'baseline', at: '2026-03-01T09:00:00Z', head: null, reason: 'b', evidence: [] });
  const root = await project(ledger, [...events, orphan]);
  const before = plainStates(foldFreshness(ledger, events));

  const result = await compactFreshness(root);
  assert.equal(result.ok, true);
  assert.equal(result.before, events.length + 1);
  assert.ok(result.after < 10, `kept ${result.after} rows`);
  const kept = (await rawLines(memoryPaths(root).freshness)).map((line) => JSON.parse(line));
  assert.equal(kept.length, result.after);
  assert.ok(!kept.some((event) => event.record_id === 'mem_gone_1'), 'rows for records not in the ledger are dropped');
  assert.deepEqual(plainStates(foldFreshness(ledger, kept)), before);
  assert.equal((await cli(['validate', '--root', root])).code, 0);

  // A second compaction has nothing left to drop.
  const again = await compactFreshness(root);
  assert.equal(again.after, again.before);
});

test('repeatsFreshnessState spots an event that would not move the state', () => {
  const { ledger, events } = freshnessFixture();
  const states = foldFreshness(ledger, events);
  const last = events.at(-1);
  assert.equal(repeatsFreshnessState(states.get('mem_f_2'), 'reanchor', last.evidence), true);
  const moved = last.evidence.map((item) => ({ ...item, ref: 'docs/a.md:11' }));
  assert.equal(repeatsFreshnessState(states.get('mem_f_2'), 'reanchor', moved), false);
  assert.equal(repeatsFreshnessState(states.get('mem_f_2'), 'needs_recheck', last.evidence), false);
});

// ---------------------------------------------------------------------------
// 3. Cold archive

function archiveFixture() {
  const old = '2026-01-05T00:00:00Z';
  const recent = '2026-05-25T00:00:00Z';
  return [
    rejected('mem_rej_old', old),
    rejected('mem_rej_new', recent),
    // An old superseded record whose replacement is current: the link keeps it hot.
    record({ id: 'mem_sup_linked', status: 'superseded', valid_until: old, superseded_by: ['mem_cur_1'] }),
    record({ id: 'mem_cur_1', valid_from: old, supersedes: ['mem_sup_linked'] }),
    // A fully inactive chain: both ends superseded long ago, nothing current links to it.
    record({ id: 'mem_chain_a', status: 'superseded', valid_until: old, superseded_by: ['mem_chain_b'] }),
    record({ id: 'mem_chain_b', status: 'superseded', valid_until: old, supersedes: ['mem_chain_a'], superseded_by: [] }),
    record({ id: 'mem_retired_1', type: 'script', status: 'retired', valid_until: old }),
  ];
}

test('archiveInactive moves old rejected and unlinked superseded records to the cold archive', async () => {
  const records = archiveFixture();
  // chain_b is superseded with no superseded_by link; make it valid by status.
  records[5].superseded_by = [];
  records[5].status = 'superseded';
  const fresh = [buildFreshnessEvent({ recordId: 'mem_rej_old', event: 'baseline', at: '2026-01-02T00:00:00Z', head: null, reason: 'b', evidence: [{ index: 0, kind: 'file', class: 'fresh', ref: 'docs/a.md:1', fingerprint: FP(1), reason: 'r' }] }),
    buildFreshnessEvent({ recordId: 'mem_cur_1', event: 'baseline', at: '2026-01-02T00:00:00Z', head: null, reason: 'b', evidence: [{ index: 0, kind: 'file', class: 'fresh', ref: 'docs/a.md:1', fingerprint: FP(1), reason: 'r' }] })];
  const root = await project(records, fresh);
  const paths = memoryPaths(root);
  const linesBefore = await rawLines(paths.events);

  const result = await archiveInactive(root, { olderThanDays: 30, now: NOW });
  assert.equal(result.ok, true);
  assert.deepEqual([...result.archived].sort(), ['mem_chain_a', 'mem_chain_b', 'mem_rej_old']);

  const hot = await rawLines(paths.events);
  const archived = await rawLines(join(paths.dir, ARCHIVE_FILENAME));
  assert.equal(hot.length + archived.length, linesBefore.length);
  for (const line of hot) assert.ok(linesBefore.includes(line), 'kept lines are byte-for-byte');
  for (const line of archived) assert.ok(linesBefore.includes(line), 'archived lines are byte-for-byte');
  assert.deepEqual(hot.map((line) => JSON.parse(line).id), ['mem_rej_new', 'mem_sup_linked', 'mem_cur_1', 'mem_retired_1']);
  const freshIds = (await rawLines(paths.freshness)).map((line) => JSON.parse(line).record_id);
  assert.deepEqual(freshIds, ['mem_cur_1'], 'freshness rows of archived records go too');

  assert.equal((await cli(['validate', '--root', root])).code, 0);
  assert.equal((await findArchived(root, 'mem_rej_old')).status, 'rejected');
  assert.equal(await findArchived(root, 'mem_cur_1'), null);
  assert.deepEqual([...await readArchivedIds(root)].sort(), ['mem_chain_a', 'mem_chain_b', 'mem_rej_old']);

  // Archived ids still count as known: a re-import skips them, a direct append refuses them.
  const reimport = await appendInboxRecords(root, [record({ id: 'mem_rej_old', status: 'candidate', review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null } })], { skipExisting: true });
  assert.equal(reimport.appended, 0);
  assert.equal(reimport.skipped, 1);
  const direct = await appendMemoryRecords(root, [record({ id: 'mem_chain_a' })]);
  assert.equal(direct.appended, 0);
  assert.ok(direct.diagnostics.some((item) => item.code === 'ledger.duplicate_id'));

  // A second run finds nothing more and leaves the archive as it was.
  const again = await archiveInactive(root, { olderThanDays: 30, now: NOW });
  assert.deepEqual(again.archived, []);
  assert.equal((await rawLines(join(paths.dir, ARCHIVE_FILENAME))).length, 3);
});

test('a crash in the middle of archiving recovers to a consistent store', async () => {
  const records = archiveFixture();
  records[5].superseded_by = [];
  const root = await project(records);
  const paths = memoryPaths(root);
  const ids = records.map((item) => item.id).sort();
  const script = `import { archiveInactive } from ${JSON.stringify(fromRepoRoot('lib', 'memory', 'retention.mjs'))};\nawait archiveInactive(${JSON.stringify(root)}, { olderThanDays: 30, now: new Date(${JSON.stringify(NOW.toISOString())}) });`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, MNEMA_TEST_CRASH: 'retention-archive:after-step-1' }, stdio: 'ignore' });
  const signal = await new Promise((resolve) => child.on('close', (_code, sig) => resolve(sig)));
  assert.equal(signal, 'SIGKILL');
  // The next reader recovers the journal (roll forward).
  const corpus = await readMemoryCorpus(root);
  assert.deepEqual(corpus.diagnostics, []);
  const hot = (await rawLines(paths.events)).map((line) => JSON.parse(line).id);
  const cold = (await rawLines(join(paths.dir, ARCHIVE_FILENAME))).map((line) => JSON.parse(line).id);
  assert.deepEqual([...hot, ...cold].sort(), ids, 'every id is in exactly one of the two files');
  assert.equal((await cli(['validate', '--root', root])).code, 0);
});

async function patchPolicy(root, patch) {
  const { policy } = memoryPaths(root);
  const text = await readFile(policy, 'utf8');
  const parsed = JSON.parse(text.split('\n').filter((line) => !line.startsWith('#')).join('\n'));
  patch(parsed);
  await writeFile(policy, `${JSON.stringify(parsed, null, 2)}\n`);
}

function writePolicySteps(root, steps) {
  return patchPolicy(root, (policy) => { policy.upkeep = { ...(policy.upkeep ?? {}), steps }; });
}

// ---------------------------------------------------------------------------
// 4. Cache pruning

test('pruneCaches removes old backups and unused embedding files, never following symlinks', async () => {
  const root = await project();
  await patchPolicy(root, (policy) => {
    policy.retrieval = { ...(policy.retrieval ?? {}), adapters: { ...(policy.retrieval?.adapters ?? {}), embeddings: { enabled: true, provider: 'auto' } } };
  });
  const { cache } = memoryPaths(root);
  const outside = await mkdtemp(join(tmpdir(), 'mnema-outside-'));
  await writeFile(join(outside, 'keep.txt'), 'x');
  const dirs = ['migrate-backup-2026-01-01T00-00-00-000Z', 'migrate-backup-2026-02-01T00-00-00-000Z', 'migrate-backup-2026-05-30T00-00-00-000Z', 'pre-switch-20260101T000000Z', 'pre-upgrade-20260101T000000Z', 'pre-upgrade-20260102T000000Z', 'notes-backup-2020'];
  for (const name of dirs) {
    await mkdir(join(cache, name), { recursive: true });
    await writeFile(join(cache, name, 'events.jsonl'), 'x'.repeat(100));
  }
  await symlink(outside, join(cache, 'pre-switch-20200101T000000Z'));
  const embeddings = join(cache, 'embeddings');
  await mkdir(embeddings, { recursive: true });
  await writeFile(join(embeddings, 'auto-provider.json'), `${JSON.stringify({ schema: 'project-memory.embeddings-auto.v1', provider: 'lmstudio', key: 'k', base_url: 'http://127.0.0.1:1234/v1', model: 'm', resolved_at: T0 })}\n`);
  const old = new Date('2026-01-01T00:00:00Z');
  for (const name of ['lmstudio.vec', 'lmstudio.idx.json', 'local.vec', 'local.idx.json', 'ollama.vec', 'ollama.idx.json']) {
    await writeFile(join(embeddings, name), 'v');
    await utimes(join(embeddings, name), old, old);
  }

  const result = await pruneCaches(root, { keepDays: 14, now: NOW });
  assert.equal(result.ok, true);
  const left = (await readdir(cache)).sort();
  assert.ok(!left.includes('migrate-backup-2026-01-01T00-00-00-000Z'));
  assert.ok(!left.includes('migrate-backup-2026-02-01T00-00-00-000Z'));
  assert.ok(left.includes('migrate-backup-2026-05-30T00-00-00-000Z'), 'young backups stay');
  // Hand- or session-made copies are never removed automatically, only reported.
  for (const name of ['pre-switch-20260101T000000Z', 'pre-upgrade-20260101T000000Z', 'pre-upgrade-20260102T000000Z']) assert.ok(left.includes(name), name);
  assert.deepEqual(result.manual_candidates.map((item) => item.name).sort(), ['pre-switch-20260101T000000Z', 'pre-upgrade-20260101T000000Z', 'pre-upgrade-20260102T000000Z']);
  assert.ok(result.manual_candidates.every((item) => item.bytes > 0));
  assert.ok(left.includes('notes-backup-2020'), 'unknown names are never touched');
  assert.ok((await lstat(join(cache, 'pre-switch-20200101T000000Z'))).isSymbolicLink(), 'symlinks are skipped');
  assert.deepEqual(await readdir(outside), ['keep.txt']);
  assert.deepEqual((await readdir(embeddings)).sort(), ['auto-provider.json', 'lmstudio.idx.json', 'lmstudio.vec', 'local.idx.json', 'local.vec']);
  assert.ok(result.removed_bytes > 0);

  // keepNewest: false also drops the newest migrate backup once it is old; hand-made copies still stay.
  await mkdir(join(cache, 'migrate-backup-2026-03-01T00-00-00-000Z'));
  await rm(join(cache, 'migrate-backup-2026-05-30T00-00-00-000Z'), { recursive: true });
  await pruneCaches(root, { keepDays: 14, keepNewest: false, now: NOW });
  const after = await readdir(cache);
  assert.ok(!after.includes('migrate-backup-2026-03-01T00-00-00-000Z'));
  assert.ok(after.includes('pre-switch-20260101T000000Z'));
  assert.ok(after.includes('pre-upgrade-20260102T000000Z'));
});

// ---------------------------------------------------------------------------
// 5. Upkeep: retention once a day, killed runs back off


test('upkeep runs retention at most once a day', async () => {
  const root = await project([rejected('mem_rej_old', '2026-01-05T00:00:00Z'), record({ id: 'mem_keep_1' })]);
  await writePolicySteps(root, ['retention']);
  const first = await runUpkeep(root, { now: NOW });
  assert.equal(first.ok, true, JSON.stringify(first.diagnostics ?? first.errors));
  const step = first.steps.find((item) => item.name === 'retention');
  assert.equal(step.status, 'done', JSON.stringify(step));
  assert.equal(step.counts.archived, 1);
  assert.equal(await retentionIsDue(root, NOW), false);

  const second = await runUpkeep(root, { now: new Date(NOW.getTime() + 3600_000) });
  assert.equal(second.steps.find((item) => item.name === 'retention').status, 'skipped');
  assert.equal(await retentionIsDue(root, new Date(NOW.getTime() + 25 * 3600_000)), true);
});

test('a killed upkeep run backs catch-up off for a day instead of re-firing every session', async () => {
  const root = await project();
  const { cache } = memoryPaths(root);
  const config = normalizeUpkeepConfig({ catch_up_hours: 36 });
  await writeFile(join(cache, 'upkeep-last.json'), `${JSON.stringify({ schema: UPKEEP_RECORD_SCHEMA, started_at: '2026-05-25T00:00:00Z', finished_at: '2026-05-25T00:10:00Z' })}\n`);
  // A run started two days later and never finished (hard-stopped), and no live lock.
  await writeFile(join(cache, UPKEEP_ATTEMPT_FILENAME), `${JSON.stringify({ started_at: '2026-05-31T20:00:00Z', pid: 999999 })}\n`);
  const due = await upkeepIsDue(root, config, NOW);
  assert.equal(due.due, false);
  assert.match(due.reason, /did not finish/);
  assert.equal((await upkeepIsDue(root, config, new Date('2026-06-01T21:00:00Z'))).due, true);
});

test('a real upkeep run records its start and clears it when it finishes', async () => {
  const root = await project();
  await writePolicySteps(root, []);
  const result = await runUpkeep(root, { now: NOW });
  assert.equal(result.ok, true);
  const marker = JSON.parse(await readFile(join(memoryPaths(root).cache, UPKEEP_ATTEMPT_FILENAME), 'utf8'));
  assert.equal(typeof marker.started_at, 'string');
  assert.equal(marker.finished, true);
});

// ---------------------------------------------------------------------------
// 6. Reader under a lingering journal

test('readMemoryCorpus waits for a journal to clear and then reads once', async () => {
  const root = await project([record({ id: 'mem_test_0001' })]);
  const journal = join(memoryPaths(root).cache, 'journal.json');
  await writeFile(journal, '{}\n');
  setTimeout(() => {
    import('node:fs/promises').then(({ rm }) => rm(journal, { force: true })).catch((error) => { throw error; });
  }, 60);
  const corpus = await readMemoryCorpus(root);
  assert.deepEqual(corpus.diagnostics, []);
  assert.deepEqual(corpus.records.map((item) => item.id), ['mem_test_0001']);
});

// ---------------------------------------------------------------------------
// 7. Phase 3 Slice 1: cold-archive index, compact --apply, exact-statement dedup, doc_sync_mode

test('cold archive index caches byte offsets, rebuilds on size mismatch, and findArchived seeks directly', async () => {
  const { readColdArchiveIndex, coldArchiveIndexPath, COLD_ARCHIVE_INDEX_SCHEMA } = await import('../lib/memory/archive-index.mjs');
  const { readColdArchiveRecords } = await import('../lib/memory/store.mjs');
  const root = await project();
  const paths = memoryPaths(root);

  const rec1 = record({ id: 'mem_arch_utf8_1', statement: 'First archived → multi-byte UTF-8 — entry ✓.' });
  const rec2 = record({ id: 'mem_arch_utf8_2', type: 'trap', scope: 'file', subject: 'utf8 seek', statement: 'Second archived entry 🚀 after multi-byte bytes.' });
  await writeFile(paths.archive, jsonl([rec1, rec2]), 'utf8');

  const ids = await readArchivedIds(root);
  assert.deepEqual([...ids].sort(), ['mem_arch_utf8_1', 'mem_arch_utf8_2']);

  const idx = await readColdArchiveIndex(root);
  assert.equal(idx.schema, COLD_ARCHIVE_INDEX_SCHEMA);
  assert.equal(idx.count, 2);
  assert.equal(idx.archive_size, (await stat(paths.archive)).size);
  assert.equal(idx.entries.mem_arch_utf8_1.offset, 0);
  assert.ok(idx.entries.mem_arch_utf8_2.offset > 0);
  assert.equal(idx.entries.mem_arch_utf8_2.type, 'trap');
  assert.equal(idx.entries.mem_arch_utf8_2.scope, 'file');
  assert.equal(idx.entries.mem_arch_utf8_2.subject, 'utf8 seek');

  // Verify findArchived returns exact records using the byte index.
  assert.deepEqual(await findArchived(root, 'mem_arch_utf8_1'), rec1);
  assert.deepEqual(await findArchived(root, 'mem_arch_utf8_2'), rec2);
  assert.equal(await findArchived(root, 'mem_missing_999'), null);
  assert.deepEqual(await readColdArchiveRecords(root), [rec1, rec2]);

  // Append a 3rd record -> archive_size mismatches -> readArchivedIds rebuilds cache.
  const rec3 = record({ id: 'mem_arch_utf8_3', statement: 'Third appended archived record.' });
  await writeFile(paths.archive, jsonl([rec1, rec2, rec3]), 'utf8');
  const idsAfter = await readArchivedIds(root);
  assert.deepEqual([...idsAfter].sort(), ['mem_arch_utf8_1', 'mem_arch_utf8_2', 'mem_arch_utf8_3']);
  const idxAfter = JSON.parse(await readFile(coldArchiveIndexPath(root), 'utf8'));
  assert.equal(idxAfter.count, 3);
  assert.deepEqual(await findArchived(root, 'mem_arch_utf8_3'), rec3);
});

test('compact --apply --purge-doc-facts compacts a 10,000-record ledger with lineage, index, projections, and historical search', async () => {
  const { compactApply, needsSsotCompaction } = await import('../lib/memory/retention.mjs');
  const { validateMemoryRecord, validateMemoryRecords } = await import('../lib/memory/validate.mjs');
  const { sqliteAvailable } = await import('../lib/memory/indexer.mjs');

  const oldIso = '2026-01-05T00:00:00Z';
  const recentIso = '2026-05-25T00:00:00Z';
  const records = [];
  const freshness = [];

  // 1. 6,000 pure importer doc_facts (unreferenced -> purged)
  for (let i = 0; i < 6000; i += 1) {
    const id = `mem_import_doc_${String(i).padStart(5, '0')}`;
    records.push(record({
      id,
      type: 'decision',
      subject: `doc fact ${i}`,
      statement: `Imported doc fact number ${i} about legacy layout.`,
      created_by: 'importer',
      tags: ['doc-fact'],
    }));
  }

  // 2. 10 importer doc_facts referenced by surviving agent/human records or inbox candidates (must stay hot)
  for (let i = 0; i < 10; i += 1) {
    records.push(record({
      id: `mem_import_doc_ref_${i}`,
      subject: `referenced doc fact ${i}`,
      statement: `Referenced doc fact ${i} stays hot.`,
      created_by: 'importer',
      tags: ['doc-fact'],
    }));
  }

  // 3. 2,000 old superseded records:
  //    - 1,900 standalone old superseded records
  //    - 100 old superseded records superseded by surviving current agent records (migrates to archived_supersedes)
  for (let i = 0; i < 1900; i += 1) {
    records.push(record({
      id: `mem_old_sup_${String(i).padStart(4, '0')}`,
      status: 'superseded',
      valid_until: oldIso,
      superseded_by: [],
    }));
    freshness.push(buildFreshnessEvent({
      recordId: `mem_old_sup_${String(i).padStart(4, '0')}`,
      event: 'baseline',
      at: oldIso,
      head: null,
      reason: 'b',
      evidence: [],
    }));
  }
  for (let i = 0; i < 100; i += 1) {
    const oldId = `mem_chain_old_${i}`;
    const curId = `mem_chain_cur_${i}`;
    records.push(record({
      id: oldId,
      subject: `chain subject ${i}`,
      statement: `Old superseded chain statement ${i} alpha-needle.`,
      status: 'superseded',
      valid_until: oldIso,
      superseded_by: [curId],
    }));
    records.push(record({
      id: curId,
      subject: `chain subject ${i}`,
      statement: `Current replacement chain statement ${i}.`,
      valid_from: recentIso,
      supersedes: [oldId],
    }));
  }

  // 4. 1,000 rejected records (including one matching search needle to prove rejected stays excluded)
  for (let i = 0; i < 1000; i += 1) {
    records.push(rejected(`mem_rej_${String(i).padStart(4, '0')}`, i === 0 ? recentIso : oldIso));
  }
  records[records.length - 1000].statement = 'Rejected alpha-needle statement must never show in historical search.';

  // 5. 500 old retired records & 300 old expired records
  for (let i = 0; i < 500; i += 1) {
    records.push(record({
      id: `mem_old_ret_${String(i).padStart(4, '0')}`,
      type: 'script',
      scope: 'command',
      subject: `retired script ${i}`,
      statement: `Old retired script ${i}.`,
      status: 'retired',
      valid_until: oldIso,
    }));
  }
  for (let i = 0; i < 300; i += 1) {
    records.push(record({
      id: `mem_old_exp_${String(i).padStart(4, '0')}`,
      subject: `expired fact ${i}`,
      statement: `Old expired statement ${i} alpha-needle.`,
      status: 'accepted',
      valid_until: oldIso,
    }));
  }

  // 6. Surviving hot agent/human records referencing doc_facts + link consistency case
  //    (a recent superseded record <30d whose superseded_by points to a pure doc_fact keeps that doc_fact hot)
  records.push(record({
    id: 'mem_keep_doc_link',
    subject: 'link consistency',
    statement: 'Surviving agent record referencing doc_fact.',
    created_by: 'agent',
    review: {
      state: 'reviewed',
      reviewed_by: 'auto',
      reviewed_at: recentIso,
      auto_review: {
        decision: 'accept',
        tier: 'low',
        reason: 'ok',
        stages: [],
        model: null,
        ai: null,
        input_hash: FP(1),
        merged_into: 'mem_import_doc_ref_0',
      },
    },
  }));
  records.push(record({
    id: 'mem_recent_sup',
    subject: 'recent sup',
    statement: 'Recently superseded (<30d), superseded_by points to doc_fact ref 1.',
    status: 'superseded',
    valid_until: recentIso,
    superseded_by: ['mem_import_doc_ref_1'],
  }));
  records.push(record({
    id: 'mem_import_doc_ref_1_dup',
    subject: 'recent sup',
    statement: 'Wait, update mem_import_doc_ref_1 supersedes.',
    status: 'rejected',
    review: { state: 'rejected', reviewed_by: 'agent', reviewed_at: oldIso },
  }));
  // Make mem_import_doc_ref_1 supersede mem_recent_sup cleanly
  const ref1 = records.find((r) => r.id === 'mem_import_doc_ref_1');
  ref1.supersedes = ['mem_recent_sup'];

  // Remaining current records up to ~10,000 total
  for (let i = 0; i < 87; i += 1) {
    records.push(record({
      id: `mem_hot_keep_${String(i).padStart(3, '0')}`,
      subject: `hot subject ${i}`,
      statement: `Current hot accepted statement ${i}.`,
      valid_from: recentIso,
    }));
  }

  // Also add an inbox candidate referencing mem_import_doc_ref_2
  const root = await project(records, freshness);
  const paths = memoryPaths(root);
  await writeFile(paths.inbox, jsonl([
    record({
      id: 'mem_inbox_cand_1',
      status: 'candidate',
      review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
      supersedes: ['mem_import_doc_ref_2'],
    }),
  ]));
  // And an orphan freshness event
  await writeFile(paths.freshness, jsonl([
    ...freshness,
    buildFreshnessEvent({ recordId: 'mem_orphan_gone', event: 'baseline', at: oldIso, head: null, reason: 'b', evidence: [] }),
    buildFreshnessEvent({ recordId: 'mem_hot_keep_000', event: 'baseline', at: recentIso, head: null, reason: 'b', evidence: [] }),
  ]));

  assert.deepEqual(await needsSsotCompaction(root, { now: NOW }), { needed: true });

  const res = await cli(['compact', '--apply', '--purge-doc-facts', '--root', root, '--as-of', NOW.toISOString().replace(/\.\d{3}Z$/, 'Z'), '--json']);
  assert.equal(res.code, 0, res.stderr);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.applied, true);
  assert.ok(payload.archived_count > 9700, `expected >9700 archived, got ${payload.archived_count}`);
  assert.ok(payload.hot_count < 300, `expected <300 hot, got ${payload.hot_count}`);

  // Validate hot ledger succeeds
  const val = await cli(['validate', '--root', root]);
  assert.equal(val.code, 0, val.stdout + val.stderr);

  // Verify surviving chain head migrated oldId to archived_supersedes
  const hotRecords = (await rawLines(paths.events)).map((line) => JSON.parse(line));
  const hotById = new Map(hotRecords.map((r) => [r.id, r]));
  assert.equal(hotById.has('mem_chain_old_0'), false);
  assert.deepEqual(hotById.get('mem_chain_cur_0').supersedes, []);
  assert.deepEqual(hotById.get('mem_chain_cur_0').archived_supersedes, ['mem_chain_old_0']);
  assert.equal(hotById.has('mem_import_doc_ref_0'), true, 'agent-referenced doc_fact stays hot');
  assert.equal(hotById.has('mem_import_doc_ref_1'), true, 'superseded_by target doc_fact stays hot');
  assert.equal(hotById.has('mem_import_doc_ref_2'), true, 'inbox-referenced doc_fact stays hot');
  assert.equal(hotById.has('mem_import_doc_00000'), false, 'unreferenced doc_fact purged');
  assert.equal(hotById.has('mem_old_ret_0000'), false, 'old retired record archived');
  assert.equal(hotById.has('mem_old_exp_0000'), false, 'old expired record archived');

  // validateMemoryRecord & validateMemoryRecords checks for archived_supersedes
  assert.deepEqual(validateMemoryRecord({ ...hotById.get('mem_chain_cur_0'), archived_supersedes: ['mem_chain_cur_0'] }).map((d) => d.code), []);
  const selfLinkErrors = validateMemoryRecords([{ ...hotById.get('mem_chain_cur_0'), archived_supersedes: ['mem_chain_cur_0'] }], { archivedIds: new Set() });
  assert.ok(selfLinkErrors.some((d) => d.code === 'ledger.supersession_self'));
  const missingArchErrors = validateMemoryRecords([{ ...hotById.get('mem_chain_cur_0'), archived_supersedes: ['mem_not_in_archive'] }], { archivedIds: new Set(['mem_chain_old_0']) });
  assert.ok(missingArchErrors.some((d) => d.code === 'ledger.supersession_missing'));

  // Freshness orphaned rows dropped
  const freshKept = (await rawLines(paths.freshness)).map((line) => JSON.parse(line));
  assert.deepEqual(freshKept.map((e) => e.record_id), ['mem_hot_keep_000']);

  // Show archived record works
  const shown = await cli(['show', 'mem_chain_old_0', '--json', '--root', root]);
  assert.equal(shown.code, 0, shown.stderr);
  assert.equal(JSON.parse(shown.stdout).id, 'mem_chain_old_0');

  // search --historical returns non-rejected cold-archived records, never rejected ones
  const searchRes = await cli(['search', 'alpha-needle', '--historical', '--limit', '20', '--root', root, '--json', '--no-index']);
  assert.equal(searchRes.code, 0, searchRes.stderr);
  const foundIds = new Set(JSON.parse(searchRes.stdout).map((r) => r.id));
  assert.ok(foundIds.has('mem_chain_old_0') || foundIds.has('mem_old_exp_0000'), 'cold-archived non-rejected record searchable via --historical');
  assert.equal(foundIds.has('mem_rej_0000'), false, 'rejected record stays excluded from search --historical');

  // SQLite index rebuilt with hot corpus
  if (await sqliteAvailable()) {
    const { stdout: countOut } = await execFile('sqlite3', [paths.index, 'SELECT count(*) FROM records;']);
    assert.equal(Number(countOut.trim()), hotRecords.length + 1); // +1 inbox candidate
  }

  // Bounded projections regenerated and under 64 KiB
  for (const name of ['current-state.md', 'retired-superseded.md', 'traps.md', 'session-checklist.md']) {
    const text = await readFile(join(paths.projections, name), 'utf8');
    assert.ok(Buffer.byteLength(text, 'utf8') <= 64 * 1024, `${name} exceeds 64 KiB`);
  }
  const compactedMd = await readFile(join(paths.projections, 'compacted-history.md'), 'utf8');
  assert.match(compactedMd, /Archived inactive records were moved to events\.archive\.jsonl/);

  // needsSsotCompaction is now false
  assert.deepEqual(await needsSsotCompaction(root, { now: NOW }), { needed: false });

  // compact --apply --background runs silently (empty stdout)
  const bg = await cli(['compact', '--apply', '--background', '--root', root, '--as-of', NOW.toISOString().replace(/\.\d{3}Z$/, 'Z')]);
  assert.equal(bg.code, 0, bg.stderr);
  assert.equal(bg.stdout, '');

  // Second compactApply dryRun does not write
  const dry = await compactApply(root, { purgeDocFacts: true, dryRun: true, now: NOW });
  assert.equal(dry.ok, true);
  assert.equal(dry.archived_count, 0);
});

test('exact-statement deduplication across record, commitDirectAccepted, appendInboxRecords, and appendMemoryRecords', async () => {
  const { normalizeStatement, statementSignature } = await import('../lib/memory/store.mjs');
  const { recordMemoryCandidate } = await import('../lib/memory/operations.mjs');

  assert.equal(normalizeStatement('  Use   WAL\nmode  '), 'use wal mode');
  const sigA = statementSignature({ type: 'decision', scope: 'project', statement: '  Use WAL mode. ' });
  const sigB = statementSignature({ type: 'decision', scope: 'project', statement: 'use   wal\tmode.' });
  const sigC = statementSignature({ type: 'trap', scope: 'project', statement: 'use wal mode.' });
  assert.equal(sigA, sigB);
  assert.notEqual(sigA, sigC);

  const root = await project();
  await writeFile(join(root, 'notes.md'), 'WAL mode is required.\n', 'utf8');

  // Record accepted entry
  const first = await recordMemoryCandidate(root, {
    type: 'decision',
    scope: 'project',
    subject: 'sqlite journal',
    statement: 'WAL mode is required.',
    evidence: [{ kind: 'file', ref: 'notes.md:1', quote: 'WAL mode is required.' }],
  }, { now: NOW });
  assert.equal(first.ok, true);

  // Duplicate statement (different subject/whitespace/case, no supersedes) -> record.duplicate
  const dup = await recordMemoryCandidate(root, {
    type: 'decision',
    scope: 'project',
    subject: 'different subject',
    statement: '  wal   mode is required. ',
    evidence: [{ kind: 'file', ref: 'notes.md:1', quote: 'WAL mode is required.' }],
  }, { now: NOW });
  assert.equal(dup.ok, false);
  assert.equal(dup.diagnostics[0].code, 'record.duplicate');

  // With explicit supersedes targeting the active record -> allowed!
  const explicitSup = await recordMemoryCandidate(root, {
    type: 'decision',
    scope: 'project',
    subject: 'sqlite journal v2',
    statement: 'wal mode is required.',
    evidence: [{ kind: 'file', ref: 'notes.md:1', quote: 'WAL mode is required.' }],
    supersedes: [first.record.id],
  }, { now: NOW });
  assert.equal(explicitSup.ok, true);

  // appendInboxRecords with skipExisting: true and dedupStatement: false preserves distinct-id / re-stamped candidates
  const restampRes = await appendInboxRecords(root, [
    record({
      id: 'mem_in_restamp_1',
      subject: 's1',
      statement: 'WAL mode is required.',
      status: 'candidate',
      trusted: { doc: 'docs/a.md', heading: 'State', stamp: '2026-05-01', verified_at: '2026-05-01' },
      review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
    }),
  ], { skipExisting: true });
  assert.equal(restampRes.appended, 1);

  // Direct verified write ignores unreviewed inbox candidates for statement dedup
  await writeFile(join(root, 'notes2.md'), 'Unreviewed inbox only statement.\n', 'utf8');
  const inboxOnly = await recordMemoryCandidate(root, {
    type: 'decision',
    scope: 'project',
    subject: 'inbox only',
    statement: 'Unreviewed inbox only statement.',
    evidence: [{ kind: 'file', ref: 'notes2.md:1', quote: 'Unreviewed inbox only statement.' }],
    candidate: true,
  }, { now: NOW });
  assert.equal(inboxOnly.ok, true);
  // Duplicate candidate returns record.duplicate
  const dupCandidate = await recordMemoryCandidate(root, {
    type: 'decision',
    scope: 'project',
    subject: 'inbox only dup',
    statement: '  unreviewed   inbox only statement. ',
    evidence: [{ kind: 'file', ref: 'notes2.md:1', quote: 'Unreviewed inbox only statement.' }],
    candidate: true,
  }, { now: NOW });
  assert.equal(dupCandidate.ok, false);
  assert.equal(dupCandidate.diagnostics[0].code, 'record.duplicate');
  // Direct verified write succeeds despite matching unreviewed inbox candidate
  const directPastInbox = await recordMemoryCandidate(root, {
    type: 'decision',
    scope: 'project',
    subject: 'inbox only direct',
    statement: 'Unreviewed inbox only statement.',
    evidence: [{ kind: 'file', ref: 'notes2.md:1', quote: 'Unreviewed inbox only statement.' }],
  }, { now: NOW });
  assert.equal(directPastInbox.ok, true);

  // appendInboxRecords with skipExisting: true + dedupStatement: true skips active match + intra-batch duplicate
  const inboxRes = await appendInboxRecords(root, [
    record({ id: 'mem_in_dup_active', subject: 's1', statement: '  WAL MODE IS REQUIRED. ', status: 'candidate', review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null } }),
    record({ id: 'mem_in_new_1', subject: 's2', statement: 'Brand new statement.', status: 'candidate', review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null } }),
    record({ id: 'mem_in_new_2', subject: 's3', statement: 'brand   new statement.', status: 'candidate', review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null } }),
  ], { skipExisting: true, dedupStatement: true });
  assert.equal(inboxRes.appended, 1);
  assert.equal(inboxRes.skipped, 2);

  // appendMemoryRecords default allows duplicate statements; dedupStatement: true deduplicates
  const memDefault = await appendMemoryRecords(root, [
    record({ id: 'mem_raw_dup_1', subject: 's4', statement: 'WAL mode is required.' }),
  ]);
  assert.equal(memDefault.appended, 1);
  const memDedup = await appendMemoryRecords(root, [
    record({ id: 'mem_raw_dup_2', subject: 's5', statement: '  wal mode is required. ' }),
    record({ id: 'mem_raw_uniq_1', subject: 's6', statement: 'Unique direct ledger entry.' }),
  ], { dedupStatement: true });
  assert.equal(memDedup.appended, 1);
  assert.equal(memDedup.skipped, 1);
});

test('policy validates and preserves optional doc_sync_mode', async () => {
  const { DOC_SYNC_MODES, normalizePolicy, validatePolicy } = await import('../lib/memory/policy.mjs');
  assert.deepEqual(DOC_SYNC_MODES, ['explicit-only', 'auto']);
  assert.deepEqual(validatePolicy({ version: 1, doc_sync_mode: 'explicit-only' }), []);
  assert.deepEqual(validatePolicy({ version: 1, doc_sync_mode: 'auto' }), []);
  const bad = validatePolicy({ version: 1, doc_sync_mode: 'always' });
  assert.equal(bad[0].code, 'policy.enum');
  assert.equal(normalizePolicy({ version: 1, doc_sync_mode: 'explicit-only' }).doc_sync_mode, 'explicit-only');
  assert.equal(Object.hasOwn(normalizePolicy({ version: 1 }), 'doc_sync_mode'), false);
});

test('stage, handoff, and review continue cleanly after compaction with archived_supersedes, and ledger-merge unions it', async () => {
  const { compactApply } = await import('../lib/memory/retention.mjs');
  const { runReviewAction } = await import('../lib/memory/operations.mjs');
  const { mergeJsonlThreeWay } = await import('../lib/memory/ledger-merge.mjs');

  const root = await project();
  await writeStageOrHandoff(root, 'state', 'stage one', { now: new Date('2026-01-01T00:00:00Z') });
  await writeStageOrHandoff(root, 'state', 'stage two', { now: new Date('2026-02-01T00:00:00Z') });
  const compacted = await compactApply(root, { supersededAfterDays: 30, now: NOW });
  assert.equal(compacted.ok, true);
  assert.equal(compacted.archived_count, 1);
  assert.equal(compacted.migrated_count, 1);

  // Subsequent stage, handoff, and review accept on a ledger containing archived_supersedes all pass!
  const s3 = await writeStageOrHandoff(root, 'state', 'stage three', { now: NOW });
  assert.equal(s3.ok, true, JSON.stringify(s3.diagnostics));
  const h1 = await writeStageOrHandoff(root, 'handoff', 'handoff one', { now: NOW });
  assert.equal(h1.ok, true, JSON.stringify(h1.diagnostics));

  const cand = record({ id: 'mem_rev_after_comp', status: 'candidate', review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null } });
  await appendInboxRecords(root, [cand]);
  const accepted = await runReviewAction(root, { action: 'accept', id: cand.id, reviewer: 'human', now: NOW });
  assert.equal(accepted.ok, true, JSON.stringify(accepted.diagnostics));
  assert.equal((await cli(['validate', '--root', root])).code, 0);

  // ledger-merge unions archived_supersedes
  const baseRec = record({ id: 'mem_merge_1', archived_supersedes: ['mem_arch_0'] });
  const oursRec = record({ id: 'mem_merge_1', statement: 'ours statement', archived_supersedes: ['mem_arch_0', 'mem_arch_1'] });
  const theirsRec = record({ id: 'mem_merge_1', statement: 'theirs statement', archived_supersedes: ['mem_arch_0', 'mem_arch_2'] });
  const merged = mergeJsonlThreeWay(jsonl([baseRec]), jsonl([oursRec]), jsonl([theirsRec]));
  const mergedRec = JSON.parse(merged.text.trim());
  assert.deepEqual([...mergedRec.archived_supersedes].sort(), ['mem_arch_0', 'mem_arch_1', 'mem_arch_2']);
});

test('archiveInactive and compactApply refuse symlinked events.archive.jsonl', async (t) => {
  const { compactApply } = await import('../lib/memory/retention.mjs');
  const outside = await mkdtemp(join(tmpdir(), 'mnema-arch-out-'));
  t.after(async () => { await rm(outside, { recursive: true, force: true }).catch(() => {}); });
  await writeFile(join(outside, 'target.jsonl'), '', 'utf8');

  const root = await project([rejected('mem_rej_sym_1', '2026-01-05T00:00:00Z'), record({ id: 'mem_keep_sym' })]);
  const paths = memoryPaths(root);
  await symlink(join(outside, 'target.jsonl'), paths.archive);

  const archRes = await archiveInactive(root, { olderThanDays: 30, now: NOW });
  assert.equal(archRes.ok, false);
  assert.equal(archRes.diagnostics[0].code, 'store.unsafe_archive');

  const compRes = await compactApply(root, { now: NOW });
  assert.equal(compRes.ok, false);
  assert.equal(compRes.diagnostics[0].code, 'store.unsafe_archive');
});
