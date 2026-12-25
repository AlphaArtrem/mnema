import { execFile as execFileCallback, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { ensureSsotMigration } from '../lib/memory/ssot-migration.mjs';
import { defaultPolicy } from '../lib/memory/policy.mjs';
import { recordMemoryCandidate } from '../lib/memory/operations.mjs';
import { buildBootCard, buildStatusLine, handoffSteps } from '../lib/memory/boot-card.mjs';
import { compactRecordLine, renderSearchMatchesCompact } from '../lib/memory/projections.mjs';

process.env.MNEMA_DISCOVERY = 'off';
process.env.MNEMA_USER_SETTINGS = '/nonexistent/mnema-user-settings.json';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const NOW = new Date('2026-09-01T10:00:00Z');

function cleanEnv() {
  const env = { ...process.env };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.MNEMA_BIN;
  return env;
}

async function cli(root, args, input) {
  if (input !== undefined) {
    const result = spawnSync(process.execPath, [cliPath, ...args, '--root', root], { input, encoding: 'utf8', env: cleanEnv() });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  const { stdout } = await execFile(process.execPath, [cliPath, ...args, '--root', root], { env: cleanEnv() });
  return stdout;
}

const REPORT = `# Benchmark Report

## Throughput by worker count

Measured on 2025-12-14. With four workers the queue reached 395 jobs per second, and with eight workers 410 jobs per second.
`;

async function project() {
  const root = await mkdtemp(join(tmpdir(), 'mnema-p43-compact-'));
  await initMemoryProject(root, { now: NOW });
  const policy = { ...defaultPolicy(), doc_import: { upkeep: true, classes: { archive: ['docs/reports/**'], transient: ['**/handoff*.md'] } },
    // The hook runs below must not start background upkeep: it races the status line.
    upkeep: { catch_up_hours: 0 } };
  // Upgraded first: the upgrade turns document upkeep off, and this project turned it on since.
  await ensureSsotMigration(root, { background: false, now: NOW });
  await writeFile(join(root, '.mnema', 'policy.yaml'), `${JSON.stringify(policy, null, 2)}\n`, 'utf8');
  const files = { 'docs/guide.md': '# Guide\n\nRun the build first.\n', 'docs/handoff-next.md': '# Handoff\n\nTransient notes.\n' };
  for (let index = 0; index < 4; index += 1) files[`docs/reports/2025-12-0${index + 1}-report.md`] = REPORT;
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text, 'utf8');
  }
  return root;
}

const HANDOFF = `# Handoff — demo project, 2026-09-01 (S0 done)

## Next steps, in order

1. Operator: start the weekly run ${'and keep checking the dashboard '.repeat(8)}
2. Rotate the staging credentials.
3. Review the open pull request.
4. Fourth step must not appear.
5. Fifth step must not appear.

## State

Everything else is described here and must not be copied into the card.
`;

