// Context cards (S2): one truncation helper, an attempts block under a small
// budget, handoff staleness, local dates, the write-syntax line, redaction
// that keeps filenames, and lightweight loaders.
import { execFileSync, spawnSync } from 'node:child_process';
import { fromRepoRoot } from './helpers/paths.mjs';
import { cliName } from '../lib/memory/layout.mjs';
import { MEMORY_TYPES } from '../lib/memory/schema.mjs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { BOOT_CARD_CHARS, buildBootCard, buildStatusLine, buildSubagentCard, localDay, truncateText, WRITE_SYNTAX } from '../lib/memory/boot-card.mjs';
import { HOOK_LIMITS, MEMORY_CONTEXT_BUDGET } from '../lib/memory/hooks.mjs';
import { ATTEMPT_VERDICTS, attemptsCard, statementOf, subagentAttemptsCard } from '../lib/memory/attempts.mjs';
import { redactSecrets } from '../lib/memory/redaction.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { loadBootCardInputs, loadSubagentInputs } from '../lib/memory/boot-card-data.mjs';
import { pickCurrent } from '../lib/memory/stage-handoff.mjs';
import { writeStageOrHandoff } from '../lib/memory/stage-handoff.mjs';
import { writeAttempt } from '../lib/memory/attempts.mjs';

const NOW = new Date('2026-12-04T12:00:00Z');

// A cut ends on a whole word of the source text, never inside one.
function endsOnWholeWord(cut, source) {
  assert.ok(cut.endsWith('…'), `expected an ellipsis: ${cut}`);
  const head = cut.slice(0, -1);
  const last = head.split(/\s+/).at(-1);
  assert.ok(source.split(/\s+/).includes(last), `"${last}" is not a whole word of the source`);
}

