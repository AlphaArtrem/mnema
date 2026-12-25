// Ids and commit SHAs survive in text that hands work over; secrets do not.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findRedactionIssues, redactSecrets, scrubHeuristicSecrets } from '../lib/memory/redaction.mjs';
import { currentHandoffStatus, writeStageOrHandoff } from '../lib/memory/stage-handoff.mjs';
import { appendThreadEvent, createThread, readThread } from '../lib/memory/threads.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';

const SHA = 'f3a9d4c2b1e07a6958d3c4b2a1f0e9d8c7b6a5f4';
const IDS = ['mem_handoff_2f0967c75114', 'mem_attempt_1b90d9a34f48', 'mem_record_193d9978405e', 'mem_import_script_193d9978405e'];
const HEX_32 = 'f3a9d4c2b1e07a6958d3c4b2a1f0e9d8';
// Built at run time so no secret-shaped literal is committed.
const GHP = `ghp_${'a1B2'.repeat(9)}`;

async function store() {
  const root = await mkdtemp(join(tmpdir(), 'mnema-ids-'));
  await initMemoryProject(root);
  return root;
}

test('a stage, a handoff and a note keep memory ids and shorten a commit SHA', async () => {
  const root = await store();
  const text = `Next: open ${IDS.join(' and ')} at ${SHA}, see /commit/${SHA}`;
  const expected = text.replaceAll(SHA, SHA.slice(0, 7));
  for (const kind of ['state', 'handoff']) {
    const written = await writeStageOrHandoff(root, kind, text);
    assert.equal(written.record.text, expected, kind);
  }
  assert.equal((await currentHandoffStatus(root)).handoff.text, expected);
  const { id: thread } = (await createThread(root, { title: 'work' })).thread;
  await appendThreadEvent(root, thread, { text });
  assert.equal((await readThread(root, thread)).events.at(-1).text, expected);
});

test('secrets stay masked where ids are kept', async () => {
  for (const secret of [HEX_32, `token=${SHA}`, `DEPLOY_TOKEN=${SHA}`, GHP, `mem_${HEX_32}`, `${SHA}ab`]) {
    const out = redactSecrets(`use ${secret} now`, { keepIds: true });
    assert.match(out, /\[redacted\]/, secret);
    assert.ok(!out.includes(SHA.slice(0, 12)) && !out.includes(HEX_32.slice(0, 12)) && !out.includes(GHP), secret);
  }
  // Without the option the strict rule is unchanged.
  assert.equal(redactSecrets(`at ${SHA}`), 'at [redacted]');
});

test('a note is redacted before it is stored, and masking is not reported as a cut', async () => {
  const root = await store();
  const { id: thread } = (await createThread(root, { title: 'work' })).thread;
  const masked = await appendThreadEvent(root, thread, { text: `login with ${GHP}` });
  assert.equal(masked.cut, undefined);
  assert.equal((await readThread(root, thread)).events.at(-1).text, 'login with [redacted]');
  const long = await appendThreadEvent(root, thread, { text: 'texts '.repeat(500) });
  assert.deepEqual(long.cut, { kept: 2000, length: 2999 });
});

const VALUE = 'hunter2-hunter2';
const NEW_FORMATS = [
  [`DB_PASSWORD=${VALUE}`, 'DB_PASSWORD=[redacted]'],
  [`client_secret="${VALUE}"`, 'client_secret="[redacted]"'],
  [`clientSecret: '${VALUE}'`, "clientSecret: '[redacted]'"],
  [`{"password": "${VALUE}"}`, '{"password": "[redacted]"}'],
  [`{\\"password\\": \\"${VALUE}\\"}`, '{\\"password\\": \\"[redacted]\\"}'],
  [`AWS_SECRET_ACCESS_KEY=${'a1b2'.repeat(4)}`, 'AWS_SECRET_ACCESS_KEY=[redacted]'],
  [`github_pat_${'a1B2_'.repeat(6)}`, '[redacted]'],
  [`eyJ${'hbGci1'.repeat(3)}.eyJ${'zdWIi2'.repeat(3)}.${'s1g'.repeat(8)}`, '[redacted]'],
  [`AIza${'a1B2c'.repeat(7)}`, '[redacted]'],
  [`Authorization: Bearer ${'a1b2.'.repeat(4)}`, 'Authorization: Bearer [redacted]'],
];

test('common labelled secrets and token shapes are masked, once', () => {
  for (const [text, expected] of NEW_FORMATS) {
    const out = redactSecrets(text);
    assert.equal(out, expected);
    assert.equal(redactSecrets(out), out, `masking twice changes ${out}`);
    assert.ok(findRedactionIssues({ text }).length > 0, `not found: ${expected}`);
    assert.deepEqual(findRedactionIssues({ text }, '$', { heuristics: false }), [], `would fail a stored ledger: ${expected}`);
  }
});

test('code that names a secret without holding one is left alone', () => {
  for (const line of [
    'the author: Jane Whittaker', 'cacheKey = buildKey(parts)', 'nextToken: undefined', 'pageToken=continuation',
    'dbPassword = readSecret("db")', 'DB_PASSWORD=${DB_PASSWORD}', 'DB_PASSWORD=$DB_PASSWORD', 'dbPassword: process.env.DB_PASSWORD',
    'bearer authentication-required', 'maxTokens: 4096000000', 'primaryKey: customer_id_2',
  ]) assert.equal(redactSecrets(line), line);
});

test('text that is already masked is accepted by the strict pattern too', () => {
  for (const marker of ['[REDACTED]', '[redacted]', '"[redacted:a1b2c3]"', '[REDACTED].']) {
    assert.deepEqual(findRedactionIssues({ text: `password: ${marker}` }), [], marker);
  }
  for (const text of ['password=[redacted], next', '{"password":"[redacted]","a":1}', 'password=[redacted]&page=2']) assert.deepEqual(findRedactionIssues({ text }), [], text);
  for (const joint of ['', ',', ';', '.', ')', '&', "'", '"', '\\n', "'$", '"-']) {
    assert.ok(findRedactionIssues({ text: `password=[redacted]${joint}${VALUE}` }).length > 0, `a value after "${joint}" is still found`);
  }
});

test('a plain password= is left for the strict pattern, so a new record is refused rather than quietly masked', () => {
  const value = { text: `use password=${VALUE} here` };
  assert.deepEqual(scrubHeuristicSecrets(value), { value, paths: [] });
  assert.equal(findRedactionIssues(value)[0].code, 'redaction.assignment_secret');
});

test('labelled matching stays fast on long input', () => {
  const started = performance.now();
  redactSecrets('password_'.repeat(20_000));
  redactSecrets('a-'.repeat(100_000));
  redactSecrets(`Bearer ${'a.'.repeat(100_000)}`);
  redactSecrets('eyJ-'.repeat(50_000));
  redactSecrets(`eyJ${'a'.repeat(9)}.`.repeat(15_000));
  redactSecrets(`bearer${' '.repeat(200_000)}`);
  redactSecrets('bearer '.repeat(30_000));
  redactSecrets(`${'1 '.repeat(32)}x `.repeat(3_000));
  assert.ok(performance.now() - started < 3_000);
});
