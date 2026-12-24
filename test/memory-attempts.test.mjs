// `mnema attempt` and the attempts card the session-start hook injects:
// ideas tested in a line of work, with verdicts, kept outside the
// conversation so context compaction cannot drop what was ruled out.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { foldSupersession } from '../lib/memory/latest-wins.mjs';
import { BOOT_CARD_CHARS } from '../lib/memory/boot-card.mjs';
import {
  ATTEMPT_CARD_CHARS,
  LINE_WIDTHS,
  RUNNING_STALE_HOURS,
  attemptsCard,
  attemptsHint,
  buildAttemptsCard,
  checkAttemptInput,
  compactAttemptsCard,
  ideaKey,
  listAttempts,
  parseStatement,
  selectAttempts,
  sessionAttemptsCard,
  statementOf,
  subagentAttemptsCard,
  writeAttempt,
} from '../lib/memory/attempts.mjs';

const cliPath = fromRepoRoot('bin', 'mnema.mjs');

function run(args, { input } = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, MNEMA_SCHEDULE: 'off', MNEMA_DISCOVERY: 'off' };
    delete env.CLAUDE_PROJECT_DIR;
    delete env.MNEMA_BIN;
    const child = spawn(process.execPath, [cliPath, ...args], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input ?? '');
  });
}

async function project() {
  const root = await mkdtemp(join(tmpdir(), 'mnema-attempts-'));
  assert.equal((await run(['init', '--root', root])).code, 0);
  return root;
}

// The ledger as readers see it: re-records are append-only, so the
// supersession backlinks are folded in at read time.
async function ledger(root) {
  const text = await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8');
  return foldSupersession(text.split('\n').filter(Boolean).map((line) => JSON.parse(line)));
}

async function inboxCount(root) {
  try {
    return (await readFile(join(root, '.mnema', 'inbox.jsonl'), 'utf8')).split('\n').filter(Boolean).length;
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
}

function attempt(root, idea, thread, verdict, extra = []) {
  return run(['attempt', idea, '--thread', thread, '--verdict', verdict, ...extra, '--root', root, '--json']);
}

function sessionContext(stdout) {
  return JSON.parse(stdout).hookSpecificOutput.additionalContext;
}

test('attempt records an accepted experiment record that validates and never enters the inbox', async () => {
  const root = await project();
  const written = await attempt(root, 'Jito bundle send path', 'speed', 'disproved', ['--result', 'p50 412 ms vs control 398 ms, n=200', '--ref', '~/send-path-timing/11-20']);
  assert.equal(written.code, 0, written.stderr);
  const body = JSON.parse(written.stdout);
  assert.equal(body.changed, true);
  assert.equal(body.attempt.thread, 'speed');
  assert.equal(body.attempt.verdict, 'disproved');
  assert.equal(body.attempt.text, 'DISPROVED: Jito bundle send path — p50 412 ms vs control 398 ms, n=200 [ref: ~/send-path-timing/11-20]');

  const [record] = await ledger(root);
  assert.equal(record.type, 'experiment');
  assert.equal(record.status, 'accepted');
  assert.equal(record.subject, 'attempt speed: Jito bundle send path');
  const identity = `idea-${createHash('sha256').update(ideaKey('Jito bundle send path')).digest('hex').slice(0, 12)}`;
  assert.deepEqual(record.tags, ['attempt', 'disproved', 'agent-recorded', identity]);
  assert.equal(record.confidence, 'medium');
  assert.equal(record.review.reviewed_by, 'auto');
  // Only the CLI call is evidence: an external results folder cannot make freshness retire it.
  assert.deepEqual(record.evidence.map((entry) => entry.kind), ['conversation']);
  assert.equal(await inboxCount(root), 0);
  assert.equal((await run(['validate', '--root', root])).code, 0);

  // Attempts are ordinary memory too: search finds them.
  assert.match((await run(['search', 'Jito bundle', '--root', root])).stdout, /DISPROVED: Jito bundle send path/);
});

test('re-recording an idea supersedes it; spelling variants are the same idea; threads are separate', async () => {
  const root = await project();
  const first = JSON.parse((await attempt(root, 'Nozomi relay', 'speed', 'running')).stdout);
  const second = JSON.parse((await attempt(root, '  nozomi   RELAY. ', 'speed', 'confirmed', ['--result', '-30 ms p50'])).stdout);
  assert.equal(second.superseded, first.attempt.id);
  const again = JSON.parse((await attempt(root, 'nozomi relay.', 'speed', 'confirmed', ['--result', '-30 ms p50'])).stdout);
  assert.equal(again.changed, false);
  assert.equal(again.attempt.id, second.attempt.id);
  const other = JSON.parse((await attempt(root, 'Nozomi relay', 'cost', 'disproved', ['--result', 'costs more'])).stdout);
  assert.equal(other.superseded, null);
  const updated = await attempt(root, 'Nozomi relay', 'cost', 'disproved', ['--result', 'costs 10% more']);
  assert.equal(updated.code, 0, updated.stderr);
  assert.equal(JSON.parse(updated.stdout).superseded, other.attempt.id);

  const listed = await listAttempts(root);
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.attempts.map((item) => [item.thread, item.verdict]).sort(), [['cost', 'disproved'], ['speed', 'confirmed']]);
  const records = await ledger(root);
  assert.equal(records.find((record) => record.id === first.attempt.id).status, 'superseded');
  assert.equal((await run(['validate', '--root', root])).code, 0);
});