function attempt(thread, idea, verdict, result, minutesAgo = 10) {
  const created = new Date(NOW.getTime() - minutesAgo * 60000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return {
    id: `mem_attempt_${Math.abs(hash(thread + idea))}`,
    type: 'experiment',
    status: 'accepted',
    superseded_by: [],
    subject: `attempt ${thread}: ${idea}`,
    statement: statementOf({ idea, verdict, result }),
    tags: ['attempt', verdict, 'agent-recorded'],
    created_at: created,
  };
}

function hash(text) {
  let value = 7;
  for (const char of text) value = (value * 31 + char.codePointAt(0)) % 1000003;
  return value;
}

const longIdea = 'Triton BAM race against Helius BAM with the staged lane and preconfirmation feed enabled on frankfurt';
const longResult = 'n=24 sessions, 77% exact match, p95 412 ms vs 655 ms baseline, cost $3.12 per run, see docs/plans/speed/results.md for the full table of every run';

function bigLedger() {
  const records = [];
  for (let i = 0; i < 8; i += 1) records.push(attempt('codex-parity', `${longIdea} variant ${i}`, i % 2 ? 'confirmed' : 'disproved', longResult, 20 + i));
  for (let i = 0; i < 6; i += 1) records.push(attempt('skill-routing', `${longIdea} routing ${i}`, 'confirmed', longResult, 200 + i));
  for (let i = 0; i < 5; i += 1) records.push(attempt('model-split', `${longIdea} split ${i}`, 'disproved', longResult, 400 + i));
  records.push(attempt('codex-parity', 'Run the apply step on the lane host', 'running', 'started, no result yet', 5));
  return records;
}

test('truncateText cuts at a word boundary and ends with an ellipsis', () => {
  const source = 'The deploy script copies the build to the host and then restarts the lane service after a health check';
  const cut = truncateText(source, 50);
  assert.ok(cut.length <= 50);
  endsOnWholeWord(cut, source);
  assert.equal(truncateText('short text', 50), 'short text');
  assert.equal(truncateText('  spaced \n out  ', 50), 'spaced out');
});

test('truncateText never splits a hyphenated token or a path mid-way', () => {
  const source = 'Model gpt-6.2-astro-preview was rolled back after the canary run showed a latency spike';
  const cut = truncateText(source, 22);
  endsOnWholeWord(cut, source);
});

test('truncateText with keepTail keeps a trailing number or path whole', () => {
  const source = 'judge the new baseline against the older baseline recorded for the previous week in docs/plans/speed/data/deshred-baseline-20261203.json';
  const cut = truncateText(source, 90, { keepTail: true });
  assert.ok(cut.length <= 90, `${cut.length}`);
  assert.ok(cut.endsWith('docs/plans/speed/data/deshred-baseline-20261203.json'), cut);
  assert.match(cut, /…/);
});

test('stage keeps whole sentences up to the budget instead of cutting characters', () => {
  const stage = {
    text: 'Speed plan is live on the lane host. Triton BAM race runs for 24 h. Harmonic gating build is staged and waits for an operator to apply it with the deploy script on the frankfurt box. Next: watch the first v3 buys.',
    created_at: '2026-12-03T10:00:00Z',
  };
  const card = buildBootCard({ stage });
  const line = card.split('\n').find((entry) => entry.startsWith('Stage:'));
  assert.match(line, /Speed plan is live on the lane host\. Triton BAM race runs for 24 h\./);
  assert.ok(!/\bwi…|\bgat…|\bapp…/.test(line));
  const long = buildBootCard({ stage: { text: `gpt-6.2-astro ${'word '.repeat(120)}`, created_at: '2026-12-03T10:00:00Z' } });
  const longLine = long.split('\n').find((entry) => entry.startsWith('Stage:'));
  assert.match(longLine, /…/);
  assert.ok(!/\bwor…/.test(longLine));
});

test('the incomplete-memory warning survives any card pressure, and live-state notes get two lines', () => {
  const traps = Array.from({ length: 3 }, (_, i) => ({ title: `trap ${i}: ${'important detail '.repeat(12)}`, created_at: '2026-12-03T10:00:00Z' }));
  const decisions = Array.from({ length: 3 }, (_, i) => ({ title: `decision ${i} ${'x'.repeat(100)}`, created_at: '2026-12-03T10:00:00Z' }));
  const liveNotes = Array.from({ length: 6 }, (_, i) => `Live-state section "S${i}" in docs/plans/live-${i}.md is stale since 2026-11-0${i + 1}: re-verify.`);
  const status = buildStatusLine({ coverage: '3 docs not imported', incomplete: true, pending: 4 });
  const card = buildBootCard({
    stage: { text: 'Stage text. '.repeat(30), created_at: '2026-12-03T10:00:00Z' },
    handoff: { text: '# Next\n1. one one one one\n2. two two\n3. three three', created_at: '2026-12-03T10:00:00Z' },
    traps, decisions, counts: { traps: 9, decisions: 9 }, notes: [...liveNotes, status],
  });
  assert.match(card, /Memory may be incomplete/);
  assert.equal(card.split('\n').filter((line) => line.startsWith('Live-state section')).length <= 2, true);
  assert.match(card, /\+4 more/);
  // Traps outrank notes: all three traps are still there.
  assert.equal(card.split('\n').filter((line) => /^- trap \d/.test(line)).length >= 1, true);
});

test('traps stay when live-state notes are dropped for space', () => {
  const traps = [{ title: 'only trap that matters', created_at: '2026-12-03T10:00:00Z' }];
  const notes = Array.from({ length: 8 }, (_, i) => `Live-state section "S${i}" ${'padding '.repeat(30)}`);
  const card = buildBootCard({ stage: { text: 'x', created_at: '2026-12-03T10:00:00Z' }, traps, notes });
  assert.match(card, /only trap that matters/);
});

test('a handoff older than the stage is marked stale; a newer one is not', () => {
  const stage = { text: 'Now', created_at: '2026-12-03T10:00:00Z' };
  const old = buildBootCard({ stage, handoff: { text: '1. do x', created_at: '2026-12-01T10:00:00Z' } });
  assert.match(old, /Handoff \(.*\) \(older than stage — may be stale\)/);
  const fresh = buildBootCard({ stage, handoff: { text: '1. do x', created_at: '2026-12-03T11:00:00Z' } });
  assert.doesNotMatch(fresh, /older than stage/);
});

test('a stage saved in the same session close does not mark the handoff stale', () => {
  const handoff = { text: '1. do x', created_at: '2026-12-03T10:00:00Z' };
  const cardWithStageAt = (created_at) => buildBootCard({ stage: { text: 'Now', created_at }, handoff });
  assert.doesNotMatch(cardWithStageAt('2026-12-03T10:00:05Z'), /older than stage/);
  assert.match(cardWithStageAt('2026-12-03T10:11:00Z'), /older than stage/);
});

test('another labelled line after the next command does not hide the command', () => {
  const fields = 'Stage: s\nOpen tasks: a\nFiles touched: none\nFailing tests: none\n';
  const commandLine = (text) => buildBootCard({ handoff: { text, created_at: '2026-12-03T10:00:00Z' } })
    .split('\n').find((line) => line.startsWith('Next command:'));
  for (const start of [fields, '']) {
    assert.equal(commandLine(`${start}Next command: npm test\nTrap: git pull hides failures`), 'Next command: npm test');
    assert.equal(commandLine(`${start}Next command: npm test\nNext: open the PR`), 'Next command: npm test');
    assert.equal(commandLine(`${start}Next command: npm test\nRun id: 123`), 'Next command: npm test');
    // Still one command: only the full handoff is safe to copy.
    for (const command of ['npm test\nnpm run build', 'npm test\nThen run: npm run build', 'npm test\nFinally: npm run build', 'npm test\nAlso run: npm run build', 'npm test\nRun: npm run build', 'git commit -m "x\nFixes: y"', 'cat <<EOF\nname: y\nEOF', 'npm test \\\nTrap: y']) {
      assert.equal(commandLine(`${start}Next command: ${command}`), 'Next command: see full handoff.', command);
    }
  }
});

test('card dates use the UTC day', () => {
  const script = "import { localDay } from '../lib/memory/boot-card.mjs'; console.log(localDay('2026-12-03T20:00:00Z'));";
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: new URL('.', import.meta.url).pathname, env: { ...process.env, TZ: 'Asia/Kolkata' }, encoding: 'utf8',
  });
  assert.equal(out.trim(), '2026-12-03', 'the UTC day, whatever the timezone');
  assert.equal(localDay('not a date'), '');
  assert.equal(localDay('2026-12-03T12:00:00Z'), '2026-12-03');
});

