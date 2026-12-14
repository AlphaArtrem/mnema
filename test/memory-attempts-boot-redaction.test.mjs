// Attempt records stay out of every boot path (the session-start attempts
// card covers them) and stay searchable; redactSecrets also removes keypair
// byte arrays and seed phrases without touching ordinary prose.
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { createHash } from 'node:crypto';
import { findRedactionIssues, redactSecrets } from '../lib/memory/redaction.mjs';
import { BIP39_ENGLISH } from '../lib/memory/bip39-english.mjs';
import { validateAppendRecords, validateMemoryRecords } from '../lib/memory/validate.mjs';
import { redactLines } from '../lib/memory/ai-reviewer.mjs';
import { claimsToBeCurrent, isCurrentStateFact } from '../lib/memory/projections.mjs';

const cliPath = fromRepoRoot('bin', 'mnema.mjs');

function run(args) {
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
    child.stdin.end('');
  });
}

const IDEA = 'priority fee is set to 0 microlamports';

async function projectWithAttempt() {
  const root = await mkdtemp(join(tmpdir(), 'mnema-attempt-boot-'));
  assert.equal((await run(['init', '--root', root])).code, 0);
  const attempt = await run(['attempt', IDEA, '--thread', 'speed', '--verdict', 'disproved', '--result', 'landed slower', '--root', root]);
  assert.equal(attempt.code, 0, attempt.stderr);
  // A real current-state fact next to it, so the boot is not empty.
  const stage = await run(['stage', 'Stage: paper trading with the fee set elsewhere', '--root', root]);
  assert.equal(stage.code, 0, stage.stderr);
  return root;
}

test('attempt-tagged experiments never read as current state', () => {
  const record = { type: 'experiment', tags: ['attempt', 'disproved'], statement: `DISPROVED: ${IDEA} — slower` };
  assert.equal(isCurrentStateFact(record), false);
  assert.equal(claimsToBeCurrent(record), false);
  const plain = { type: 'experiment', tags: [], statement: 'The fee is set to 0 microlamports' };
  assert.equal(isCurrentStateFact(plain), true);
});

test('boot, boot --task, boot --lite and projections exclude attempts; search and show keep them', async () => {
  const root = await projectWithAttempt();
  for (const args of [['boot'], ['boot', '--task', 'priority fee microlamports'], ['boot', '--lite'], ['boot', '--json']]) {
    const out = await run([...args, '--root', root]);
    assert.equal(out.code, 0, out.stderr);
    assert.ok(!out.stdout.includes('0 microlamports') && !out.stdout.includes('landed slower'), `${args.join(' ')} leaked an attempt:\n${out.stdout}`);
  }
  assert.equal((await run(['project', 'docs', '--root', root])).code, 0);
  const dir = join(root, '.mnema', 'projections');
  for (const name of await readdir(dir)) {
    if (name === 'retired-superseded.md') continue;
    const text = await readFile(join(dir, name), 'utf8').catch(() => '');
    assert.ok(!text.includes('microlamports'), `${name} leaked an attempt`);
  }
  const search = await run(['search', 'microlamports', '--root', root, '--json']);
  assert.equal(search.code, 0, search.stderr);
  const found = JSON.parse(search.stdout);
  const records = found.records ?? found.matches ?? found;
  assert.ok(JSON.stringify(records).includes('microlamports'), 'search must still find the attempt');
});

test('redacts keypair byte arrays', () => {
  const bytes = Array.from({ length: 64 }, (_, i) => (i * 37) % 256).join(',');
  assert.equal(redactSecrets(`key [${bytes}] end`), 'key [redacted] end');
  assert.equal(redactSecrets(`key [ ${bytes.split(',').join(', ')} ]`), 'key [redacted]');
  assert.ok(findRedactionIssues({ text: `[${bytes}]` }).some((issue) => issue.code === 'redaction.keypair_bytes'));
});