test('bad input is refused and writes nothing', async () => {
  const root = await project();
  for (const args of [
    ['attempt', 'x', '--verdict', 'running'],
    ['attempt', 'x', '--thread', 'Speed Work', '--verdict', 'running'],
    ['attempt', 'x', '--thread', 'speed', '--verdict', 'maybe'],
    ['attempt', 'x', '--thread', 'speed'],
    ['attempt', 'x', '--thread', 'speed', '--verdict', 'disproved'],
    // An over-length --result is shortened with a warning, not refused (memory-cli-friction.test.mjs).
  ]) {
    const result = await run([...args, '--root', root]);
    assert.notEqual(result.code, 0, args.join(' '));
  }
  assert.throws(() => checkAttemptInput({ thread: 'speed', idea: '   ', verdict: 'running' }), /requires the idea/);
  assert.equal((await ledger(root)).length, 0);
});

test('secrets in an attempt are redacted before they are stored', async () => {
  const root = await project();
  const fake = `sk-${'a1'.repeat(15)}`;
  assert.equal((await attempt(root, 'send with key', 'speed', 'disproved', ['--result', `used ${fake}`])).code, 0);
  const text = await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8');
  assert.ok(!text.includes(fake));
  assert.match(text, /\[redacted:[0-9a-f]{6}\]/);
});

test('bare attempt prints the card, filtered by thread', async () => {
  const root = await project();
  assert.match((await run(['attempt', '--root', root])).stdout, /No attempts recorded\./);
  await attempt(root, 'Jito bundle', 'speed', 'disproved', ['--result', 'no gain']);
  await attempt(root, 'Smaller instance', 'cost', 'confirmed', ['--result', '-20 usd']);
  const all = (await run(['attempt', '--root', root])).stdout;
  assert.match(all, /Thread `speed`/);
  assert.match(all, /Thread `cost`/);
  const speed = (await run(['attempt', '--thread', 'speed', '--root', root])).stdout;
  assert.match(speed, /Ruled out[^\n]*:\n- \d{4}-\d\d-\d\d Jito bundle/);
  assert.doesNotMatch(speed, /cost/);
  const json = JSON.parse((await run(['attempt', '--thread', 'cost', '--json', '--root', root])).stdout);
  assert.deepEqual(json.attempts.map((item) => item.idea), ['Smaller instance']);
});

const NOW = new Date('2026-11-20T12:00:00Z');

function fakeAttempt(index, verdict, thread = 'speed', day = '2026-11-20') {
  return {
    id: `mem_attempt_${String(index).padStart(4, '0')}`,
    thread,
    idea: `idea ${index}`,
    verdict,
    text: `${verdict.toUpperCase()}: idea ${index} — ${'measured '.repeat(10)}`,
    created_at: `${day}T${String(10 + (index % 10)).padStart(2, '0')}:00:00Z`,
  };
}

test('the card groups by verdict and, over budget, drops inconclusive and confirmed before ruled-out and running', () => {
  assert.equal(buildAttemptsCard([]), '');
  const attempts = [
    ...Array.from({ length: 80 }, (_, index) => fakeAttempt(index, 'inconclusive')),
    ...Array.from({ length: 80 }, (_, index) => fakeAttempt(1000 + index, 'confirmed')),
    ...Array.from({ length: 10 }, (_, index) => fakeAttempt(200 + index, 'disproved')),
    fakeAttempt(300, 'running'),
  ];
  const card = buildAttemptsCard(attempts, { now: NOW });
  assert.ok(card.length <= ATTEMPT_CARD_CHARS, `card is ${card.length} chars`);
  const order = ['Running:', 'Ruled out', 'Confirmed:'].map((heading) => card.indexOf(heading));
  assert.ok(order.every((at) => at >= 0), card);
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  for (let index = 200; index < 210; index += 1) assert.match(card, new RegExp(`idea ${index} `));
  assert.match(card, /idea 300 /);
  assert.doesNotMatch(card, /Inconclusive:/);
  assert.match(card, /\+\d+ older not shown — run `mnema attempt --thread speed` before re-testing any idea/);
});