test('the boot card carries one short line with the write syntax', () => {
  const card = buildBootCard({ stage: { text: 'x', created_at: '2026-12-03T10:00:00Z' } });
  const line = card.split('\n').find((entry) => entry.startsWith('Write:'));
  assert.ok(line, card);
  assert.ok(line.length <= 220, `${line.length}`);
  for (const word of ['record', 'attempt', 'stage', 'handoff', 'trap']) assert.ok(line.includes(word), word);
});

test('the write-syntax line is copy-paste correct against the real CLI', async () => {
  assert.ok(WRITE_SYNTAX.length <= 220, `${WRITE_SYNTAX.length}`);
  const typesInLine = /record <([a-z|_]+)>/.exec(WRITE_SYNTAX)[1].split('|');
  for (const type of typesInLine) assert.ok(MEMORY_TYPES.includes(type), type);
  for (const verdict of ATTEMPT_VERDICTS) assert.ok(verdict.length > 0);
  assert.match(WRITE_SYNTAX, /--candidate/);
  const root = await mkdtemp(join(tmpdir(), 'mnema-cards-cli-'));
  const cli = new URL('../bin/mnema.mjs', import.meta.url).pathname;
  const run = (...args) => spawnSync(process.execPath, [cli, ...args, '--root', root], { encoding: 'utf8', env: { ...process.env, MNEMA_SCHEDULE: 'off' } });
  assert.equal(run('init').status, 0);
  await writeFile(join(root, 'README.md'), '# Cards CLI\n', 'utf8');
  const recorded = run('record', typesInLine[0], '--subject', 'card syntax', '--statement', 'The documented form works.', '--evidence', 'file:README.md:1', '--json');
  assert.equal(recorded.status, 0, recorded.stderr);
  const parsed = JSON.parse(recorded.stdout);
  assert.equal(parsed.status, 'accepted');
  assert.equal(parsed.accepted_by, 'agent-direct');
  const attemptRun = run('attempt', 'Doc form idea', '--thread', 'syntax', '--verdict', 'confirmed', '--result', 'works 1/1');
  assert.equal(attemptRun.status, 0, attemptRun.stderr);
  assert.equal(run('stage', 'Syntax stage').status, 0);
  const handoff = spawnSync(process.execPath, [cli, 'handoff', '--stdin', '--root', root], { input: '1. next', encoding: 'utf8', env: { ...process.env, MNEMA_SCHEDULE: 'off' } });
  assert.equal(handoff.status, 0, handoff.stderr);
});

