// Phase 17: safe concurrent writes and self-repair. Real child processes write
// one project at the same time; crashes are injected with the journal's test
// hook (MNEMA_TEST_CRASH); the hook budget is measured while another
// process holds the memory lock.
import { execFile as execFileCallback, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { appendInboxRecords, appendMemoryRecords, initMemoryProject } from '../lib/memory/store.mjs';
import { buildCandidateFromInput, checkFreshness } from '../lib/memory/operations.mjs';
import { validateFreshnessEvents, validateMemoryRecords } from '../lib/memory/validate.mjs';
import { acquireFileLock, withFileLock } from '../lib/memory/lock.mjs';
import { MEMORY_LOCK_FILENAME, withMemoryLock } from '../lib/memory/write-layer.mjs';
import { importGitCandidates } from '../lib/memory/importers/git.mjs';
import { runHook } from '../lib/memory/hooks.mjs';
import { importMemoryBundle, writeMemoryBundle } from '../lib/memory/bundle.mjs';

// Hermetic: never discover AI CLIs, LM Studio, the user config, or the Keychain
// on the machine running the tests (ai-config.mjs). Tests that exercise
// discovery pass their own environment.
process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const lib = (name) => pathToFileURL(fromRepoRoot('lib', 'memory', name)).href;
const NOW = '2026-01-10T12:00:00Z';
const QUIET_SPAWN = () => ({ on() {}, unref() {} });
// No real AI provider or API key may reach a child process.
const CHILD_ENV = { PATH: process.env.PATH, HOME: process.env.HOME, MNEMA_EMBEDDINGS_PROVIDER: 'local', MNEMA_DISCOVERY: 'off' };

// ---------------------------------------------------------------------------
// Helpers

function memoryFile(root, ...parts) {
  return join(root, '.mnema', ...parts);
}

async function git(root, args) {
  return execFile('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: root });
}

async function project({ withGit = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-concurrency-'));
  await initMemoryProject(root);
  await writeFile(join(root, 'README.md'), 'Concurrency fixture.\nLine two.\n', 'utf8');
  if (withGit) {
    await git(root, ['init', '-q']);
    await git(root, ['add', 'README.md']);
    await git(root, ['commit', '-q', '-m', 'Add concurrency fixture readme']);
  }
  return root;
}

function candidate(subject, { type = 'result' } = {}) {
  return buildCandidateFromInput({
    type,
    subject,
    statement: `The concurrency fixture records ${subject}.`,
    evidence: [{ kind: 'file', ref: 'README.md:1' }],
  }, { createdBy: 'agent', now: new Date(NOW) });
}

function acceptedRecord(id, subject) {
  return {
    ...candidate(subject),
    id,
    status: 'accepted',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: NOW },
  };
}

async function readJsonl(path) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return text.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line));
}