test('the card leaves out threads with no attempt in the last 30 days', () => {
  const now = new Date('2026-11-21T00:00:00Z');
  const record = (thread, verdict, at) => ({
    id: `mem_attempt_${thread}`,
    type: 'experiment',
    status: 'accepted',
    superseded_by: [],
    subject: `attempt ${thread}: an idea`,
    statement: `${verdict.toUpperCase()}: an idea`,
    tags: ['attempt', verdict],
    created_at: at,
  });
  const records = [record('old', 'disproved', '2026-09-01T00:00:00Z'), record('new', 'running', '2026-11-20T00:00:00Z')];
  assert.deepEqual(selectAttempts(records, { sinceDays: 30, now }).map((item) => item.thread), ['new']);
  assert.deepEqual(selectAttempts(records, { now }).map((item) => item.thread).sort(), ['new', 'old']);
  assert.equal(ideaKey(' Same  Idea! '), 'same idea');
});

test('session-start shows the attempts card after compaction, in lite and full boot modes', async () => {
  const root = await project();
  const empty = sessionContext((await run(['hook', 'session-start', '--root', root], { input: JSON.stringify({ source: 'compact' }) })).stdout);
  assert.doesNotMatch(empty, /Attempts \(agent-recorded/);
  assert.match(empty, /mnema attempt "<idea>"/, 'the protocol line teaches the command before any attempt exists');

  await attempt(root, 'Jito bundle', 'speed', 'disproved', ['--result', '412 vs 398 ms']);
  const lite = sessionContext((await run(['hook', 'session-start', '--root', root], { input: JSON.stringify({ source: 'compact' }) })).stdout);
  assert.doesNotMatch(lite, /re-injected after/);
  assert.equal(lite.split('attempt "<idea>"').length - 1, 1);
  assert.match(lite, /Attempts \(agent-recorded[\s\S]*speed \(1: 1 ruled out\):\n- \[ruled out\] \d{4}-\d\d-\d\d Jito bundle — 412 vs 398 ms/);
  assert.ok(lite.indexOf('Stage:') < lite.indexOf('Attempts (agent-recorded'), 'the card follows the boot card');

  const policyPath = join(root, '.mnema', 'policy.yaml');
  const policyText = await readFile(policyPath, 'utf8');
  const comments = policyText.split('\n').filter((line) => line.startsWith('#'));
  const policy = JSON.parse(policyText.split('\n').filter((line) => !line.startsWith('#')).join('\n'));
  await writeFile(policyPath, `${[...comments, JSON.stringify({ ...policy, context: { ...(policy.context ?? {}), boot: 'full' } }, null, 2)].join('\n')}\n`);
  const full = sessionContext((await run(['hook', 'session-start', '--root', root], { input: JSON.stringify({ source: 'clear' }) })).stdout);
  assert.doesNotMatch(full, /re-injected after/);
  assert.match(full, /- \[ruled out\] \d{4}-\d\d-\d\d Jito bundle/);
});


// ---------------------------------------------------------------------------
// Hardening: identity, evidence, history, warnings, card, validated read.

const WALLET_A = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
const WALLET_B = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';

test('two ideas that differ only by a wallet address stay two records and read differently on the card', async () => {
  const root = await project();
  const a = await writeAttempt(root, { thread: 'wallets', idea: `copy wallet ${WALLET_A}`, verdict: 'disproved', result: 'lost 3 of 4 trades' });
  const b = await writeAttempt(root, { thread: 'wallets', idea: `copy wallet ${WALLET_B}`, verdict: 'confirmed', result: 'won 5 of 6 trades' });
  assert.equal(a.changed, true);
  assert.equal(b.changed, true);
  assert.equal(b.superseded, null, 'the second wallet must not supersede the first');
  const text = await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8');
  assert.ok(!text.includes(WALLET_A) && !text.includes(WALLET_B));
  const listed = await listAttempts(root);
  assert.equal(listed.attempts.length, 2);
  const card = buildAttemptsCard(listed.attempts);
  const marks = card.match(/\[redacted:[0-9a-f]{6}\]/g);
  assert.equal(new Set(marks).size, 2, card);
  // Re-recording the first wallet finds the first record, not the second.
  const again = await writeAttempt(root, { thread: 'wallets', idea: `copy wallet ${WALLET_A}`, verdict: 'inconclusive', result: 'mixed' });
  assert.equal(again.superseded, a.attempt.id);
});

test('statement parsing round-trips what statementOf writes', () => {
  const cases = [
    { idea: 'plain idea', verdict: 'disproved', result: 'p50 412 ms', ref: '~/t/11-20', earlier: [] },
    { idea: 'a — b idea', verdict: 'confirmed', result: 'faster — by 3 ms [ref: fake]', ref: '', earlier: ['DISPROVED 2026-11-18 — x'] },
    { idea: 'only idea', verdict: 'running', result: '', ref: 'ref [with] brackets', earlier: ['CONFIRMED 2026-11-19', 'DISPROVED 2026-11-18 — y'] },
    { idea: 'nothing', verdict: 'running', result: '', ref: '', earlier: [] },
    { idea: 'old', verdict: 'disproved', result: 'r', ref: '', earlier: ['A 2026-11-01', 'B 2026-11-02', 'C 2026-11-03'], older: 4 },
  ];
  for (const fields of cases) {
    const statement = statementOf(fields);
    const parsed = parseStatement(statement, fields.idea);
    assert.equal(parsed.ref, fields.ref, statement);
    assert.deepEqual(parsed.earlier, fields.earlier, statement);
    assert.equal(parsed.older, fields.older ?? 0, statement);
    // A result containing the ref marker is neutralised, so the parse is exact.
    assert.equal(parsed.result, fields.result.replace('[ref:', '[ref;'), statement);
  }
});

test('the same verdict keeps the earlier result and ref; a new verdict keeps only the ref', async () => {
  const root = await project();
  await writeAttempt(root, { thread: 'speed', idea: 'Nozomi relay', verdict: 'running', result: 'p50 400 ms so far', ref: '~/timing/11-20' });
  const same = await writeAttempt(root, { thread: 'speed', idea: 'Nozomi relay', verdict: 'running' });
  assert.equal(same.changed, false, 'same verdict, same carried values is a no-op');
  // The old result belongs to the old verdict: confirmed must bring its own.
  await assert.rejects(writeAttempt(root, { thread: 'speed', idea: 'nozomi relay', verdict: 'confirmed' }), /--result/);
  const verdict = await writeAttempt(root, { thread: 'speed', idea: 'nozomi relay', verdict: 'confirmed', result: 'p50 -30 ms, n=200' });
  assert.match(verdict.attempt.text, /^CONFIRMED: nozomi relay — p50 -30 ms, n=200 \[ref: ~\/timing\/11-20\] \(earlier: RUNNING \d{4}-\d\d-\d\d — p50 400 ms so far\)$/);
  const again = await writeAttempt(root, { thread: 'speed', idea: 'nozomi relay', verdict: 'confirmed' });
  assert.equal(again.changed, false, 'the confirmed result carries within the same verdict');
});

test('the history keeps three earlier entries and counts the rest; a changed result is history too', async () => {
  const root = await project();
  const at = (day) => ({ now: new Date(`2026-11-${day}T10:00:00Z`) });
  await writeAttempt(root, { thread: 'speed', idea: 'relay', verdict: 'disproved', result: 'slower' }, at(15));
  await writeAttempt(root, { thread: 'speed', idea: 'relay', verdict: 'inconclusive', result: 'noisy' }, at(16));
  await writeAttempt(root, { thread: 'speed', idea: 'relay', verdict: 'running', result: 'again' }, at(17));
  const third = await writeAttempt(root, { thread: 'speed', idea: 'relay', verdict: 'confirmed', result: 'faster' }, at(18));
  assert.equal(
    third.attempt.text,
    'CONFIRMED: relay — faster (earlier: RUNNING 2026-11-17 — again) (earlier: INCONCLUSIVE 2026-11-16 — noisy) (earlier: DISPROVED 2026-11-15 — slower)',
  );
  const fourth = await writeAttempt(root, { thread: 'speed', idea: 'relay', verdict: 'disproved', result: 'worse' }, at(19));
  assert.equal(
    fourth.attempt.text,
    'DISPROVED: relay — worse (earlier: CONFIRMED 2026-11-18 — faster) (earlier: RUNNING 2026-11-17 — again) (earlier: INCONCLUSIVE 2026-11-16 — noisy) (+1 older)',
  );
  // Same verdict, new number: the old number stays visible.
  const fifth = await writeAttempt(root, { thread: 'speed', idea: 'relay', verdict: 'disproved', result: 'much worse' }, at(20));
  assert.match(fifth.attempt.text, /^DISPROVED: relay — much worse \(earlier: DISPROVED 2026-11-19 — worse\) \(earlier: CONFIRMED [^)]*\) \(earlier: RUNNING [^)]*\) \(\+2 older\)$/);
  assert.equal((await run(['validate', '--root', root])).code, 0);
});

