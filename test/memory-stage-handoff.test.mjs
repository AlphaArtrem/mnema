import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { foldSupersession } from '../lib/memory/latest-wins.mjs';
import { currentHandoff, currentHandoffStatus, currentStage, HANDOFF_REQUIRED_FIELDS, handoffCompleteness, handoffForCheckout, writeStageOrHandoff } from '../lib/memory/stage-handoff.mjs';

const cliPath = fromRepoRoot('bin', 'mnema.mjs');

function run(args, { input, cwd } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliPath, ...args], { cwd, env: { ...process.env, MNEMA_SCHEDULE: 'off' } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input ?? '');
  });
}

async function project() {
  const root = await mkdtemp(join(tmpdir(), 'mnema-stage-'));
  assert.equal((await run(['init', '--root', root])).code, 0);
  return root;
}

// The ledger as readers see it: re-records are append-only, so the
// supersession backlinks are folded in at read time.
async function ledger(root) {
  const text = await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8');
  return foldSupersession(text.split('\n').filter(Boolean).map((line) => JSON.parse(line)));
}

test('stage writes and reads back, with json shapes', async () => {
  const root = await project();
  assert.match((await run(['stage', '--root', root])).stdout, /No stage recorded\./);
  assert.deepEqual(JSON.parse((await run(['stage', '--root', root, '--json'])).stdout), { ok: true, stage: null });

  const written = JSON.parse((await run(['stage', 'Phase 2 of the rollout', '--root', root, '--json'])).stdout);
  assert.equal(written.ok, true);
  assert.equal(written.changed, true);
  assert.equal(written.stage.text, 'Phase 2 of the rollout');
  assert.match(written.stage.created_at, /^\d{4}-\d\d-\d\dT/);

  const shown = await run(['stage', '--root', root]);
  assert.match(shown.stdout, /Phase 2 of the rollout/);
  assert.match(shown.stdout, /\d{4}-\d\d-\d\dT/);
  assert.deepEqual(await currentStage(root), { id: written.stage.id, text: 'Phase 2 of the rollout', created_at: written.stage.created_at });

  const [record] = await ledger(root);
  assert.equal(record.type, 'state');
  assert.equal(record.status, 'accepted');
  assert.equal(record.review.state, 'reviewed');
  assert.equal(record.review.reviewed_by, 'auto');
  assert.equal((await run(['validate', '--root', root])).code, 0);
});

test('stage rejects empty and over-long text', async () => {
  const root = await project();
  assert.notEqual((await run(['stage', '   ', '--root', root])).code, 0);
  const tooLong = await run(['stage', 'x'.repeat(501), '--root', root]);
  assert.notEqual(tooLong.code, 0);
  assert.match(tooLong.stderr, /limit is 500/);
  assert.equal((await run(['stage', 'x'.repeat(500), '--root', root])).code, 0);
});

test('handoff accepts text, --file and --stdin and prints the latest', async () => {
  const root = await project();
  assert.match((await run(['handoff', '--root', root])).stdout, /No handoff recorded\./);
  assert.equal((await run(['handoff', 'From text', '--root', root])).code, 0);
  assert.match((await run(['handoff', '--root', root])).stdout, /From text/);

  const file = join(root, 'handoff.txt');
  await writeFile(file, 'From a file\nsecond line\n', 'utf8');
  assert.equal((await run(['handoff', '--file', file, '--root', root])).code, 0);
  assert.equal((await currentHandoff(root)).text, 'From a file\nsecond line');

  const piped = JSON.parse((await run(['handoff', '--stdin', '--root', root, '--json'], { input: 'From stdin\n' })).stdout);
  assert.equal(piped.handoff.text, 'From stdin');
  assert.deepEqual(JSON.parse((await run(['handoff', '--root', root, '--json'])).stdout).handoff, piped.handoff);
  assert.equal((await run(['validate', '--root', root])).code, 0);
});

test('handoff enforces the character and line limits', async () => {
  const root = await project();
  const chars = await run(['handoff', '--stdin', '--root', root], { input: 'y'.repeat(6001) });
  assert.notEqual(chars.code, 0);
  assert.match(chars.stderr, /limit is 6000/);
  const lines = await run(['handoff', '--stdin', '--root', root], { input: Array.from({ length: 81 }, (_, i) => `l${i}`).join('\n') });
  assert.notEqual(lines.code, 0);
  assert.match(lines.stderr, /limit is 80/);
  assert.equal((await run(['handoff', '--stdin', '--root', root], { input: Array.from({ length: 80 }, (_, i) => `l${i}`).join('\n') })).code, 0);
  assert.notEqual((await run(['handoff', '--stdin', '--root', root], { input: '  \n' })).code, 0);
});