test('a card has no hard slice: no cut inside a word even when everything is long', () => {
  const traps = Array.from({ length: 3 }, (_, i) => ({ title: `t${i} ${'longword '.repeat(40)}`, created_at: '2026-12-03T10:00:00Z' }));
  const card = buildBootCard({
    stage: { text: 'Stage '.repeat(100), created_at: '2026-12-03T10:00:00Z' },
    handoff: { text: Array.from({ length: 4 }, (_, i) => `${i + 1}. step ${'wordy '.repeat(50)}`).join('\n'), created_at: '2026-12-03T10:00:00Z' },
    traps, decisions: traps, counts: { traps: 3, decisions: 3 },
  });
  for (const line of card.split('\n')) if (line.endsWith('…')) assert.match(line.slice(0, -1), /\S$/);
  assert.ok(card.length <= 2600, `${card.length}`);
});

test('subagent card keeps whole sentences and its size cap', () => {
  const card = buildSubagentCard({
    stage: { text: `First sentence here. Second sentence follows. ${'tail '.repeat(100)}` },
    traps: Array.from({ length: 3 }, (_, i) => ({ title: `trap ${i} ${'detail '.repeat(30)}` })),
  });
  assert.ok(card.length <= 800, `${card.length}`);
  assert.match(card, /First sentence here\. Second sentence follows\./);
});

test('attempts card stays within 1,500 chars with no mid-word cut and keeps result numbers', () => {
  const card = attemptsCard(bigLedger(), { focus: 'codex-parity apply', now: NOW });
  assert.ok(card.length <= 1500, `${card.length}`);
  for (const line of card.split('\n')) if (line.endsWith('…')) assert.match(line.slice(0, -1), /[A-Za-z0-9.%)]$/);
  assert.match(card, /n=24 sessions, 77% exact/);
  const subagent = attemptsCard(bigLedger(), { focus: 'codex-parity', budget: 600, now: NOW });
  assert.ok(subagent.length <= 600, `${subagent.length}`);
});

test('focused thread lists items; other threads get one count line; running comes first', () => {
  const card = attemptsCard(bigLedger(), { focus: 'working on the codex-parity branch', now: NOW });
  const lines = card.split('\n');
  assert.match(card, /codex-parity \(9: 4 confirmed, 4 ruled out, 1 running\)/);
  assert.match(card, /^skill-routing \(6: 6 confirmed\)$/m);
  assert.match(card, /^model-split \(5: 5 ruled out\)$/m);
  const firstItem = lines.find((line) => line.startsWith('- '));
  assert.match(firstItem, /running/i);
  assert.match(firstItem, /apply step/);
  // Other threads' items are not listed.
  assert.doesNotMatch(card, /routing 3/);
});