test('a verdict that needs evidence is refused without a result, unless one carries forward', async () => {
  const root = await project();
  await assert.rejects(writeAttempt(root, { thread: 'speed', idea: 'x', verdict: 'disproved' }), /--result/);
  await writeAttempt(root, { thread: 'speed', idea: 'x', verdict: 'running' });
  await assert.rejects(writeAttempt(root, { thread: 'speed', idea: 'x', verdict: 'confirmed' }), /--result/);
  assert.equal((await ledger(root)).length, 1, 'a refused write changes nothing');
  // The lock was released: a later write still works.
  assert.equal((await writeAttempt(root, { thread: 'speed', idea: 'x', verdict: 'confirmed', result: 'ok' })).changed, true);
});

test('writes warn about similar attempts, new threads and results memory already holds', async () => {
  const root = await project();
  const first = await writeAttempt(root, { thread: 'speed', idea: 'send through Jito bundle endpoint', verdict: 'disproved', result: 'no gain' });
  assert.deepEqual(first.warnings, []);
  const similar = await writeAttempt(root, { thread: 'speed', idea: 'send through the Jito bundle endpoint', verdict: 'running' });
  assert.equal(similar.warnings.length, 1, similar.warnings.join('|'));
  assert.match(similar.warnings[0], new RegExp(`^similar attempt ${first.attempt.id} \\(speed, DISPROVED\\): send through Jito bundle endpoint$`));
  const other = await writeAttempt(root, { thread: 'cost', idea: 'smaller instance size', verdict: 'running' });
  assert.deepEqual(other.warnings, ['new thread cost; existing threads: speed']);
  const same = await writeAttempt(root, { thread: 'cost', idea: 'smaller instance size', verdict: 'disproved', result: 'slow' });
  assert.deepEqual(same.warnings, [], 'the same idea in its own thread is not a duplicate');

  const doc = {
    schema_version: 'project-memory.event.v1',
    id: 'mem_doc_result_0001',
    type: 'result',
    scope: 'project',
    subject: 'priority fee set to zero microlamports',
    statement: 'Priority fee of zero microlamports lowered landing rate in the fee test.',
    status: 'accepted',
    valid_from: '2026-11-01T00:00:00Z',
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'conversation', ref: 'doc', observed_at: '2026-11-01T00:00:00Z' }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'auto', reviewed_at: '2026-11-01T00:00:00Z' },
    tags: ['result'],
    created_by: 'agent',
    created_at: '2026-11-01T00:00:00Z',
  };
  await appendFile(join(root, '.mnema', 'events.jsonl'), `${JSON.stringify(doc)}\n`);
  const known = await writeAttempt(root, { thread: 'cost', idea: 'set priority fee to zero microlamports', verdict: 'running' });
  assert.equal(known.ok, true, JSON.stringify(known.diagnostics));
  assert.deepEqual(known.warnings, ['memory already has mem_doc_result_0001: priority fee set to zero microlamports']);
});