test('does not redact short or out-of-range integer lists', () => {
  const short = Array.from({ length: 31 }, (_, i) => i).join(',');
  assert.equal(redactSecrets(`[${short}]`), `[${short}]`);
  const big = Array.from({ length: 40 }, (_, i) => 300 + i).join(',');
  assert.equal(redactSecrets(`[${big}]`), `[${big}]`);
});

const PHRASE_12 = 'abandon ability able about above absent absorb abstract absurd abuse access accident';

test('redacts 12 and 24 word mnemonic phrases', () => {
  const words = PHRASE_12.split(' ');
  assert.ok(!redactSecrets(`wallet: ${PHRASE_12}, done`).includes('abandon'));
  assert.equal(redactSecrets(`phrase: ${PHRASE_12}.`), 'phrase: [redacted].');
  const phrase24 = [...words, ...words].join(' ');
  assert.equal(redactSecrets(phrase24), '[redacted]');
  assert.ok(findRedactionIssues({ text: PHRASE_12 }).some((issue) => issue.code === 'redaction.mnemonic_phrase'));
});

test('redacts a longer run after a seed label', () => {
  const thirteen = `${PHRASE_12} acid`;
  assert.ok(!redactSecrets(`seed: ${thirteen}`).includes('acid'));
  assert.ok(redactSecrets(`recovery phrase ${thirteen}`).startsWith('recovery'));
  assert.ok(!redactSecrets(`mnemonic=${thirteen}`).includes('abandon'));
  // Without a label, a 13-word run is redacted too.
  assert.equal(redactSecrets(thirteen), '[redacted]');
});

test('an extra bare word next to a phrase cannot let it through', () => {
  const out = redactSecrets(`wallet backup words ${PHRASE_12} done`);
  assert.ok(!out.includes('abandon') && !out.includes('accident'));
  assert.equal(out, 'wallet backup words [redacted] done');
});

const PROSE = [
  'Records survive compaction because attempts are rebuilt from the ledger after every session start, not from a summary of the conversation.',
  'The session start hook reads the validated ledger and prints stage, handoff, a few traps and the newest decisions within a fixed character budget.',
  'Memory starts itself in any git project the first time a stage or handoff is written, so there is nothing to set up by hand.',
  'Each projection file is generated from accepted current records only; candidates never appear and superseded facts move to the retired page.',
  'When a document changes after its verification stamp, the briefing marks that section stale and serves the change rows as current facts.',
  'Authorization is enforced at the server boundary; client side checks improve the experience but never replace the check on the server.',
  'Keep each function focused on one responsibility and split units that mix orchestration, transformation, input handling and policy decisions.',
  'priority fee tuning landed slower than baseline during busy periods; retry logic and jitter made no measurable difference over several runs',
  'jupiter route quoting returned stale prices twice during volatile minutes, so quote refresh now happens before every swap submission attempt',
  'copy trading latency measured about eleven hundred milliseconds from leader fill to follower order, mostly network and confirmation delay',
  'sandbox runs with paper balances showed identical fills across three strategies, which suggests slippage modelling needs another look soon',
  'the rollout plan stays small: one wallet, one market, tight size limits, daily review of every fill and a kill switch always armed',
  'Review each draft, copy it to its entry path under .mnema-registry/, add its entry from registry-entries.json to registry.json, and run node scripts/sync-skills.mjs. Nothing in .mnema-registry/ was changed.',
  'In a project with Mnema project memory, agents take project context from memory only. The docs stay, kept clear and current for the people who read them.',
  'When an agent changes behaviour, it updates the related docs concisely and captures what it learned in memory. It does both, not one instead of the other.',
  'That is the honest answer, and it is better than the nearest older record: say memory has nothing, and ask whether to read the document.',
  'To try it on a project, follow the [Quickstart](./quickstart.mdx). It is one scaffold command plus a short review.',
  'Solana addresses 7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU and 9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM traded 4 times today',
  'tx 5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW confirmed in slot 281000000',
];