test('the session card is compact: one shim mention, 3 steps, one status line, no archive docs as gaps', async () => {
  const root = await project();
  await cli(root, ['stage', `Phase 43 compact output ${'with a very long stage description '.repeat(12)}`]);
  await cli(root, ['handoff', '--stdin'], HANDOFF);
  for (let index = 0; index < 3; index += 1) {
    const recorded = await recordMemoryCandidate(root, { type: 'decision', subject: `candidate ${index}`, statement: `Pending statement ${index}.`, evidence: [{ kind: 'conversation', ref: 'test' }], candidate: true }, { now: NOW });
    assert.equal(recorded.ok, true, JSON.stringify(recorded.diagnostics));
  }

  const run = spawnSync(process.execPath, [cliPath, 'hook', 'session-start', '--root', root], { input: '{}', encoding: 'utf8', env: cleanEnv() });
  assert.equal(run.status, 0, run.stderr);
  const context = JSON.parse(run.stdout).hookSpecificOutput.additionalContext;
  // The attempts hint follows the card under its own budget (attempts.mjs).
  const [card, hint = ''] = context.split('\n\nRecord each test result');
  assert.ok(hint.length > 0 && hint.length <= 220, `attempts hint is ${hint.length} characters`);

  assert.ok(card.length <= 2000, `card is ${card.length} characters:\n${card}`);
  const shim = join(root, '.mnema', 'bin', 'mnema');
  assert.equal(card.split(shim).length - 1, 1, 'the shim path is named once');
  assert.match(card, /^`mnema` = /m);
  assert.match(card, /Stage: .{1,370}…/);
  for (const step of ['1. Operator', '2. Rotate', '3. Review']) assert.ok(card.includes(step), step);
  assert.doesNotMatch(card, /Fourth step|Fifth step|## |Everything else/);
  assert.match(card, /full: `mnema handoff`/);
  assert.doesNotMatch(card, /handoff-next|docs\/reports|not imported: /);
  // Archive and transient docs leave the denominator: only guide.md is importable.
  // The status line is volatile: it rides the first user prompt, not the card.
  assert.doesNotMatch(card, /^Memory: /m);
  // Session start hands the first prompt its trust level (coverage included).
  spawnSync(process.execPath, [cliPath, 'hook', 'session-start', '--root', root], { input: JSON.stringify({ session_id: 'phase43' }), encoding: 'utf8', env: cleanEnv() });
  const prompt = spawnSync(process.execPath, [cliPath, 'hook', 'user-prompt-submit', '--root', root], { input: JSON.stringify({ session_id: 'phase43', prompt: 'go' }), encoding: 'utf8', env: cleanEnv() });
  assert.equal(prompt.status, 0, prompt.stderr);
  const status = JSON.parse(prompt.stdout).hookSpecificOutput.additionalContext.split('\n').filter((line) => line.startsWith('Memory: '));
  assert.equal(status.length, 1, prompt.stdout);
  assert.match(status[0], /^Memory: 0\/1 docs current \(4 archive, searchable as dated chunks\), 1 not imported; 3 candidates\./);
  assert.match(status[0], /Memory may be incomplete: say so, do not guess\./);
  assert.match(card, /internal docs are for humans: read or write them only when the user asks/);
});

test('buildBootCard keeps the stale live-state line and a status line with candidates, review, and stale counts', () => {
  const live = 'Live-state section "Status" in docs/state.md is stale since 2026-08-01 (stamp 2026-07-01): change rows after the stamp are served as current; re-verify.';
  const status = buildStatusLine({ coverage: '19/66 docs current (122 archive), 2 changed since import, 45 unfinished', incomplete: true, pending: 4417, review: 418, stale: 20 });
  assert.match(status, /^Memory: 19\/66 docs current \(122 archive\), 2 changed since import, 45 unfinished; 4,417 candidates, 418 need you \(review-digest\.md\); 20 possibly stale/);
  const card = buildBootCard({
    stage: { text: 'S'.repeat(400), created_at: '2026-09-01T00:00:00Z' },
    handoff: { text: HANDOFF, created_at: '2026-09-01T00:00:00Z' },
    cli: '/very/long/path/to/project/.mnema/bin/mnema',
    notes: [live, status],
  });
  assert.ok(card.includes(live));
  assert.ok(card.includes(status));
  assert.equal(card.split('/very/long/path').length - 1, 1);
  assert.equal(handoffSteps(HANDOFF).length, 5);
  assert.equal(buildStatusLine({}), null, 'a quiet project has no status line');
});

const RECORD = { type: 'decision', scope: 'project', status: 'accepted', subject: 'Queue size', statement: 'The queue holds 395 jobs.' };

test('compact search lines keep the labels that change how a result is used', () => {
  const matches = [
    { ...RECORD, id: 'mem_a', as_of: '2025-12-14' },
    { id: 'mem_archive_1', kind: 'archive', status: 'archive', as_of: '2025-12-14', section: 'Report > Throughput', statement: 'x'.repeat(400) },
    { ...RECORD, id: 'mem_c', freshness: { state: 'needs_recheck', since: '2026-09-10' } },
    { ...RECORD, id: 'mem_d', disputed: { with: ['mem_e'], reason: 'states otherwise' } },
    { ...RECORD, id: 'mem_f', status: 'candidate', pending_correction: { candidates: ['mem_g'], reason: 'x' } },
  ];
  const text = renderSearchMatchesCompact(matches, ['Coverage gap: none.']);
  const lines = text.trimEnd().split('\n');
  assert.equal(lines.length, 5 + 1 + 1, 'one line per result, one note, one footer');
  assert.ok(text.length <= 900, `text is ${text.length}`);
  assert.match(lines[0], /^`mem_a` decision AS OF 2025-12-14: Queue size — The queue holds 395 jobs\.$/);
  assert.match(lines[1], /^`mem_archive_1` archive AS OF 2025-12-14: Report > Throughput — x+…$/);
  assert.ok(lines[1].length < 240);
  assert.match(lines[2], /POSSIBLY STALE/);
  assert.match(lines[3], /disputed/);
  assert.match(lines[4], /candidate PENDING CORRECTION/);
  assert.equal(lines.at(-1), 'details: `mnema show <id>`');
  assert.equal(compactRecordLine(matches[0]).includes('Evidence'), false);
});

test('CLI search prints one line per result; --full keeps the long form; --json is unchanged', async () => {
  const root = await project();
  const { runDocImport } = await import('../lib/memory/doc-import.mjs');
  const imported = await runDocImport(root, { ai: 'off', now: NOW, env: cleanEnv(), paths: ['docs/reports'] });
  assert.equal(imported.ok, true);

  const compact = await cli(root, ['search', 'jobs per second', '--limit', '5']);
  const lines = compact.trimEnd().split('\n');
  assert.ok(lines.length >= 2 && lines.length <= 6, compact);
  assert.ok(lines.slice(0, -1).every((line) => /^`mem_archive_\w+` archive AS OF 2025-12-14: /.test(line)), compact);
  assert.equal(lines.at(-1), 'details: `mnema show <id>`');
  assert.ok(compact.length <= 1200, `compact output is ${compact.length}`);
  assert.doesNotMatch(compact, /Evidence:|# Project Memory Search/);

  const full = await cli(root, ['search', 'jobs per second', '--limit', '5', '--full']);
  assert.match(full, /# Project Memory Search/);
  assert.match(full, /Evidence: /);
  assert.ok(full.length > compact.length);

  const json = JSON.parse(await cli(root, ['search', 'jobs per second', '--json']));
  assert.equal(json[0].kind, 'archive');
  assert.equal(json[0].as_of, '2025-12-14');
});

test('bounded projections cap current-state, retired-superseded, traps, and session-checklist at 150 records and 64 KiB', async () => {
  const {
    PROJECTION_FILENAMES,
    PROJECTION_MAX_BYTES,
    PROJECTION_MAX_RECORDS,
    buildMemoryProjections,
  } = await import('../lib/memory/projections.mjs');

  assert.equal(PROJECTION_MAX_RECORDS, 150);
  assert.equal(PROJECTION_MAX_BYTES, 64 * 1024);

  const mk = (id, type, overrides = {}) => ({
    schema_version: 'project-memory.event.v1',
    id,
    type,
    scope: 'project',
    subject: `subject ${id}`,
    statement: `Statement for ${id}.`,
    status: 'accepted',
    valid_from: '2026-09-01T10:00:00Z',
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'docs/guide.md:1', observed_at: '2026-09-01T10:00:00Z' }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: '2026-09-01T10:00:00Z' },
    tags: [],
    created_by: 'agent',
    created_at: '2026-09-01T10:00:00Z',
    ...overrides,
  });

  // Small projection (<= 150 records, <= 64 KiB) has no overflow pointer.
  const small = [
    mk('mem_s_dec', 'decision'),
    mk('mem_s_trap', 'trap'),
    mk('mem_s_inv', 'invariant'),
    mk('mem_s_sup', 'decision', { status: 'superseded', valid_until: '2026-09-02T00:00:00Z', superseded_by: ['mem_s_dec'] }),
  ];
  const smallProj = buildMemoryProjections(small);
  for (const key of ['currentState', 'retiredSuperseded', 'traps', 'sessionChecklist']) {
    assert.doesNotMatch(smallProj.get(PROJECTION_FILENAMES[key]), /more record\(s\) omitted/);
  }

  // Large record-count corpus (> 150 per projection)
  const many = [];
  for (let i = 0; i < 220; i += 1) {
    many.push(mk(`mem_dec_${String(i).padStart(3, '0')}`, i % 3 === 0 ? 'decision' : i % 3 === 1 ? 'result' : 'invariant'));
    many.push(mk(`mem_oq_${String(i).padStart(3, '0')}`, 'open_question'));
    many.push(mk(`mem_trap_${String(i).padStart(3, '0')}`, i % 2 === 0 ? 'trap' : 'failure'));
    many.push(mk(`mem_hist_${String(i).padStart(3, '0')}`, 'decision', {
      status: i % 3 === 0 ? 'superseded' : i % 3 === 1 ? 'retired' : 'accepted',
      valid_until: '2026-09-02T00:00:00Z',
      superseded_by: i % 3 === 0 ? [`mem_dec_000`] : [],
    }));
  }

  const manyProjA = buildMemoryProjections(many);
  const manyProjB = buildMemoryProjections(many);
  for (const key of ['currentState', 'retiredSuperseded', 'traps', 'sessionChecklist']) {
    const filename = PROJECTION_FILENAMES[key];
    const text = manyProjA.get(filename);
    assert.equal(text, manyProjB.get(filename), `${filename} must be deterministic`);
    assert.ok(Buffer.byteLength(text, 'utf8') <= PROJECTION_MAX_BYTES, `${filename} exceeds 64 KiB`);
    const recordLines = text.split('\n').filter((line) => /^- (?:\[ \] )?`mem_/.test(line));
    assert.ok(recordLines.length <= PROJECTION_MAX_RECORDS, `${filename} had ${recordLines.length} record lines`);
    assert.ok(recordLines.length > 0, `${filename} must retain records`);
    assert.match(text, /\.\.\. and \d+ more record\(s\) omitted/);
    assert.match(text, /search "<topic>" --historical/);
  }

  // Byte-capped corpus (< 150 records, > 64 KiB)
  const hugeStatement = 'x'.repeat(1600);
  const heavy = [];
  for (let i = 0; i < 80; i += 1) {
    heavy.push(mk(`mem_h_dec_${String(i).padStart(2, '0')}`, 'decision', { statement: `${hugeStatement} ${i}` }));
    heavy.push(mk(`mem_h_trap_${String(i).padStart(2, '0')}`, 'trap', { statement: `${hugeStatement} ${i}` }));
    heavy.push(mk(`mem_h_inv_${String(i).padStart(2, '0')}`, 'invariant', { statement: `${hugeStatement} ${i}` }));
    heavy.push(mk(`mem_h_sup_${String(i).padStart(2, '0')}`, 'decision', {
      status: 'superseded',
      valid_until: '2026-09-02T00:00:00Z',
      superseded_by: ['mem_h_dec_00'],
      statement: `${hugeStatement} ${i}`,
    }));
  }
  const heavyProj = buildMemoryProjections(heavy);
  for (const key of ['currentState', 'retiredSuperseded', 'traps', 'sessionChecklist']) {
    const filename = PROJECTION_FILENAMES[key];
    const text = heavyProj.get(filename);
    assert.ok(Buffer.byteLength(text, 'utf8') <= PROJECTION_MAX_BYTES, `${filename} byte cap exceeded`);
    assert.match(text, /\.\.\. and \d+ more record\(s\) omitted/);
  }
});