test('twenty stale running attempts do not hide forty ruled-out ideas', () => {
  const stale = Array.from({ length: 40 }, (_, index) => ({ ...fakeAttempt(index, 'running'), created_at: `2026-11-18T${String(index % 10).padStart(2, '0')}:00:00Z` }));
  const ruledOut = Array.from({ length: 90 }, (_, index) => fakeAttempt(100 + index, 'disproved'));
  const card = buildAttemptsCard([...stale, ...ruledOut].sort((a, b) => b.created_at.localeCompare(a.created_at)), { now: NOW });
  assert.ok(card.length <= ATTEMPT_CARD_CHARS);
  assert.match(card, /Ruled out[^\n]*:\n- 2026-11-20 idea 1\d\d — /);
  assert.match(card, /\+\d+ older not shown/);
  assert.doesNotMatch(card, /running\? no update/, 'stale running yields to ruled-out when space is short');
  // With room for both, the stale ones follow the ruled-out ones, as one short line each.
  const small = buildAttemptsCard([...stale.slice(0, 3), ...ruledOut.slice(0, 3)], { now: NOW });
  assert.ok(small.indexOf('Ruled out') < small.indexOf('running? no update since'), small);
  assert.match(small, /- 2026-11-18 idea \d — running\? no update since 2026-11-18T0\d:00Z/);
  assert.equal(RUNNING_STALE_HOURS, 12);
});

test('at most five fresh running attempts lead the card', () => {
  const fresh = Array.from({ length: 8 }, (_, index) => fakeAttempt(index, 'running'));
  const ruledOut = Array.from({ length: 90 }, (_, index) => fakeAttempt(100 + index, 'disproved'));
  const card = buildAttemptsCard([...fresh, ...ruledOut], { now: NOW });
  assert.ok(card.length <= ATTEMPT_CARD_CHARS);
  assert.equal(card.match(/- 2026-11-20 idea \d — measured/g)?.length ?? 0, 5);
  assert.match(card, /idea 1\d\d /);
});