async function listDir(path) {
  try {
    return await readdir(path);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function runCli(args, { env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliPath, ...args], { env: { ...CHILD_ENV, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

// Checks the invariants every test ends with: the ledger validates, the
// corpus has no duplicate id, the freshness log validates, and nothing is left
// pending (journal, spool, lock).
async function assertHealthy(root) {
  const ledger = await readJsonl(memoryFile(root, 'events.jsonl'));
  const inbox = await readJsonl(memoryFile(root, 'inbox.jsonl'));
  assert.deepEqual(validateMemoryRecords(ledger), [], 'the ledger validates');
  assert.deepEqual(validateMemoryRecords([...ledger, ...inbox], { requireSupersessionBacklinks: false, requireSupersededStatus: false }), [], 'the corpus validates');
  const ids = [...ledger, ...inbox].map((record) => record.id);
  assert.equal(new Set(ids).size, ids.length, 'no id appears twice');
  assert.deepEqual(validateFreshnessEvents(await readJsonl(memoryFile(root, 'freshness.jsonl')), ledger), [], 'the freshness log validates');
  assert.equal(await exists(memoryFile(root, 'cache', 'journal.json')), false, 'no journal is left');
  assert.deepEqual((await listDir(memoryFile(root, 'cache', 'spool'))).filter((name) => !name.startsWith('.')), [], 'the spool is drained');
  assert.equal(await exists(memoryFile(root, 'cache', MEMORY_LOCK_FILENAME)), false, 'the lock is released');
  return { ledger, inbox, ids };
}

// ---------------------------------------------------------------------------
// Worker: one child process running a list of operations against a project.

const WORKER_SOURCE = `
import { appendInboxRecords, appendMemoryRecords } from '${lib('store.mjs')}';
import { buildCandidateFromInput, checkFreshness, recordMemoryCandidate, runAutoReview } from '${lib('operations.mjs')}';
import { reviewCandidate } from '${lib('review.mjs')}';
import { importMemoryBundle } from '${lib('bundle.mjs')}';
import { runHook } from '${lib('hooks.mjs')}';

const [root, planJson] = process.argv.slice(2);
const plan = JSON.parse(planJson);
const out = { ids: [], spooled: 0, errors: [] };
const statement = (subject) => 'The concurrency fixture records ' + subject + '.';
const evidence = [{ kind: 'file', ref: 'README.md:1' }];

for (const step of plan) {
  if (step.op === 'record') {
    const result = await recordMemoryCandidate(root, { type: 'result', subject: step.subject, statement: statement(step.subject), evidence });
    if (result.ok) out.ids.push(result.record.id); else out.errors.push(step.op + ':' + result.diagnostics.map((d) => d.code).join(','));
  } else if (step.op === 'capture') {
    const record = buildCandidateFromInput({ type: 'result', subject: step.subject, statement: statement(step.subject), evidence }, { createdBy: 'agent' });
    const result = await appendInboxRecords(root, [record], { skipExisting: true, onBusy: 'spool', waitMs: step.waitMs ?? 20 });
    if (result.diagnostics.length > 0) out.errors.push('capture:' + result.diagnostics.map((d) => d.code).join(','));
    else { out.ids.push(record.id); out.spooled += result.spooled; }
  } else if (step.op === 'append') {
    const record = { ...buildCandidateFromInput({ type: 'result', subject: step.subject, statement: statement(step.subject), evidence }, { createdBy: 'agent' }), id: step.id, status: 'accepted', review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: new Date().toISOString().replace(/\\.\\d{3}Z$/, 'Z') } };
    const result = await appendMemoryRecords(root, [record]);
    if (result.diagnostics.length > 0) out.errors.push('append:' + result.diagnostics.map((d) => d.code).join(',')); else out.ids.push(step.id);
  } else if (step.op === 'review') {
    const result = await reviewCandidate(root, step.id, { action: 'accept', reviewer: 'human' });
    // Auto-review may have decided it first (with embeddings on by default it
    // merges these near-identical seeds into accepted ones): the candidate is
    // then gone from the inbox and the ledger holds it. Either way it is
    // reviewed once.
    if (!result.ok && !result.diagnostics.every((d) => d.code === 'review.missing_candidate' || d.code === 'review.not_in_inbox')) out.errors.push('review:' + result.diagnostics.map((d) => d.code).join(','));
  } else if (step.op === 'import') {
    const result = await importMemoryBundle(root, step.bundle);
    if (!result.ok) out.errors.push('import:' + result.diagnostics.map((d) => d.code).join(','));
  } else if (step.op === 'auto-review') {
    // The offline embedder, so the run is the same on every machine (never a
    // local LM Studio or Ollama the test machine happens to run).
    const result = await runAutoReview(root, { env: { MNEMA_EMBEDDINGS_PROVIDER: 'local', MNEMA_DISCOVERY: 'off' } });
    if (!result.ok) out.errors.push('auto-review:' + result.diagnostics.map((d) => d.code).join(','));
  } else if (step.op === 'freshness') {
    const result = await checkFreshness(root);
    if (!result.ok) out.errors.push('freshness:' + result.diagnostics.map((d) => d.code).join(','));
  } else if (step.op === 'hook') {
    const result = await runHook('post-commit', '', { root, env: {}, spawnImpl: () => ({ on() {}, unref() {} }) });
    if (result.exitCode !== 0) out.errors.push('hook:' + result.exitCode);
  }
}
process.stdout.write(JSON.stringify(out) + '\\n');
`;

async function writeWorker(dir) {
  const path = join(dir, 'worker.mjs');
  await writeFile(path, WORKER_SOURCE, 'utf8');
  return path;
}

function runWorker(workerPath, root, plan) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [workerPath, root, JSON.stringify(plan)], { env: CHILD_ENV });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

// A bundle holding two accepted records and one candidate with ids unique to
// `tag`, exported from its own project.
async function makeBundle(tag) {
  const source = await project();
  await appendMemoryRecords(source, [acceptedRecord(`mem_bundle_${tag}_a`, `bundle ${tag} a`), acceptedRecord(`mem_bundle_${tag}_b`, `bundle ${tag} b`)]);
  const pending = { ...candidate(`bundle ${tag} pending`), id: `mem_bundle_${tag}_c` };
  await appendInboxRecords(source, [pending]);
  const dir = join(await mkdtemp(join(tmpdir(), 'mnema-concurrency-bundle-')), 'bundle');
  const written = await writeMemoryBundle(source, dir);
  assert.equal(written.ok, true);
  return { dir, ids: [`mem_bundle_${tag}_a`, `mem_bundle_${tag}_b`, `mem_bundle_${tag}_c`] };
}

// ---------------------------------------------------------------------------
// Parallel writers

test('parallel writers lose no record, never duplicate an id, and keep existing ledger bytes', { timeout: 180_000 }, async (t) => {
  const WORKERS = 12;
  const root = await project({ withGit: true });
  const workerPath = await writeWorker(root);

  // Existing memory: accepted records and candidates each worker will review.
  await appendMemoryRecords(root, [acceptedRecord('mem_seed_accepted_1', 'seed accepted one'), acceptedRecord('mem_seed_accepted_2', 'seed accepted two')]);
  const seeded = [];
  for (let worker = 0; worker < WORKERS; worker += 1) {
    for (const n of [1, 2]) seeded.push({ worker, record: candidate(`seed ${worker} ${n}`, { type: 'decision' }) });
  }
  await appendInboxRecords(root, seeded.map((item) => item.record));
  const ledgerBefore = await readFile(memoryFile(root, 'events.jsonl'));

  const bundles = [];
  for (let index = 0; index < 4; index += 1) bundles.push(await makeBundle(`w${index}`));
  const [commitCandidate] = await importGitCandidates(root, { limit: 1 });

  const plans = [];
  for (let worker = 0; worker < WORKERS; worker += 1) {
    const plan = [
      { op: 'record', subject: `worker ${worker} record 1` },
      { op: 'capture', subject: `worker ${worker} capture 1` },
      { op: 'append', id: `mem_worker_${worker}_append`, subject: `worker ${worker} append` },
      ...seeded.filter((item) => item.worker === worker).map((item) => ({ op: 'review', id: item.record.id })),
      { op: 'hook' },
      { op: 'record', subject: `worker ${worker} record 2` },
      { op: 'capture', subject: `worker ${worker} capture 2`, waitMs: 0 },
    ];
    if (worker < bundles.length) plan.splice(2, 0, { op: 'import', bundle: bundles[worker].dir });
    if (worker % 4 === 1) plan.push({ op: 'auto-review' });
    if (worker % 4 === 2) plan.push({ op: 'freshness' });
    plans.push(plan);
  }

  const results = await Promise.all(plans.map((plan) => runWorker(workerPath, root, plan)));
  const intended = new Set([
    ...seeded.map((item) => item.record.id),
    'mem_seed_accepted_1',
    'mem_seed_accepted_2',
    ...bundles.flatMap((bundle) => bundle.ids),
    commitCandidate.id,
  ]);
  let spooled = 0;
  for (const [index, result] of results.entries()) {
    assert.equal(result.code, 0, `worker ${index} exited cleanly: ${result.stderr}`);
    const out = JSON.parse(result.stdout.trim().split('\n').pop());
    assert.deepEqual(out.errors, [], `worker ${index} had no failed operation`);
    for (const id of out.ids) intended.add(id);
    spooled += out.spooled;
  }

  // Whatever is still spooled is drained by the next lock holder.
  await withMemoryLock(root, async () => {});
  const { ledger, inbox, ids } = await assertHealthy(root);
  const counts = new Map();
  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  for (const id of intended) assert.equal(counts.get(id), 1, `${id} is present exactly once`);
  assert.equal(ids.length, intended.size, 'nothing unexpected was written');
  for (const item of seeded) {
    assert.ok(!inbox.some((record) => record.id === item.record.id && record.review.state === 'unreviewed'), `${item.record.id} was reviewed`);
  }
  const log = await readJsonl(memoryFile(root, 'cache', 'recovery.jsonl'));
  t.diagnostic(`${WORKERS} workers, ${ids.length} records, ${spooled} capture(s) spooled, ${log.filter((entry) => entry.kind === 'spool').length} spool drain(s)`);

  const ledgerAfter = await readFile(memoryFile(root, 'events.jsonl'));
  assert.ok(ledgerAfter.subarray(0, ledgerBefore.length).equals(ledgerBefore), 'existing ledger bytes are unchanged (append-only)');
  assert.ok(ledger.length > 2);
});

// ---------------------------------------------------------------------------
// Locks

test('the lock is re-entrant in one call chain and exclusive across chains', async () => {
  const root = await project();
  const path = memoryFile(root, 'cache', 'unit.lock');
  const nested = await withFileLock(path, () => withFileLock(path, async () => 'inner'));
  assert.equal(nested, 'inner');

  let inside = 0;
  let overlap = false;
  await Promise.all(Array.from({ length: 6 }, () => withFileLock(path, async () => {
    inside += 1;
    if (inside > 1) overlap = true;
    await new Promise((resolve) => setTimeout(resolve, 15));
    inside -= 1;
  })));
  assert.equal(overlap, false, 'two chains never hold the lock at once');
  assert.equal(await exists(path), false);

  // A live holder on another host is waited on until it goes stale.
  await writeFile(path, `${JSON.stringify({ pid: 1, host: `other-${hostname()}`, started_at: NOW, token: 'remote' })}\n`, 'utf8');
  assert.equal(await acquireFileLock(path, { waitMs: 100 }), null, 'a fresh foreign lock is respected');
  const old = new Date(Date.now() - 120_000);
  await utimes(path, old, old);
  const taken = await acquireFileLock(path, { waitMs: 1000 });
  assert.ok(taken, 'a foreign lock without a heartbeat is stale');
  await taken.release();
});

test('a killed lock holder is detected and its lock recovered', { timeout: 60_000 }, async () => {
  const root = await project();
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    import { acquireFileLock } from '${lib('lock.mjs')}';
    const lock = await acquireFileLock(${JSON.stringify(memoryFile(root, 'cache', MEMORY_LOCK_FILENAME))}, { waitMs: 1000 });
    process.stdout.write(lock ? 'held\\n' : 'missed\\n');
    process.kill(process.pid, 'SIGKILL');
  `], { env: CHILD_ENV });
  let output = '';
  holder.stdout.on('data', (chunk) => { output += chunk; });
  const signal = await new Promise((resolve) => holder.on('close', (_code, sig) => resolve(sig)));
  assert.equal(output.trim(), 'held');
  assert.equal(signal, 'SIGKILL');
  const owner = JSON.parse(await readFile(memoryFile(root, 'cache', MEMORY_LOCK_FILENAME), 'utf8'));
  assert.equal(owner.host, hostname());

  const started = Date.now();
  const recorded = await runCli(['record', 'result', '--root', root, '--subject', 'after a crash', '--statement', 'Recorded after the holder died.', '--evidence', 'file:README.md', '--candidate']);
  assert.equal(recorded.code, 0, recorded.stderr);
  assert.ok(Date.now() - started < 10_000, 'a dead holder is not waited on');
  const { inbox } = await assertHealthy(root);
  assert.equal(inbox.length, 1);
});

// ---------------------------------------------------------------------------
// Hooks: spool fallback and latency

test('hook captures spool within budget while the lock is held, and are drained later', { timeout: 60_000 }, async () => {
  const root = await project({ withGit: true });
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    import { acquireFileLock } from '${lib('lock.mjs')}';
    const lock = await acquireFileLock(${JSON.stringify(memoryFile(root, 'cache', MEMORY_LOCK_FILENAME))}, { waitMs: 1000 });
    process.stdout.write(lock ? 'held\\n' : 'missed\\n');
    process.stdin.once('data', async () => { await lock.release(); process.exit(0); });
  `], { env: CHILD_ENV, stdio: ['pipe', 'pipe', 'inherit'] });
  await new Promise((resolve) => holder.stdout.once('data', resolve));

  try {
    const started = Date.now();
    const result = await runHook('post-commit', '', { root, env: {}, spawnImpl: QUIET_SPAWN });
    const elapsed = Date.now() - started;
    assert.equal(result.exitCode, 0);
    assert.ok(elapsed < 1500, `the hook returned in ${elapsed} ms while the lock was held`);

    const spool = (await listDir(memoryFile(root, 'cache', 'spool'))).filter((name) => name.endsWith('.jsonl') && !name.startsWith('.'));
    assert.equal(spool.length, 1, 'the capture went to one spool file');
    assert.deepEqual(await readJsonl(memoryFile(root, 'inbox.jsonl')), [], 'the inbox was not touched without the lock');
    assert.match(await readFile(memoryFile(root, 'cache', 'hook.log'), 'utf8'), /spooled 1 commit candidate/);

    // The CLI waits (it does not spool) and times out with a clear error only
    // after its own budget; here it is released first.
    holder.stdin.write('release\n');
    await new Promise((resolve) => holder.on('close', resolve));
  } finally {
    holder.kill();
  }

  const listed = await runCli(['list', '--root', root, '--all']);
  assert.equal(listed.code, 0, listed.stderr);
  const { inbox } = await assertHealthy(root);
  const [commitCandidate] = await importGitCandidates(root, { limit: 1 });
  assert.deepEqual(inbox.map((record) => record.id), [commitCandidate.id], 'the spooled candidate reached the inbox once');
  const log = await readJsonl(memoryFile(root, 'cache', 'recovery.jsonl'));
  assert.ok(log.some((entry) => entry.kind === 'spool' && entry.action === 'drained' && entry.appended === 1));

  // A second capture of the same commit is a no-op, spooled or not.
  await runHook('post-commit', '', { root, env: {}, spawnImpl: QUIET_SPAWN });
  assert.equal((await assertHealthy(root)).inbox.length, 1);
});

// ---------------------------------------------------------------------------
// Crash injection

async function crashProject() {
  const root = await project();
  await appendMemoryRecords(root, [acceptedRecord('mem_crash_old', 'crash old fact')]);
  const pending = candidate('crash pending');
  const other = candidate('crash other');
  await appendInboxRecords(root, [pending, other]);
  return { root, pending, other };
}

async function runCrashed(args, point) {
  const crashed = await runCli(args, { env: { MNEMA_TEST_CRASH: point } });
  assert.equal(crashed.signal, 'SIGKILL', `${point} killed the process (${crashed.stderr})`);
}

test('a review killed at any step is rolled forward, or back when nothing was committed', { timeout: 120_000 }, async () => {
  const points = ['before-journal', 'after-journal', 'partial-step-1', 'after-step-1', 'after-step-2', 'before-clear'];
  for (const point of points) {
    const { root, pending, other } = await crashProject();
    await runCrashed(['review', 'accept', pending.id, '--root', root, '--reviewer', 'human'], `review:${point}`);

    const validated = await runCli(['validate', '--root', root]);
    assert.equal(validated.code, 0, `${point}: ${validated.stderr}`);
    const { ledger, inbox } = await assertHealthy(root);
    const inLedger = ledger.filter((record) => record.id === pending.id);
    const inInbox = inbox.filter((record) => record.id === pending.id);
    if (point === 'before-journal') {
      assert.deepEqual([inLedger.length, inInbox.length], [0, 1], `${point}: nothing was committed, so nothing was applied`);
      const leftovers = (await listDir(memoryFile(root))).filter((name) => name.includes('.mnema-tmp-'));
      assert.deepEqual(leftovers, [], `${point}: the staged file was removed as an orphan`);
    } else {
      assert.deepEqual([inLedger.length, inInbox.length], [1, 0], `${point}: rolled forward to exactly one reviewed copy`);
      assert.equal(inLedger[0].status, 'accepted');
    }
    assert.ok(inbox.some((record) => record.id === other.id), `${point}: the other candidate is untouched`);
    assert.ok((await readFile(memoryFile(root, 'events.jsonl'), 'utf8')).startsWith(JSON.stringify(acceptedRecord('mem_crash_old', 'crash old fact'))), `${point}: existing ledger bytes kept`);
  }
});

test('a supersede killed after the ledger rewrite is rolled forward with its backlink', { timeout: 60_000 }, async () => {
  const { root, pending } = await crashProject();
  await runCrashed(['review', 'supersede', pending.id, '--supersedes', 'mem_crash_old', '--root', root, '--reviewer', 'human'], 'review:after-step-1');
  // Any command recovers at startup and says so on stderr.
  const doctor = await runCli(['doctor', '--root', root, '--json']);
  assert.equal(doctor.code, 0, doctor.stderr);
  assert.match(doctor.stderr, /self-repair: interrupted review operation rolled-forward/);
  const log = await readJsonl(memoryFile(root, 'cache', 'recovery.jsonl'));
  assert.ok(log.some((entry) => entry.kind === 'journal' && entry.action === 'rolled-forward' && entry.op === 'review'));
  const { ledger, inbox } = await assertHealthy(root);
  assert.deepEqual(ledger.find((record) => record.id === 'mem_crash_old').superseded_by, [pending.id]);
  assert.ok(!inbox.some((record) => record.id === pending.id));
});

test('a journaled operation whose file changed outside the lock is rolled back and quarantined', { timeout: 60_000 }, async () => {
  const { root, pending } = await crashProject();
  const ledgerBefore = await readFile(memoryFile(root, 'events.jsonl'), 'utf8');
  await runCrashed(['review', 'accept', pending.id, '--root', root, '--reviewer', 'human'], 'review:after-step-1');
  // Someone edits the inbox by hand before recovery runs.
  const extra = candidate('hand added');
  await writeFile(memoryFile(root, 'inbox.jsonl'), `${await readFile(memoryFile(root, 'inbox.jsonl'), 'utf8')}${JSON.stringify(extra)}\n`, 'utf8');

  assert.equal((await runCli(['validate', '--root', root])).code, 0);
  const { inbox } = await assertHealthy(root);
  assert.equal(await readFile(memoryFile(root, 'events.jsonl'), 'utf8'), ledgerBefore, 'the ledger append was rolled back');
  assert.ok(inbox.some((record) => record.id === pending.id), 'the candidate is still waiting for review');
  assert.ok(inbox.some((record) => record.id === extra.id), 'the hand edit is kept');
  const quarantine = await listDir(memoryFile(root, 'cache', 'quarantine'));
  assert.ok(quarantine.some((name) => name.includes('journal.json') && name.endsWith('.json')), 'the journal was quarantined with a report');
});

test('a bundle import killed between files is rolled forward and never half-written', { timeout: 120_000 }, async () => {
  for (const point of ['after-journal', 'partial-step-1', 'after-step-1', 'after-step-2']) {
    const root = await project();
    await appendMemoryRecords(root, [acceptedRecord('mem_import_existing', 'import existing')]);
    const bundle = await makeBundle(point.replace(/-/g, '_'));
    await runCrashed(['import', 'bundle', bundle.dir, '--root', root], `import:${point}`);

    const listed = await runCli(['list', '--root', root, '--all', '--json']);
    assert.equal(listed.code, 0, listed.stderr);
    const { ids } = await assertHealthy(root);
    for (const id of bundle.ids) assert.equal(ids.filter((value) => value === id).length, 1, `${point}: ${id} imported once`);
    const again = await runCli(['import', 'bundle', bundle.dir, '--root', root]);
    assert.equal(again.code, 1);
    assert.match(again.stderr, /import\.clobber/, `${point}: a re-run sees a complete import`);
  }
});

// ---------------------------------------------------------------------------
// Self-repair

test('self-repair quarantines a truncated line, removes lingering candidates and orphan temp files', { timeout: 60_000 }, async () => {
  const { root, pending, other } = await crashProject();
  // A reviewed candidate left in the inbox (the pre-Phase-17 crash case).
  const reviewed = { ...pending, status: 'accepted', review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: NOW } };
  await writeFile(memoryFile(root, 'events.jsonl'), `${await readFile(memoryFile(root, 'events.jsonl'), 'utf8')}${JSON.stringify(reviewed)}\n`, 'utf8');
  // A crashed append: the inbox ends with half a line.
  const partial = JSON.stringify(candidate('half written')).slice(0, 60);
  await writeFile(memoryFile(root, 'inbox.jsonl'), `${await readFile(memoryFile(root, 'inbox.jsonl'), 'utf8')}${partial}`, 'utf8');
  // Orphan temp files: one in the memory directory, an old one in the cache,
  // and a fresh cache one that may belong to a running writer.
  await writeFile(memoryFile(root, 'events.jsonl.mnema-tmp-1-deadbeef'), 'orphan', 'utf8');
  await writeFile(memoryFile(root, 'cache', 'hook-state.json.mnema-tmp-1-cafe'), 'orphan', 'utf8');
  const old = new Date(Date.now() - 600_000);
  await utimes(memoryFile(root, 'cache', 'hook-state.json.mnema-tmp-1-cafe'), old, old);
  await writeFile(memoryFile(root, 'cache', 'hook-state.json.mnema-tmp-2-fresh'), 'in flight', 'utf8');

  // Readers outside the lock skip the unfinished line instead of failing.
  const listed = await runCli(['list', '--root', root, '--status', 'candidate', '--json']);
  assert.equal(listed.code, 0, listed.stderr);

  const doctor = await runCli(['doctor', '--root', root, '--json']);
  assert.equal(doctor.code, 0, doctor.stderr);
  const report = JSON.parse(doctor.stdout);
  const kinds = report.self_repair.repairs.map((entry) => `${entry.kind}:${entry.action}`).sort();
  assert.deepEqual(kinds, ['lingering:removed', 'orphan:removed', 'tail:quarantined']);
  assert.equal(report.self_repair.quarantine.items.length, 2);

  const { inbox } = await assertHealthy(root);
  assert.deepEqual(inbox.map((record) => record.id), [other.id]);
  const quarantineDir = memoryFile(root, 'cache', 'quarantine');
  const data = await Promise.all((await listDir(quarantineDir)).filter((name) => name.endsWith('.data')).map((name) => readFile(join(quarantineDir, name), 'utf8')));
  assert.ok(data.includes(partial), 'the truncated bytes are kept in quarantine');
  assert.ok(data.some((text) => text.includes(pending.id)), 'the lingering line is kept in quarantine');
  assert.equal(await exists(memoryFile(root, 'events.jsonl.mnema-tmp-1-deadbeef')), false);
  assert.equal(await exists(memoryFile(root, 'cache', 'hook-state.json.mnema-tmp-1-cafe')), false);
  assert.equal(await exists(memoryFile(root, 'cache', 'hook-state.json.mnema-tmp-2-fresh')), true, 'a fresh cache temp file is left alone');

  const text = await runCli(['doctor', '--root', root]);
  assert.match(text.stdout, /quarantine: 2 item\(s\)/);
  assert.doesNotMatch(text.stdout, /self-repair:/, 'a second run has nothing to repair');
});

// ---------------------------------------------------------------------------
// Bundles carry the freshness log

test('a bundle round-trips the freshness log, and an older bundle without it still imports', { timeout: 60_000 }, async () => {
  const source = await project();
  await appendMemoryRecords(source, [acceptedRecord('mem_fresh_a', 'fresh a'), acceptedRecord('mem_fresh_b', 'fresh b')]);
  const checked = await checkFreshness(source);
  assert.equal(checked.ok, true);
  const log = await readFile(memoryFile(source, 'freshness.jsonl'), 'utf8');
  assert.equal(log.trim().split('\n').length, 2, 'one baseline per record');

  const dir = join(await mkdtemp(join(tmpdir(), 'mnema-concurrency-bundle-')), 'bundle');
  const exported = await writeMemoryBundle(source, dir);
  assert.ok(exported.manifest.files.some((entry) => entry.path === 'freshness.jsonl' && entry.records === 2));

  const target = await mkdtemp(join(tmpdir(), 'mnema-concurrency-target-'));
  const imported = await importMemoryBundle(target, dir);
  assert.equal(imported.ok, true, JSON.stringify(imported.diagnostics));
  assert.equal(imported.files['freshness.jsonl'], 'written');
  assert.equal(imported.records.freshness, 2);
  assert.equal(await readFile(memoryFile(target, 'freshness.jsonl'), 'utf8'), log, 'byte-identical');
  await assertHealthy(target);

  // A bundle written before the freshness log was exported.
  await rm(join(dir, 'freshness.jsonl'));
  const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
  manifest.files = manifest.files.filter((entry) => entry.path !== 'freshness.jsonl');
  await writeFile(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  const older = await mkdtemp(join(tmpdir(), 'mnema-concurrency-older-'));
  const oldImport = await importMemoryBundle(older, dir);
  assert.equal(oldImport.ok, true, JSON.stringify(oldImport.diagnostics));
  assert.equal(oldImport.files['freshness.jsonl'], 'unchanged');
  assert.equal(await exists(memoryFile(older, 'freshness.jsonl')), false);

  // A freshness event for a record the bundle does not carry is refused.
  const orphanLog = await mkdtemp(join(tmpdir(), 'mnema-concurrency-orphan-'));
  await initMemoryProject(orphanLog);
  const foreign = JSON.parse(log.split('\n')[0]);
  const badDir = join(await mkdtemp(join(tmpdir(), 'mnema-concurrency-bad-')), 'bundle');
  const lonely = await project();
  await appendMemoryRecords(lonely, [acceptedRecord('mem_lonely', 'lonely')]);
  await writeFile(memoryFile(lonely, 'freshness.jsonl'), `${JSON.stringify(foreign)}\n`, 'utf8');
  const { manifest: badManifest } = await writeMemoryBundle(lonely, badDir);
  assert.equal(await readFile(join(badDir, 'freshness.jsonl'), 'utf8'), '', 'an export leaves such a row behind');
  // So the bundle has to be edited to carry one.
  const foreignLine = `${JSON.stringify(foreign)}\n`;
  await writeFile(join(badDir, 'freshness.jsonl'), foreignLine, 'utf8');
  const entry = badManifest.files.find((file) => file.path === 'freshness.jsonl');
  Object.assign(entry, { bytes: Buffer.byteLength(foreignLine), sha256: createHash('sha256').update(foreignLine).digest('hex') });
  await writeFile(join(badDir, 'manifest.json'), JSON.stringify(badManifest), 'utf8');
  const refused = await importMemoryBundle(orphanLog, badDir);
  assert.equal(refused.ok, false);
  assert.ok(refused.diagnostics.some((item) => item.path.startsWith('bundle:freshness.jsonl')));
});