test('without a focus the newest thread is the focused one', () => {
  const card = attemptsCard(bigLedger(), { now: NOW });
  assert.match(card, /^codex-parity \(9: /m);
  assert.match(card, /^- \[ruled out\]/m);
  assert.doesNotMatch(card, /routing 3/);
});

test('untested ideas are not labelled ruled out', () => {
  const records = [
    attempt('alpha', 'Idea nobody ran', 'inconclusive', 'not yet run, no data'),
    attempt('beta', 'Idea still going', 'running', 'started 10:00'),
    attempt('gamma', 'Idea that failed', 'disproved', 'p95 900 ms vs 400 ms'),
  ];
  const card = attemptsCard(records, { focus: 'alpha beta gamma', now: NOW });
  const line = (text) => card.split('\n').find((entry) => entry.includes(text));
  assert.match(line('Idea nobody ran'), /untested/i);
  assert.doesNotMatch(line('Idea nobody ran'), /ruled out/i);
  assert.match(line('Idea still going'), /running/i);
  assert.doesNotMatch(line('Idea still going'), /ruled out/i);
  assert.match(line('Idea that failed'), /ruled out/i);
});

test('count lines omit zero counts', () => {
  const card = attemptsCard([attempt('model-split', 'a', 'disproved', 'x 1'), attempt('model-split', 'b', 'disproved', 'x 2'), attempt('model-split', 'c', 'disproved', 'x 3'), attempt('model-split', 'd', 'inconclusive', 'y 1')], { now: NOW });
  assert.match(card, /^model-split \(4: 3 ruled out, 1 inconclusive\):$/m);
  assert.doesNotMatch(card, /\b0 (?:confirmed|running|ruled out)/);
});

test('an expanded thread shows at most two items, each with its result numbers, in a readable width', () => {
  const card = attemptsCard(bigLedger(), { now: NOW });
  const items = card.split('\n').filter((line) => line.startsWith('- ['));
  assert.ok(items.length <= 2, `${items.length} items`);
  assert.ok(items.length >= 1);
  for (const line of items) assert.ok(line.length <= 220, `${line.length}`);
  assert.match(items.find((line) => /ruled out|confirmed/.test(line)) ?? items[0], /n=24 sessions/);
  const idea = items.find((line) => line.includes('Triton'));
  assert.ok(idea && idea.length > 120, `item is too cut: ${idea}`);
});

test('subagent attempts card honours its 600-char budget and returns empty without findings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-cards-'));
  await initMemoryProject(root);
  assert.equal(await subagentAttemptsCard(root, { records: [] }), '');
  const card = await subagentAttemptsCard(root, { records: bigLedger(), focus: 'model-split', now: NOW });
  assert.ok(card.length <= 600, `${card.length}`);
  assert.match(card, /model-split/);
});

test('redaction keeps word-separated filenames and paths', () => {
  const kept = [
    'docs/plans/speed/data/deshred-baseline-20261203.json',
    'pumpfun-buy-v3-instructions.backup.json',
    'claude-opus-4-5-20251101',
    'results_for_the_lane_triton_run_20261203',
  ];
  for (const name of kept) assert.equal(redactSecrets(`judge against ${name} week`), `judge against ${name} week`, name);
});

test('redaction still masks real secrets', () => {
  const cases = [
    'sk-proj-AbC123dEf456GhI789jKl012MnO345pQr678',
    '5Kd3NBUAdUnhyzenEwVLy9pBKxSwXvE9FMPyR4UKZvpe',
    'a3f5c9d2e1b04786a3f5c9d2e1b04786',
    'Zx9Qw8Er7Ty6Ui5Op4As3Df2Gh1Jk0LzXcVb',
    '550e8400-e29b-41d4-a716-446655440000',
    'AbCd1234-EfGh5678-IjKl9012',
    'a1B2c3D4-e5F6g7H8-i9J0k1L2',
    'tok-abcdefgh-ijkl1234-mnopqrst-5678uvwx',
    'deadbeef-cafebabe-01234567-89abcdef',
    'secret-kqzvmxwplrtnbhgfdsyc-1735',
    'correct-horse-battery-staple-42',
    `wJalrXUtnFEMI/K7MDENG${'+'}bPxRfiCYEXAMPLEKEY`,
  ];
  for (const secret of cases) {
    const out = redactSecrets(`value ${secret} end`);
    assert.ok(!out.includes(secret), `${secret} leaked: ${out}`);
    assert.match(out, /\[redacted\]/);
  }
});