test('threads idle past the window become one summary line each, and the line cap is 400', () => {
  const idle = (thread, verdicts, day) => verdicts.map((verdict, index) => ({ ...fakeAttempt(index, verdict, thread, day), id: `mem_${thread}_${index}` }));
  const attempts = [
    ...fakeAttempts(),
    ...idle('old-fees', ['disproved', 'disproved', 'confirmed'], '2026-09-01'),
  ];
  const card = buildAttemptsCard(attempts, { now: NOW, idleDays: 30, cli: 'mnema' });
  assert.match(card, /^Idle thread old-fees \(last 2026-09-01\): 2 ruled out, 1 confirmed — mnema attempt --thread old-fees$/m);
  assert.doesNotMatch(card, /Thread `old-fees`/);
  assert.match(card, /Thread `speed`/);
  const long = { ...fakeAttempt(1, 'disproved'), text: `DISPROVED: idea 1 — ${'x'.repeat(600)}` };
  const longLine = buildAttemptsCard([long], { now: NOW }).split('\n').find((line) => line.startsWith('- 2026'));
  assert.equal(longLine.length, 400);
});

function fakeAttempts() {
  return [fakeAttempt(1, 'disproved'), fakeAttempt(2, 'running')];
}

test('an invalid ledger is refused, never rendered as an empty or partial card', async () => {
  const root = await project();
  await writeAttempt(root, { thread: 'speed', idea: 'relay', verdict: 'disproved', result: 'slower' });
  await appendFile(join(root, '.mnema', 'events.jsonl'), '{"id": "broken"}\n');
  const listed = await listAttempts(root);
  assert.equal(listed.ok, false);
  assert.ok(listed.diagnostics.length > 0);
  await assert.rejects(sessionAttemptsCard(root), /unreadable/);
  await assert.rejects(subagentAttemptsCard(root), /unreadable/);
});

test('the subagent card is a count line per thread plus the focused thread\'s ruled-out items, in 600 characters or fewer', async () => {
  const root = await project();
  assert.equal(await subagentAttemptsCard(root, { now: new Date() }), '');
  await writeAttempt(root, { thread: 'speed', idea: 'Jito bundle', verdict: 'disproved', result: 'no gain' });
  await writeAttempt(root, { thread: 'speed', idea: 'Nozomi relay', verdict: 'confirmed', result: 'faster' });
  for (let index = 0; index < 12; index += 1) {
    await writeAttempt(root, { thread: 'cost', idea: `option number ${index} ${'long '.repeat(30)}`.slice(0, 190), verdict: 'disproved', result: 'worse' });
  }
  const card = await subagentAttemptsCard(root, { cli: 'mnema', now: new Date() });
  assert.ok(card.length > 0 && card.length <= 600, `card is ${card.length} chars`);
  assert.match(card, /^speed \(2: 1 confirmed, 1 ruled out\)$/m);
  assert.match(card, /^cost \(12: 12 ruled out\):$/m);
  assert.match(card, /option number 11/, 'the newest ruled-out ideas are listed');
  assert.doesNotMatch(card, /Jito bundle/, 'a thread that is not focused is one count line');
  assert.match(card, /mnema attempt/);
  assert.doesNotMatch(card, /Nozomi/, 'only running and ruled-out ideas are listed');
});

test('a password-style secret leaves no hash of itself in the record; opaque tokens get a fingerprint', async () => {
  const root = await project();
  const written = await writeAttempt(root, { thread: 'creds', idea: 'login with password=Summer2024! on relay', verdict: 'running', result: `token ${WALLET_A}` });
  assert.equal(written.ok, true);
  const text = await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8');
  const raw = 'login with password=Summer2024! on relay';
  const sha = (value) => createHash('sha256').update(value).digest('hex');
  for (const value of ['password=Summer2024!', 'Summer2024!', raw, ideaKey(raw)]) {
    assert.ok(!text.includes(sha(value).slice(0, 6)) && !text.includes(sha(value).slice(0, 12)), value);
  }
  assert.ok(!text.includes('Summer2024'));
  assert.match(text, /login with \[redacted\] on relay/);
  assert.match(text, new RegExp(`\\[redacted:${sha(WALLET_A).slice(0, 6)}\\]`));
});

test('short ideas do not trigger similar-attempt warnings', async () => {
  const root = await project();
  await writeAttempt(root, { thread: 'speed', idea: 'use jito', verdict: 'disproved', result: 'no gain' });
  const second = await writeAttempt(root, { thread: 'speed', idea: 'use jito now', verdict: 'running' });
  assert.deepEqual(second.warnings, []);
});

test('search labels attempt records as agent-recorded', async () => {
  const root = await project();
  await writeAttempt(root, { thread: 'speed', idea: 'Jito bundle send path', verdict: 'disproved', result: 'no gain' });
  const compact = (await run(['search', 'Jito bundle', '--root', root])).stdout;
  assert.match(compact, /experiment[^\n]*agent-recorded[^\n]*:/);
});