test('does not redact ordinary prose, wallet lists or transaction ids', () => {
  assert.ok(PROSE.length >= 15);
  for (const line of PROSE.slice(0, -2)) assert.equal(redactSecrets(line), line);
  // Addresses and signatures are long opaque tokens and were redacted before this change.
  assert.ok(redactSecrets(PROSE[PROSE.length - 2]).includes('traded 4 times today'));
  assert.ok(redactSecrets(PROSE[PROSE.length - 1]).includes('confirmed in slot'));
  for (const line of PROSE.slice(0, -2)) assert.deepEqual(findRedactionIssues({ line }), []);
});

test('does not redact repo documentation lines', async () => {
  const text = await readFile(fromRepoRoot('website', 'docs', 'project-memory', 'project-memory-maintenance.md'), 'utf8').catch(() => '');
  const lines = text.split('\n').filter((line) => /^[A-Za-z]/.test(line) && !/[A-Za-z0-9_-]{24,}/.test(line));
  for (const line of lines) {
    assert.equal(redactSecrets(line), line, `prose line was redacted: ${line}`);
  }
});

test('the vendored BIP39 wordlist is the official one', () => {
  assert.equal(BIP39_ENGLISH.size, 2048);
  assert.equal(Object.isFrozen(BIP39_ENGLISH), true);
  const hash = createHash('sha256').update(`${[...BIP39_ENGLISH].join('\n')}\n`).digest('hex');
  assert.equal(hash, '2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda');
});

const TERSE = [
  'Unreturned rent equals tool net minus ledger balance plus funding minus pending refunds times average refund.',
  'every wallet gets small size first then grows slowly once fills match paper results across many market hours without drift',
  'fee tuning gave nothing while retry jitter mostly hurt landing rate across many busy hours so keep baseline settings fixed',
];

test('terse lowercase statements are not seed phrases', () => {
  for (const line of TERSE) {
    assert.equal(redactSecrets(line), line);
    assert.deepEqual(findRedactionIssues({ line }), []);
  }
});