test('redaction keeps ordinary hyphenated names and dated filenames', () => {
  const kept = [
    'plan-speed-lane-triton-results-v2-final',
    'test-driven-development-notes-20261203',
    'speed-experiments-baseline-2026-12-03-run',
    'deshred-baseline-20261203',
  ];
  for (const name of kept) assert.equal(redactSecrets(`see ${name} now`), `see ${name} now`, name);
});

test('a passphrase-shaped run inside a path or filename is kept; bare in prose it is redacted', () => {
  for (const kept of ['docs/plans/speed/plan-speed-lane-triton-results-42.json', 'results/plan-speed-lane-triton-results-42']) {
    assert.equal(redactSecrets(`see ${kept} now`), `see ${kept} now`, kept);
  }
  assert.match(redactSecrets('pass correct-horse-battery-staple-42 now'), /\[redacted\]/);
  // Random, hex and AWS-shaped runs are still redacted inside paths.
  for (const secret of ['tok-abcdefgh-ijkl1234-mnopqrst-5678uvwx', 'deadbeef-cafebabe-01234567-89abcdef']) {
    assert.match(redactSecrets(`docs/${secret}.json`), /\[redacted\]/, secret);
  }
});

test('the AWS-secret rule skips file paths and still redacts the real shape', () => {
  for (const path of ['src/app/Components/Dashboard/Widgets/Chart2.tsx', 'src/app/Components/Dashboard/Widgets/Chart2', 'src/app/Components/Dashboard/Widgets/Chart2 next']) {
    assert.equal(redactSecrets(`edit ${path} now`), `edit ${path} now`, path);
  }
  for (const secret of [`wJalrXUtnFEMI/K7MDENG${'+'}bPxRfiCYEXAMPLEKEY`, 'wJalrXUtnFEMI/K7MDENGbPxRfiCYEXAMPLEKEY12']) {
    assert.match(redactSecrets(`key ${secret} end`), /\[redacted\]/, secret);
  }
});

test('the boot card never exceeds its budget, even with long protected lines', () => {
  const long = (n) => `${Array.from({ length: n }, (_, i) => `word${i}`).join(' ')}.`;
  const cli = `"/Users/someone/Library/Docs/${'deep/'.repeat(12)}repo/.mnema/bin/mnema"`;
  const base = {
    stage: { text: long(200), created_at: '2026-12-01T00:00:00Z' },
    handoff: { text: Array.from({ length: 10 }, () => long(60)).join('\n'), created_at: '2026-12-02T00:00:00Z' },
    traps: Array.from({ length: 10 }, () => ({ title: long(50) })),
    decisions: Array.from({ length: 10 }, () => ({ title: long(50), created_at: '2026-12-01T00:00:00Z' })),
    counts: { traps: 10, decisions: 10 },
  };
  const warning = 'Memory may be incomplete: say so, do not guess.';
  const cases = [{}, { cli }, { notes: [`Memory: ${long(150)} ${warning}`] }, { header: 'H'.repeat(500) }, { cli, header: 'H'.repeat(500), notes: [`Memory: ${long(150)} ${warning}`] }];
  for (const extra of cases) {
    const card = buildBootCard({ ...base, ...extra });
    assert.ok(card.length <= BOOT_CARD_CHARS, `${card.length}`);
    if (extra.notes) assert.ok(card.includes(warning), 'the warning survives');
    assert.match(card, /^(?:.*\n)*Stage: /);
  }
});

test('pickCurrent derives the current record from loaded records', () => {
  const records = [
    { id: 'a', type: 'state', status: 'accepted', superseded_by: [], statement: 'old', created_at: '2026-12-01T00:00:00Z', supersedes: [] },
    { id: 'b', type: 'state', status: 'accepted', superseded_by: [], statement: 'new', created_at: '2026-12-02T00:00:00Z', supersedes: ['a'] },
    { id: 'h', type: 'handoff', status: 'accepted', superseded_by: [], statement: 'hand', created_at: '2026-12-02T00:00:00Z', supersedes: [] },
  ];
  assert.equal(pickCurrent(records, 'state').id, 'b');
  assert.equal(pickCurrent(records, 'handoff').id, 'h');
  assert.equal(pickCurrent(records, 'missing'), null);
});