test('evidence cites the commit of the directory the work happened in', async () => {
  const root = await project();
  const work = await mkdtemp(join(tmpdir(), 'mnema-attempts-work-'));
  const git = (args) => new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd: work });
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`git ${args.join(' ')} failed`))));
  });
  await git(['init', '-q']);
  await git(['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'work']);
  const written = await writeAttempt(root, { thread: 'speed', idea: 'relay', verdict: 'running' }, { evidenceDir: work });
  assert.equal(written.ok, true);
  const [record] = await ledger(root);
  assert.match(record.evidence[0].ref, /^cli: mnema attempt @ [0-9a-f]{7,}$/);
});

for (const threadCount of [10, 25, 40, 100]) {
  test(`the card stays within its cap with ${threadCount} threads and shows the newest ruled-out idea`, () => {
    const attempts = [];
    for (let thread = 0; thread < threadCount; thread += 1) {
      for (let index = 0; index < 4; index += 1) {
        attempts.push({
          ...fakeAttempt(thread * 10 + index, index === 0 ? 'confirmed' : 'disproved', `thread-${String(thread).padStart(3, '0')}`, '2026-11-20'),
          id: `mem_t${thread}_${index}`,
          idea: `thread ${thread} idea ${index}`,
          text: `${index === 0 ? 'CONFIRMED' : 'DISPROVED'}: thread ${thread} idea ${index} — ${'measured '.repeat(10)}`,
          // Later threads are newer; minutes keep every attempt distinct.
          created_at: `2026-11-20T${String(Math.floor(thread / 6)).padStart(2, '0')}:${String((thread % 6) * 10 + index).padStart(2, '0')}:00Z`,
        });
      }
    }
    attempts.sort((a, b) => b.created_at.localeCompare(a.created_at));
    const card = buildAttemptsCard(attempts, { now: NOW, idleDays: 30 });
    assert.ok(card.length <= ATTEMPT_CARD_CHARS, `card is ${card.length} chars`);
    const newest = threadCount - 1;
    assert.match(card, new RegExp(`Thread \`thread-${String(newest).padStart(3, '0')}\``));
    assert.match(card, new RegExp(`thread ${newest} idea [123] `));
    if (threadCount > 25) assert.match(card, /\+\d+ more threads: mnema attempt --all/);
  });
}

function longAttempt(index, verdict, resultChars, thread = 'relay-speed') {
  const idea = `idea ${String(index).padStart(3, '0')}`;
  return {
    ...fakeAttempt(index, verdict, thread),
    idea,
    text: `${verdict.toUpperCase()}: ${idea} — ${'r'.repeat(resultChars)}`,
    created_at: `2026-11-${String(1 + (index % 19)).padStart(2, '0')}T${String(10 + (index % 10)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}:00Z`, // unique per index: no ties
  };
}

const cardLines = (card) => card.split('\n').filter((line) => line.startsWith('- 2026'));

test('eighteen long attempts in one thread all show, with narrower lines and no "+N more"', () => {
  const attempts = Array.from({ length: 18 }, (_, index) => longAttempt(index, index % 3 === 0 ? 'confirmed' : 'disproved', 450));
  const card = buildAttemptsCard(attempts, { now: NOW });
  assert.ok(card.length <= ATTEMPT_CARD_CHARS, String(card.length));
  for (let index = 0; index < 18; index += 1) assert.match(card, new RegExp(`idea ${String(index).padStart(3, '0')} `));
  assert.doesNotMatch(card, /\+\d+ older not shown/);
  assert.equal(cardLines(card).length, 18);
  assert.ok(cardLines(card).every((line) => line.length < 400));
});

test('a few short attempts keep the full 400-character lines', () => {
  const attempts = [longAttempt(1, 'disproved', 600), longAttempt(2, 'disproved', 100), longAttempt(3, 'confirmed', 300)];
  const lines = cardLines(buildAttemptsCard(attempts, { now: NOW }));
  assert.equal(Math.max(...lines.map((line) => line.length)), 400);
  assert.match(lines.join('\n'), /idea 002 — r{100}$/m);
  assert.match(lines.join('\n'), /idea 003 — r{300}$/m);
});

test('eighty long attempts narrow to 130 characters, then drop by priority with a correct count', () => {
  assert.deepEqual([...LINE_WIDTHS], [400, 240, 170, 130]);
  const attempts = Array.from({ length: 80 }, (_, index) => longAttempt(index, index % 2 === 0 ? 'confirmed' : 'disproved', 450));
  const card = buildAttemptsCard(attempts, { now: NOW });
  assert.ok(card.length <= ATTEMPT_CARD_CHARS, String(card.length));
  const lines = cardLines(card);
  assert.equal(Math.max(...lines.map((line) => line.length)), 130);
  const hidden = Number(card.match(/\+(\d+) older not shown/)[1]);
  assert.equal(hidden, 80 - lines.length);
  assert.ok(hidden > 0);
  assert.ok(card.includes('Ruled out'));
  // Ruled-out ideas are kept before any confirmed one.
  const shownVerdict = (line) => (Number(line.match(/idea (\d+)/)[1]) % 2 === 0 ? 'confirmed' : 'disproved');
  const shown = lines.map(shownVerdict);
  assert.equal(shown.filter((verdict) => verdict === 'disproved').length, 40 > lines.length ? lines.length : 40);
});