test('a stored record never becomes invalid because of the heuristic patterns', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-heuristic-'));
  assert.equal((await run(['init', '--root', root])).code, 0);
  assert.equal((await run(['stage', 'Stage: paper trading', '--root', root])).code, 0);
  const path = join(root, '.mnema', 'events.jsonl');
  const events = (await readFile(path, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const bytes = Array.from({ length: 64 }, (_, i) => (i * 37) % 256).join(',');
  for (const statement of [TERSE[0], TERSE[1], `planted ${PHRASE_12}`, `key [${bytes}]`]) {
    const copy = events.map((event, i) => (i === events.length - 1 ? { ...event, statement } : event));
    assert.deepEqual(validateMemoryRecords(copy), [], statement.slice(0, 30));
  }
  assert.ok(!redactSecrets(`planted ${PHRASE_12}`).includes('abandon'));
});

const WORDS12 = PHRASE_12.split(' ');
const cap = (word) => word[0].toUpperCase() + word.slice(1);

test('redacts a seed phrase in the forms wallets display it', () => {
  const forms = {
    numbered: WORDS12.map((w, i) => `${i + 1}. ${w}`).join(' '),
    paren: WORDS12.map((w, i) => `${i + 1}) ${w}`).join('\n'),
    comma: WORDS12.join(', '),
    newline: WORDS12.join('\n'),
    tab: WORDS12.join('\t'),
    spaces: WORDS12.join('   '),
    hyphen: WORDS12.join('-'),
    capitalised: WORDS12.map(cap).join(' '),
    upper: WORDS12.join(' ').toUpperCase(),
  };
  for (const [name, text] of Object.entries(forms)) {
    const out = redactSecrets(`backup ${text} done`);
    assert.ok(!/abandon/i.test(out) && !/accident/i.test(out), `${name} leaked: ${out}`);
    assert.ok(findRedactionIssues({ text }).length > 0, `${name} not reported`);
  }
});

test('redacts a bare comma-separated byte list', () => {
  const bytes = Array.from({ length: 64 }, (_, i) => (i * 37) % 256).join(',');
  assert.equal(redactSecrets(`secretKey: ${bytes} done`), 'secretKey: [redacted] done');
  const few = Array.from({ length: 20 }, (_, i) => i).join(',');
  assert.equal(redactSecrets(`ids ${few}`), `ids ${few}`);
});

test('heuristics are on for masking gates and off when validating a stored ledger', async () => {
  assert.equal(redactLines(PHRASE_12), '[withheld: possible secret]');
  assert.ok(findRedactionIssues({ text: PHRASE_12 }, '$', { heuristics: false }).length === 0);
  const root = await mkdtemp(join(tmpdir(), 'mnema-newrec-'));
  assert.equal((await run(['init', '--root', root])).code, 0);
  assert.equal((await run(['stage', 'Stage: paper trading', '--root', root])).code, 0);
  const events = (await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const stored = { ...events.at(-1), statement: `planted ${PHRASE_12}` };
  assert.deepEqual(validateMemoryRecords([...events.slice(0, -1), stored]), [], 'stored ledger stays valid');
  // New records are never rejected for a guess; they are redacted instead (see below).
  const fresh = { ...events.at(-1), id: 'mem_new_phrase_1', statement: `planted ${PHRASE_12}` };
  assert.ok(!validateAppendRecords(events, [fresh]).some((error) => error.code?.startsWith('redaction.')));
});

const NUMBERED = WORDS12.map((w, i) => `${i + 1}. ${w}`).join(' ');

async function readJsonl(path) {
  return (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function freshProject() {
  const root = await mkdtemp(join(tmpdir(), 'mnema-newtext-'));
  assert.equal((await run(['init', '--root', root])).code, 0);
  return { root, events: join(root, '.mnema', 'events.jsonl'), inbox: join(root, '.mnema', 'inbox.jsonl') };
}

const recordArgs = (statement, root, extra = []) => ['record', 'decision', '--subject', 'wallet note', '--statement', statement, '--evidence', 'conversation:test', '--root', root, ...extra];

test('record redacts a seed phrase before it reaches the inbox, and the write is not rejected', async () => {
  const { root, inbox, events } = await freshProject();
  const out = await run(recordArgs(`Hot wallet seed is ${NUMBERED}`, root, ['--candidate']));
  assert.equal(out.code, 0, out.stderr);
  assert.ok(!/abandon|accident/.test(out.stdout), 'stdout echoed the phrase');
  const [candidate] = await readJsonl(inbox);
  assert.ok(!/abandon|accident/.test(JSON.stringify(candidate)));
  const accept = await run(['review', 'accept', candidate.id, '--reviewer', 'human', '--root', root]);
  assert.equal(accept.code, 0, accept.stderr);
  assert.ok(!/abandon|accident/.test(await readFile(events, 'utf8')));
});

test('append, append --candidate, amend and review edit redact new text', async () => {
  const { root, inbox, events } = await freshProject();
  assert.equal((await run(['stage', 'Stage: paper trading', '--root', root])).code, 0);
  const base = (await readJsonl(events)).at(-1);
  const file = join(root, 'new.json');
  const { writeFile } = await import('node:fs/promises');
  const make = (id, statement) => ({ ...base, id, subject: `s ${id}`, statement, supersedes: [], superseded_by: [], status: 'accepted' });
  await writeFile(file, JSON.stringify([make('mem_phrase_append_01', `xyz: ${NUMBERED}`)]));
  const appended = await run(['append', '--file', file, '--root', root]);
  assert.equal(appended.code, 0, appended.stderr);
  assert.ok(!/abandon|accident/.test(await readFile(events, 'utf8')), 'append leaked');

  await writeFile(file, JSON.stringify([make('mem_phrase_append_02', `xyz: ${WORDS12.join(', ')}`)]));
  assert.equal((await run(['append', '--candidate', '--file', file, '--root', root])).code, 0);
  assert.ok(!/abandon|accident/.test(await readFile(inbox, 'utf8')), 'append --candidate leaked');

  const current = (await readJsonl(events)).find((record) => record.id === 'mem_phrase_append_01');
  const amend = await run(['amend', current.id, '--statement', `xyz: ${WORDS12.join('-')}`, '--reviewer', 'human', '--root', root]);
  assert.equal(amend.code, 0, amend.stderr);
  assert.ok(!/abandon|accident/.test(await readFile(events, 'utf8')), 'amend leaked');

  const candidate = (await readJsonl(inbox)).at(-1);
  const edit = await run(['review', 'edit', candidate.id, '--statement', `xyz: ${WORDS12.join(' ')}`, '--reviewer', 'human', '--root', root]);
  assert.equal(edit.code, 0, edit.stderr);
  assert.ok(!/abandon|accident/.test(await readFile(inbox, 'utf8')), 'review edit leaked');
});

test('seed phrase forms: JSON array, dot, underscore, Title Case; exact lengths only for separated forms', () => {
  const quoted = JSON.stringify(WORDS12);
  for (const text of [quoted, WORDS12.join('.'), WORDS12.join('_'), WORDS12.map(cap).join(' '), WORDS12.map(cap).join(', ')]) {
    const out = redactSecrets(`x ${text} y`);
    assert.ok(!/abandon/i.test(out) && !/accident/i.test(out), `leaked: ${out}`);
  }
  // 13 or 11 separated words are not a phrase length.
  for (const n of [11, 13, 14]) {
    const list = Object.keys(Object.fromEntries([...BIP39_ENGLISH].slice(100, 100 + n).map((w) => [w, 1]))).join(', ');
    assert.equal(redactSecrets(list), list, `${n} comma words`);
  }
});

test('common trading words that are BIP39 words do not read as a phrase', () => {
  const words = 'time price amount side order fee size market trade cost limit total change level filter profit risk balance account action asset close open range return trend update volume'.split(' ');
  assert.ok(words.every((w) => BIP39_ENGLISH.has(w)));
  // 12, 15, 18, 21 and 24 words are real phrase lengths and cannot be told
  // apart from a phrase; every other length of a separated or Title Case list is left alone.
  for (const n of [13, 14, 16, 17, 19, 20, 25]) {
    const list = words.slice(0, n);
    for (const text of [list.join(', '), list.map(cap).join(', '), list.map(cap).join(' '), list.join('\n')]) {
      assert.equal(redactSecrets(text), text, `${n} words: ${text.slice(0, 40)}`);
    }
  }
});

test('latency samples, rgb-like and unlabelled integer lists are not key bytes', () => {
  for (const n of [32, 40, 48, 60]) {
    const text = Array.from({ length: n }, (_, i) => 20 + ((i * 7) % 90)).join(', ');
    assert.equal(redactSecrets(`latency ms ${text}`), `latency ms ${text}`, `${n} unlabelled values`);
  }
  assert.equal(redactSecrets('rgb 255, 128, 0, 12, 14, 200'), 'rgb 255, 128, 0, 12, 14, 200');
});

test('key bytes: exactly 32 or 64 values, space-separated too, with brackets or a key label', () => {
  const v = (n) => Array.from({ length: n }, (_, i) => (i * 37) % 256);
  assert.ok(!redactSecrets(`[${v(64).join(' ')}]`).includes('37'));
  assert.equal(redactSecrets(`sk: ${v(32).join(',')}`), 'sk: [redacted]');
  assert.equal(redactSecrets(`privateKey = ${v(64).join(', ')}`), 'privateKey = [redacted]');
  assert.equal(redactSecrets(`[${v(32).join(',')}]`), '[redacted]');
  const odd = `secretKey: ${v(40).join(',')}`;
  assert.equal(redactSecrets(odd), odd);
});

test('close-session redacts a seed phrase before cutting subject and quote from it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-close-seed-'));
  assert.equal((await run(['init', '--root', root])).code, 0);
  const words = 'abandon ability able about above absent absorb abstract absurd abuse access accident';
  const closed = await run(['close-session', '--learned', `The hot wallet backup is ${words} and must never be logged`, '--root', root]);
  assert.equal(closed.code, 0, closed.stderr);
  const events = await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8');
  // Not one seed word may survive in the subject, statement or evidence quote.
  for (const word of words.split(' ')) assert.ok(!new RegExp(`\\b${word}\\b`).test(events), `seed word ${word} leaked`);
  assert.match(events, /\[redacted\]/);
});