test('a second write supersedes the first and the latest is current', async () => {
  const root = await project();
  await run(['stage', 'one', '--root', root]);
  await run(['stage', 'two', '--root', root]);
  await run(['handoff', 'h1', '--root', root]);
  const third = JSON.parse((await run(['stage', 'three', '--root', root, '--json'])).stdout);

  const records = (await ledger(root)).filter((record) => record.type === 'state');
  assert.deepEqual(records.map((record) => record.status), ['superseded', 'superseded', 'accepted']);
  assert.deepEqual(records[0].superseded_by, [records[1].id]);
  assert.deepEqual(records[1].superseded_by, [records[2].id]);
  assert.deepEqual(records[2].supersedes, [records[1].id]);
  assert.equal(third.superseded, records[1].id);
  assert.equal((await currentStage(root)).text, 'three');
  assert.equal((await currentHandoff(root)).text, 'h1');
  assert.equal((await run(['validate', '--root', root])).code, 0);
});

test('an identical re-write is a no-op', async () => {
  const root = await project();
  await run(['handoff', 'same', '--root', root]);
  const before = await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8');
  const again = JSON.parse((await run(['handoff', ' same ', '--root', root, '--json'])).stdout);
  assert.equal(again.changed, false);
  assert.equal(await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8'), before);
});

test('secrets are redacted before they are stored', async () => {
  const root = await project();
  const fake = `sk-${'a1'.repeat(15)}`;
  await run(['stage', `deploying with ${fake}`, '--root', root]);
  await run(['handoff', `key ${fake} is set`, '--root', root]);
  const text = await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8');
  assert.ok(!text.includes(fake));
  assert.match((await currentStage(root)).text, /\[redacted\]/);
  assert.equal((await run(['validate', '--root', root])).code, 0);
});

test('they never enter the inbox, and close-session does not propose them', async () => {
  const root = await project();
  await run(['stage', 'a stage', '--root', root]);
  await run(['handoff', 'a handoff', '--root', root]);
  const closed = await run(['close-session', '--decision', 'We chose option B for the cache layer.', '--candidate', '--root', root, '--json']);
  assert.equal(closed.code, 0);
  const inbox = (await readFile(join(root, '.mnema', 'inbox.jsonl'), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.ok(inbox.length > 0);
  assert.ok(inbox.every((record) => record.type !== 'state' && record.type !== 'handoff'));
  assert.ok(!closed.stdout.includes('a handoff') && !closed.stdout.includes('a stage'));
});

test('handoffCompleteness checks the 5 required fields across single-line, multi-line, and packet objects', () => {
  assert.deepEqual(HANDOFF_REQUIRED_FIELDS, [
    'stage',
    'open tasks',
    'files touched',
    'failing tests',
    'next command',
  ]);

  // Single-line Key: val
  const singleLine = [
    'Stage: P4 S6 watchdog',
    'Open tasks: wire hooks',
    'Files touched: lib/memory/hooks.mjs',
    'Failing tests: none',
    'Next command: node test/run-all.mjs',
  ].join('\n');
  assert.deepEqual(handoffCompleteness(singleLine), {
    complete: true,
    missing: [],
    present: [...HANDOFF_REQUIRED_FIELDS],
  });

  // Multi-line Key:\n- val
  const multiLine = [
    'Stage: P4 S6 watchdog',
    'Open tasks:',
    '- add context-usage.mjs',
    '- update hooks.mjs',
    'Files touched:',
    '- lib/memory/context-usage.mjs',
    'Failing tests:',
    '- none',
    'Next command:',
    '  node --test test/memory-watchdog.test.mjs',
  ].join('\n');
  assert.equal(handoffCompleteness(multiLine).complete, true);

  // Empty Key: counts as missing even when followed by another Key:
  const emptyKey = [
    'Stage: P4 S6',
    'Open tasks:',
    'Files touched: lib/memory/hooks.mjs',
    'Failing tests: ',
    'Next command: npm test',
  ].join('\n');
  assert.deepEqual(handoffCompleteness(emptyKey), {
    complete: false,
    missing: ['open tasks', 'failing tests'],
    present: ['stage', 'files touched', 'next command'],
  });

  // Unrecognized Key: or unrecognized ## Heading resets the active field
  assert.deepEqual(
    handoffCompleteness('Stage: P4\nOpen tasks:\nNotes: x\nFiles touched: a.mjs\nFailing tests: none\nNext command: npm test').missing,
    ['open tasks'],
  );
  assert.deepEqual(
    handoffCompleteness('Stage: P4\nOpen tasks:\n## Summary\nsome summary\nFiles touched: a.mjs\nFailing tests: none\nNext command: npm test').missing,
    ['open tasks'],
  );

  // Markdown headings without ':' and numbered list prefixes are recognized
  assert.deepEqual(
    handoffCompleteness('## Stage\nP4\nOpen tasks: finish\nFiles touched: a.mjs\nFailing tests: none\n1. Next command: npm test'),
    {
      complete: true,
      missing: [],
      present: [...HANDOFF_REQUIRED_FIELDS],
    },
  );

  // Packet objects (snake_case, space keys, arrays) and empty/null packets
  assert.equal(handoffCompleteness({
    stage: 'S6',
    open_tasks: ['one'],
    files_touched: ['a.mjs'],
    failing_tests: 'none',
    next_command: 'npm test',
  }).complete, true);

  assert.deepEqual(handoffCompleteness({ stage: 'S6', open_tasks: [], failing_tests: '' }).missing, [
    'open tasks',
    'files touched',
    'failing tests',
    'next command',
  ]);

  assert.deepEqual(handoffCompleteness(null).missing, [...HANDOFF_REQUIRED_FIELDS]);
});

test('mnema handoff --check [--json] verifies completeness without writing and exits 0 or 2', async () => {
  const root = await project();

  // Missing handoff -> exit 2, writes nothing
  const missingRes = await run(['handoff', '--check', '--root', root, '--json']);
  assert.equal(missingRes.code, 2);
  const missingBody = JSON.parse(missingRes.stdout);
  assert.equal(missingBody.complete, false);
  assert.deepEqual(missingBody.missing, [...HANDOFF_REQUIRED_FIELDS]);
  assert.equal(await currentHandoff(root), null);

  // Incomplete handoff -> exit 2, lists missing fields
  await run(['handoff', 'Stage: S6\nOpen tasks: finish tests', '--root', root]);
  const eventsBefore = await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8');
  const incText = await run(['handoff', '--check', '--root', root]);
  assert.equal(incText.code, 2);
  assert.match(incText.stdout, /files touched/);
  assert.match(incText.stdout, /failing tests/);
  assert.match(incText.stdout, /next command/);
  const incJson = await run(['handoff', '--check', '--root', root, '--json']);
  assert.equal(incJson.code, 2);
  assert.deepEqual(JSON.parse(incJson.stdout).missing, ['files touched', 'failing tests', 'next command']);
  assert.equal(await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8'), eventsBefore);

  // Complete handoff -> exit 0, writes nothing
  await run(['handoff', '--stdin', '--root', root], {
    input: 'Stage: S6\nOpen tasks:\n- verify\nFiles touched: hooks.mjs\nFailing tests: none\nNext command: node test/run-all.mjs\n',
  });
  const okRes = await run(['handoff', '--check', '--root', root, '--json']);
  assert.equal(okRes.code, 0);
  assert.equal(JSON.parse(okRes.stdout).complete, true);
  assert.deepEqual(JSON.parse(okRes.stdout).missing, []);

  // stage --check is rejected explicitly
  const stageCheck = await run(['stage', '--check', '--root', root]);
  assert.equal(stageCheck.code, 1);
  assert.match(stageCheck.stderr, /stage does not support --check/);
});

test('a handoff is complete with a Next line and a stage saved by its own command', async () => {
  const root = await project();
  const text = 'Next: ship it\nFiles touched: a.mjs\nFailing tests: none\nNext command: npm test';
  assert.deepEqual(handoffCompleteness(text).missing, ['stage']);
  assert.deepEqual(handoffCompleteness('Next command: npm test').present, ['next command']);

  const first = await run(['handoff', text, '--root', root]);
  assert.match(first.stdout, /Not in it yet: stage\./);
  await run(['stage', 'P4', '--root', root]);
  assert.equal((await run(['handoff', '--check', '--root', root])).code, 0);
  const second = await run(['handoff', `${text} --all`, '--root', root]);
  assert.doesNotMatch(second.stdout, /Not in it yet/);
  assert.deepEqual(JSON.parse((await run(['handoff', 'Next: x', '--root', root, '--json'])).stdout).missing, ['files touched', 'failing tests', 'next command']);
});

test('a stage saved long before or after the handoff does not count as its stage', async () => {
  const root = await project();
  await writeStageOrHandoff(root, 'state', 'P1', { now: new Date('2026-09-10T10:00:00Z') });
  await writeStageOrHandoff(root, 'handoff', 'Next: x', { now: new Date('2026-09-13T10:00:00Z') });
  assert.ok((await currentHandoffStatus(root)).status.missing.includes('stage'));
  await writeStageOrHandoff(root, 'state', 'P9', { now: new Date('2026-09-30T10:00:00Z') });
  assert.ok((await currentHandoffStatus(root)).status.missing.includes('stage'));
});

test('a short label inside another field\'s list is that field\'s text', () => {
  assert.deepEqual(handoffCompleteness('Failing tests:\n- todo: a.test.mjs times out').present, ['failing tests']);
  assert.deepEqual(handoffCompleteness('- Failing tests:\n  - todo: a.test.mjs times out').present, ['failing tests']);
  assert.deepEqual(handoffCompleteness('- Failing tests:\n  - none\n- Next: ship').present, ['open tasks', 'failing tests']);
  assert.deepEqual(handoffCompleteness('- Stage: P4\n- Next: ship').present, ['stage', 'open tasks']);
  assert.deepEqual(handoffCompleteness('Failing tests:\n- none\nNext: ship').present, ['open tasks', 'failing tests']);
});

test('a handoff from another unmerged branch does not hide this checkout\'s own', async () => {
  const root = await project();
  const git = (...args) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', ...args], { cwd: root, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'start');
  const worktree = join(await mkdtemp(join(tmpdir(), 'mnema-handoff-wt-')), 'side');
  git('worktree', 'add', '-q', '-b', 'side', worktree);
  await writeFile(join(worktree, 'side.txt'), 'side\n');
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', 'add', '-A'], { cwd: worktree });
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-qm', 'side'], { cwd: worktree });

  const write = async (text, cwd, at) => {
    const result = await writeStageOrHandoff(root, 'handoff', text, { evidenceDir: cwd, now: new Date(at) });
    assert.equal(result.ok, true);
    return result.record.id;
  };
  const own = await write('Next command: npm run main-work', root, '2026-09-01T10:00:00Z');
  const other = await write('Next command: npm run side-work', worktree, '2026-09-02T10:00:00Z');

  const bare = await run(['handoff'], { cwd: root });
  assert.match(bare.stdout, /main-work/);
  assert.match(bare.stdout, new RegExp(`Newer handoff from unmerged branch side \\(2026-09-02\\): .*show ${other}`));
  const checked = JSON.parse((await run(['handoff', '--check', '--json'], { cwd: root })).stdout);
  assert.equal(checked.handoff.id, own);
  assert.equal(checked.handoff.newer.id, other);
  const card = (await run(['boot', '--lite'], { cwd: root })).stdout;
  assert.match(card, /main-work/);
  assert.match(card, /Newer handoff from unmerged branch side/);
  assert.doesNotMatch(card, /side-work/);

  const side = (await run(['handoff'], { cwd: worktree })).stdout;
  assert.match(side, /side-work/);
  assert.doesNotMatch(side, /Newer handoff/);

  // Merged, the newer one is the project's again. The ledger never changed.
  git('merge', '-q', '--no-edit', 'side');
  assert.match((await run(['handoff'], { cwd: root })).stdout, /side-work/);
  assert.equal((await ledger(root)).filter((record) => record.type === 'handoff' && record.status === 'accepted').length, 1);
});

test('with only another branch\'s handoff, that one is shown', async () => {
  const records = [{ id: 'mem_a', type: 'handoff', status: 'accepted', statement: 'Side work.', created_at: '2026-09-01T10:00:00Z', origin_branch: 'side', superseded_by: [] }];
  const shown = await handoffForCheckout(records, async () => ({ branchOnly: true }));
  assert.equal(shown.id, 'mem_a');
  assert.equal(shown.branchOnly, true);
  assert.equal(shown.newer, undefined);
});