test('the card is deterministic', () => {
  const attempts = Array.from({ length: 30 }, (_, index) => longAttempt(index, index % 2 ? 'disproved' : 'inconclusive', 400));
  assert.equal(buildAttemptsCard(attempts, { now: NOW }), buildAttemptsCard([...attempts], { now: NOW }));
});

test('the boot card and the attempts card fit the hook limit together', () => {
  assert.ok(BOOT_CARD_CHARS + ATTEMPT_CARD_CHARS + 1000 <= 10000);
});

test('27 attempts with long ideas and results all show, each with the start of its result', () => {
  const attempts = Array.from({ length: 27 }, (_, index) => {
    const idea = `route variant ${String(index).padStart(2, '0')} ${'idea words '.repeat(20)}`.slice(0, 200).trim();
    const result = `p50 ${100 + index}ms ${'measured detail '.repeat(20)}`.slice(0, 250).trim();
    return { ...longAttempt(index, 'disproved', 0), idea, text: `DISPROVED: ${idea} — ${result}` };
  });
  const card = buildAttemptsCard(attempts, { now: NOW });
  assert.ok(card.length <= ATTEMPT_CARD_CHARS, String(card.length));
  assert.doesNotMatch(card, /older not shown/);
  const lines = cardLines(card);
  assert.equal(lines.length, 27);
  for (let index = 0; index < 27; index += 1) {
    const line = lines.find((item) => item.includes(`route variant ${String(index).padStart(2, '0')}`));
    assert.match(line, new RegExp(` — p50 ${100 + index}ms`), line);
  }
});

test('a clipped line keeps at least 40 characters of idea and the start of the result', () => {
  const idea = `Compare relay ${'alpha '.repeat(40)}`.trim();
  const attempt = { ...longAttempt(1, 'disproved', 0), idea, text: `DISPROVED: ${idea} — p50 212ms then ${'z'.repeat(400)}` };
  const line = cardLines(buildAttemptsCard([attempt, { ...attempt, id: 'b', idea: 'other', text: `DISPROVED: other — ${'y'.repeat(500)}`, created_at: '2026-11-19T10:00:00Z' }], { now: NOW })).find((item) => item.includes('Compare relay'));
  assert.ok(line.length <= 400);
  assert.match(line, /Compare relay alpha alpha[^—]* — p50 212ms then/);
  assert.ok(line.split(' — ')[0].length - '- 2026-11-20 '.length >= 40);
});

test('attempts cards, hint, and writeAttempt evidence ref honor MNEMA_CLI_NAME', async () => {
  const root = await project();
  const prev = process.env.MNEMA_CLI_NAME;
  process.env.MNEMA_CLI_NAME = 'aw-memory';
  try {
    assert.match(attemptsHint(), /`aw-memory attempt/);
    assert.match(await sessionAttemptsCard(root), /`aw-memory attempt/);

    const wrote = await writeAttempt(root, { thread: 'speed', idea: 'batch reads', verdict: 'disproved', result: 'n=5 12ms' });
    assert.equal(wrote.ok, true);
    const records = await ledger(root);
    assert.match(records.at(-1).evidence[0].ref, /^cli: aw-memory attempt/);

    const list = await listAttempts(root);
    assert.match(buildAttemptsCard(list.attempts, { now: new Date() }), /`aw-memory attempt/);
    assert.match(compactAttemptsCard(list.attempts, { now: new Date() }), /`aw-memory attempt/);
    assert.match(attemptsCard(await ledger(root), { now: new Date() }), /`aw-memory attempt/);
    assert.match(await subagentAttemptsCard(root, { now: new Date() }), /`aw-memory attempt`/);
  } finally {
    if (prev === undefined) delete process.env.MNEMA_CLI_NAME;
    else process.env.MNEMA_CLI_NAME = prev;
  }
});

test('compact counts separate stale and running attempts at the label cutoff', () => {
  const now = new Date('2026-01-02T00:00:00Z');
  const attempts = ['2026-01-01T12:00:00Z', '2026-01-01T11:59:59Z', '2026-01-01T11:00:00Z']
    .map((created_at, index) => ({ thread: 'speed', verdict: 'running', idea: `idea ${index}`, text: '', created_at }));
  const card = compactAttemptsCard(attempts, { now });
  assert.match(card, /speed \(3: 1 running, 2 stale\)/);
  assert.match(card, /--verdict/);
});