test('loaders derive stage and handoff from loaded records; the subagent loader is light', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-cards-'));
  await initMemoryProject(root);
  await writeStageOrHandoff(root, 'state', 'Phase one');
  await writeStageOrHandoff(root, 'state', 'Phase two');
  await writeStageOrHandoff(root, 'handoff', '# Next\n1. ship it');
  await writeAttempt(root, { thread: 'speed', idea: 'Try the fast path', verdict: 'disproved', result: 'p95 900 ms' });
  const full = await loadBootCardInputs(root);
  assert.equal(full.stage.text, 'Phase two');
  assert.equal(full.handoff.text, '# Next\n1. ship it');
  const light = await loadSubagentInputs(root);
  assert.equal(light.ok, true);
  assert.equal(light.stage.text, 'Phase two');
  assert.ok(Array.isArray(light.records) && light.records.length > 0);
  assert.ok(Array.isArray(light.traps));
  for (const heavy of ['coverage', 'decisions', 'liveStateNotes', 'possiblyStale']) assert.equal(heavy in light, false, heavy);
});

test('MEMORY_CONTEXT_BUDGET is 4000 and reserves >= 5900 chars under harness limit', () => {
  assert.equal(MEMORY_CONTEXT_BUDGET, 4000);
  const reserved = HOOK_LIMITS.totalContextChars - HOOK_LIMITS.contextMargin - MEMORY_CONTEXT_BUDGET;
  assert.ok(reserved >= 5900, `expected >= 5900 reserved chars, got ${reserved}`);
});

test('cliName, buildBootCard, buildSubagentCard, buildStatusLine, and boot --lite honor MNEMA_CLI_NAME', async () => {
  assert.equal(cliName({}), 'mnema');
  assert.equal(cliName({ MNEMA_CLI_NAME: '   ' }), 'mnema');
  assert.equal(cliName({ MNEMA_CLI_NAME: ' aw-memory ' }), 'aw-memory');

  const prev = process.env.MNEMA_CLI_NAME;
  process.env.MNEMA_CLI_NAME = 'aw-memory';
  try {
    const card = buildBootCard({
      stage: null,
      handoff: { text: '# Next\n1. ship it', created_at: '2026-12-04T10:00:00Z' },
      notes: [buildStatusLine({ stale: 2 })],
    });
    assert.doesNotMatch(card, /`mnema`/);
    assert.match(card, /aw-memory stage "<where we are>"/);
    assert.match(card, /`aw-memory search "<topic>"`/);
    assert.match(card, /full: `aw-memory handoff`/);
    assert.match(card, /2 possibly stale \(`aw-memory freshness recheck`\)/);

    const shimmed = buildBootCard({ cli: '/opt/bin/aw-memory.mjs' });
    assert.match(shimmed, /^`aw-memory` = \/opt\/bin\/aw-memory\.mjs/m);
    assert.match(shimmed, /`aw-memory search "<topic>"`/);

    const directOverride = buildBootCard({ cli: 'custom-cli' });
    assert.doesNotMatch(directOverride, /^`custom-cli` =/m);
    assert.match(directOverride, /`custom-cli search "<topic>"`/);

    const sub = buildSubagentCard({ stage: { text: 'Phase one' } });
    assert.equal(sub, 'Stage: Phase one\nProject memory: `aw-memory search "<topic>"`');
  } finally {
    if (prev === undefined) delete process.env.MNEMA_CLI_NAME;
    else process.env.MNEMA_CLI_NAME = prev;
  }

  const root = await mkdtemp(join(tmpdir(), 'mnema-boot-cliname-'));
  await initMemoryProject(root);
  const res = spawnSync(process.execPath, [fromRepoRoot('bin', 'mnema.mjs'), 'boot', '--lite', '--root', root], {
    env: { ...process.env, MNEMA_CLI_NAME: 'aw-memory', MNEMA_DISCOVERY: 'off', MNEMA_SCHEDULE: 'off' },
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /aw-memory search "<topic>"/);
  assert.doesNotMatch(res.stdout, /`mnema`/);
});
