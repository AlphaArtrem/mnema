// Phase 16: scheduled upkeep, the local schedule, catch-up, the CI template,
// and the session-start review note. Scheduler tests use a temporary HOME and
// fake launchctl, crontab, and systemctl binaries; nothing here touches the
// real user crontab, systemd user units, or LaunchAgents.
import { execFile as execFileCallback, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import { homedir, hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { withAiOff } from './helpers/policy.mjs';
import { fromRepoRoot } from './helpers/paths.mjs';
import { runHook } from '../lib/memory/hooks.mjs';
import { validatePolicy } from '../lib/memory/policy.mjs';
import { UPKEEP_STEPS } from '../lib/memory/upkeep-config.mjs';
import { UPKEEP_RECORD_SCHEMA } from '../lib/memory/upkeep.mjs';
import { acquireFileLock } from '../lib/memory/lock.mjs';
import {
  GITHUB_WORKFLOW_PATH,
  installSchedule,
  scheduleId,
  scheduleStatus,
  scheduleTime,
  uninstallSchedule,
} from '../lib/memory/schedule.mjs';

// Hermetic: never discover AI CLIs, LM Studio, the user config, or the Keychain
// on the machine running the tests (ai-config.mjs). Tests that exercise
// discovery pass their own environment.
process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const T0 = '2026-09-01T10:00:00Z';

// No harness variables, no CI flag, and no workspace override.
function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of ['CLAUDE_PROJECT_DIR', 'MNEMA_BIN', 'CI', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY', 'MNEMA_EMBEDDINGS_PROVIDER']) delete env[key];
  return { ...env, ...extra };
}

async function runCli(args, { env } = {}) {
  try {
    const { stdout, stderr } = await execFile(process.execPath, [cliPath, ...args], { cwd: fromRepoRoot(), env: env ?? cleanEnv() });
    return { code: 0, stdout, stderr };
  } catch (error) {
    if (typeof error.code !== 'number') throw error;
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

function jsonl(records) {
  return records.length > 0 ? `${records.map((item) => JSON.stringify(item)).join('\n')}\n` : '';
}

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
    evidence: [{ kind: 'file', ref: 'docs/decisions.md', quote: 'We build with the build script.', observed_at: T0 }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 },
    tags: [],
    created_by: 'human',
    created_at: T0,
    ...overrides,
  };
}

function candidate(overrides) {
  return record({ status: 'candidate', review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null }, created_by: 'agent', ...overrides });
}

const POLICY = {
  version: 1,
  mode: 'warn-only',
  retrieval: { adapters: { embeddings: { enabled: true, provider: 'local' } } },
  auto_review: { ai: { provider: 'none' } },
  upkeep: { catch_up_hours: 36 },
};

const STATE_DOC = '# State\n\nHand-written intro.\n\n<!-- mnema:begin current-state -->\n<!-- mnema:end current-state -->\n\nHand-written outro.\n';
const NOTES_DOC = '# Notes\n\nThe old tool choice is mem_old_tool.\n';

// A project with accepted memory, a superseded pair a doc still names (docs
// drift), one verifiable low-risk candidate (accepted), one conversation-only
// candidate (escalated), a doc with markers, and docs without markers.
async function fixture({ policy = POLICY, inbox } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-upkeep-'));
  assert.equal((await runCli(['init', '--root', root])).code, 0);
  await mkdir(join(root, 'docs'));
  await mkdir(join(root, 'scripts'));
  await writeFile(join(root, 'README.md'), '# Fixture\n\nNo generated blocks here.\n', 'utf8');
  await writeFile(join(root, 'docs', 'decisions.md'), '# Decisions\n\nWe build with the build script.\n', 'utf8');
  await writeFile(join(root, 'docs', 'state.md'), STATE_DOC, 'utf8');
  await writeFile(join(root, 'docs', 'notes.md'), NOTES_DOC, 'utf8');
  await writeFile(join(root, 'scripts', 'build.mjs'), "// build\nconsole.log('build');\n", 'utf8');

  const ledger = [
    record({ id: 'mem_build_decision', subject: 'build entrypoint', statement: 'The project builds with scripts/build.mjs.' }),
    record({
      id: 'mem_old_tool',
      subject: 'tool choice',
      statement: 'Use the legacy bundler.',
      status: 'superseded',
      valid_until: '2026-09-02T00:00:00Z',
      superseded_by: ['mem_new_tool'],
    }),
    record({ id: 'mem_new_tool', subject: 'tool choice', statement: 'Use the build script instead of the legacy bundler.', supersedes: ['mem_old_tool'], valid_from: '2026-09-02T00:00:00Z' }),
  ];
  const queue = inbox ?? [
    candidate({
      id: 'mem_candidate_script',
      type: 'script',
      subject: 'build script',
      statement: 'scripts/build.mjs builds the project.',
      evidence: [{ kind: 'file', ref: 'scripts/build.mjs', quote: "console.log('build');", observed_at: T0 }],
    }),
    candidate({
      id: 'mem_candidate_talk',
      subject: 'release cadence',
      statement: 'Releases happen weekly.',
      evidence: [{ kind: 'conversation', ref: 'session:planning', quote: 'we release weekly', observed_at: T0 }],
    }),
  ];
  await writeFile(join(root, '.mnema', 'events.jsonl'), jsonl(ledger), 'utf8');
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), jsonl(queue), 'utf8');
  await writeFile(join(root, '.mnema', 'policy.yaml'), `${JSON.stringify(withAiOff(policy), null, 2)}\n`, 'utf8');
  return root;
}

// Every file under `dir` (recursively) with its contents.
async function snapshot(dir, base = dir, files = new Map()) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await snapshot(path, base, files);
    // The validated snapshot is a derived cache any read may create.
    else if (!['validated-snapshot.json', 'corpus-records.bin', 'ledger-records.bin'].includes(entry.name)) files.set(path.slice(base.length + 1), await readFile(path));
  }
  return files;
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

async function upkeepJson(root, extra = []) {
  const result = await runCli(['upkeep', '--root', root, '--json', ...extra]);
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function stepByName(result, name) {
  return result.steps.find((step) => step.name === name);
}

// ---------------------------------------------------------------------------
// upkeep

test('upkeep runs every step in order and writes projections, docs blocks, digest, report, and the run record', async () => {
  const root = await fixture();
  const memory = join(root, '.mnema');
  const result = await upkeepJson(root);

  assert.deepEqual(result.steps.map((step) => step.name), ['validate', ...UPKEEP_STEPS]);
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.errors, []);
  assert.equal(stepByName(result, 'validate').status, 'ok');
  assert.equal(stepByName(result, 'freshness').status, 'checked and recorded');
  assert.equal(stepByName(result, 'freshness').counts.checked, 2);
  assert.equal(stepByName(result, 'auto-review').status, 'reviewed');
  assert.equal(stepByName(result, 'auto-review').counts.accepted, 1);
  assert.equal(stepByName(result, 'auto-review').counts.escalated, 1);
  assert.equal(stepByName(result, 'embeddings').status, 'warm');
  // The accepted candidate is embedded too: embeddings run after auto-review.
  assert.equal(stepByName(result, 'embeddings').counts.records, 3);
  assert.ok(['rebuilt', 'skipped'].includes(stepByName(result, 'index').status));
  assert.equal(stepByName(result, 'projections').status, 'written');
  assert.equal(stepByName(result, 'doc-blocks').status, 'updated');
  assert.equal(stepByName(result, 'docs-drift').status, 'drift');
  assert.equal(stepByName(result, 'compaction').status, 'written');
  assert.equal(stepByName(result, 'digest').status, 'written');
  assert.equal(stepByName(result, 'report').status, 'written');
  assert.equal(result.needs_review, 1);
  assert.equal(result.counts.accepted, 1);
  assert.equal(result.counts.docs_updated, 1);
  for (const step of result.steps) assert.ok(Number.isInteger(step.duration_ms), step.name);

  // Outputs.
  const projections = await readdir(join(memory, 'projections'));
  for (const file of ['current-state.md', 'review-digest.md', 'report.html', 'compacted-history.jsonl', 'compacted-history.md']) {
    assert.ok(projections.includes(file), file);
  }
  assert.match(await readFile(join(memory, 'projections', 'current-state.md'), 'utf8'), /scripts\/build\.mjs/);
  assert.match(await readFile(join(memory, 'projections', 'review-digest.md'), 'utf8'), /mem_candidate_talk/);
  assert.ok(await exists(join(memory, 'cache', 'embeddings', 'local.idx.json')));
  assert.equal(await exists(join(memory, 'cache', 'upkeep.lock')), false, 'lock released');

  const ledger = (await readFile(join(memory, 'events.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(ledger.find((item) => item.id === 'mem_candidate_script')?.status, 'accepted');

  const runRecord = JSON.parse(await readFile(join(memory, 'cache', 'upkeep-last.json'), 'utf8'));
  assert.equal(runRecord.schema, UPKEEP_RECORD_SCHEMA);
  assert.equal(runRecord.status, 'ok');
  assert.equal(runRecord.needs_review, 1);
  assert.match(runRecord.started_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.match(runRecord.finished_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.ok(Number.isInteger(runRecord.duration_ms));
  assert.deepEqual(runRecord.errors, []);
  assert.equal(runRecord.steps.length, UPKEEP_STEPS.length + 1);
  assert.equal(runRecord.dry_run, undefined);

  // A second run has nothing left to review and changes no doc.
  const again = await upkeepJson(root);
  assert.equal(stepByName(again, 'auto-review').counts.accepted, 0);
  assert.equal(stepByName(again, 'doc-blocks').status, 'current');

  // Text output names the digest.
  const text = await runCli(['upkeep', '--root', root]);
  assert.equal(text.code, 0);
  assert.match(text.stdout, /1 item\(s\) need your review: see \.mnema\/projections\/review-digest\.md/);
});

test('upkeep syncs marker blocks only in docs that already have markers', async () => {
  const root = await fixture();
  const readme = await readFile(join(root, 'README.md'), 'utf8');
  const decisions = await readFile(join(root, 'docs', 'decisions.md'), 'utf8');
  await upkeepJson(root);

  assert.equal(await readFile(join(root, 'README.md'), 'utf8'), readme);
  assert.equal(await readFile(join(root, 'docs', 'decisions.md'), 'utf8'), decisions);
  assert.equal(await readFile(join(root, 'docs', 'notes.md'), 'utf8'), NOTES_DOC);
  const state = await readFile(join(root, 'docs', 'state.md'), 'utf8');
  assert.notEqual(state, STATE_DOC);
  assert.ok(state.startsWith('# State\n\nHand-written intro.\n\n<!-- mnema:begin current-state -->\n'));
  assert.ok(state.endsWith('<!-- mnema:end current-state -->\n\nHand-written outro.\n'));
  assert.match(state, /build entrypoint/);

  // No marked doc at all: the step reports it and writes nothing.
  const bare = await fixture();
  await writeFile(join(bare, 'docs', 'state.md'), '# State\n\nNo markers.\n', 'utf8');
  const result = await upkeepJson(bare);
  assert.equal(stepByName(result, 'doc-blocks').status, 'none');
  assert.equal(await readFile(join(bare, 'docs', 'state.md'), 'utf8'), '# State\n\nNo markers.\n');
});

test('upkeep --dry-run writes nothing and previews the real run', async () => {
  const root = await fixture();
  const before = await snapshot(root);
  const result = await upkeepJson(root, ['--dry-run']);
  const after = await snapshot(root);

  assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort());
  for (const [path, contents] of before) assert.ok(contents.equals(after.get(path)), `${path} changed in a dry run`);
  assert.equal(result.dry_run, true);
  assert.deepEqual(result.steps.map((step) => step.name), ['validate', ...UPKEEP_STEPS]);
  assert.equal(stepByName(result, 'auto-review').status, 'previewed');
  assert.equal(stepByName(result, 'auto-review').counts.accepted, 1);
  assert.equal(stepByName(result, 'embeddings').status, 'skipped');
  assert.equal(stepByName(result, 'index').status, 'skipped');
  assert.equal(stepByName(result, 'doc-blocks').status, 'would be updated');
  assert.equal(stepByName(result, 'compaction').status, 'planned');
  assert.equal(stepByName(result, 'report').status, 'built');
});

// A lock file as lock.mjs writes it. The default owner is this (live) process.
function lockFileText(overrides = {}) {
  return `${JSON.stringify({ schema: 'mnema.lock.v1', pid: process.pid, host: hostname(), started_at: new Date().toISOString(), token: 'held-by-another-run', purpose: 'upkeep run', ...overrides })}\n`;
}

test('an overlapping upkeep run skips, and a lock left by a dead run is taken over', async () => {
  const root = await fixture();
  const lock = join(root, '.mnema', 'cache', 'upkeep.lock');
  await mkdir(join(root, '.mnema', 'cache'), { recursive: true });
  await writeFile(lock, lockFileText(), 'utf8');

  const skipped = await runCli(['upkeep', '--root', root, '--json']);
  assert.equal(skipped.code, 0, skipped.stderr);
  const body = JSON.parse(skipped.stdout);
  assert.equal(body.status, 'skipped');
  assert.match(body.skipped, /in progress/);
  assert.equal(await exists(join(root, '.mnema', 'cache', 'upkeep-last.json')), false);
  assert.equal(await exists(lock), true, 'the other run keeps its lock');

  // A run that died (its pid is gone) leaves a lock the next run takes over.
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  await writeFile(lock, lockFileText({ pid: dead }), 'utf8');
  const ran = await upkeepJson(root);
  assert.equal(ran.status, 'ok');
  assert.equal(await exists(lock), false);
});

test('a live upkeep run keeps its lock however long it runs, and release never removes another run\'s lock', async () => {
  const root = await fixture();
  const lock = join(root, '.mnema', 'cache', 'upkeep.lock');
  // The heartbeat keeps a long run (up to 3600 s) from looking abandoned.
  const held = await acquireFileLock(lock, { heartbeatMs: 40, purpose: 'upkeep run' });
  try {
    const old = new Date(Date.now() - 3 * 3600 * 1000);
    await utimes(lock, old, old);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const skipped = JSON.parse((await runCli(['upkeep', '--root', root, '--json'])).stdout);
    assert.equal(skipped.status, 'skipped');
  } finally {
    await held.release();
  }
  assert.equal(await exists(lock), false);

  // A lock that was broken and re-taken is not deleted by the first holder.
  const first = await acquireFileLock(lock, { purpose: 'upkeep run' });
  await writeFile(lock, lockFileText({ token: 'second-run' }), 'utf8');
  assert.equal(await first.release(), false);
  assert.equal(await exists(lock), true);
});

test('routine findings exit 0; broken memory exits 1 and is recorded', async () => {
  const root = await fixture();
  // Drift, an escalation, and a failing step are all routine.
  await writeFile(join(root, 'docs', 'broken.md'), '<!-- mnema:begin traps -->\nno end marker\n', 'utf8');
  const routine = await runCli(['upkeep', '--root', root, '--json']);
  assert.equal(routine.code, 0, routine.stderr);
  const body = JSON.parse(routine.stdout);
  assert.equal(body.status, 'degraded');
  assert.equal(stepByName(body, 'doc-blocks').status, 'updated', 'well-formed docs are still synced');
  assert.equal(body.errors[0].step, 'doc-blocks');
  assert.match(body.errors[0].message, /malformed mnema markers left unchanged in docs\/broken\.md/);
  assert.equal(await readFile(join(root, 'docs', 'broken.md'), 'utf8'), '<!-- mnema:begin traps -->\nno end marker\n');
  assert.equal(stepByName(body, 'docs-drift').status, 'drift');
  assert.equal(stepByName(body, 'report').status, 'written', 'later steps still run');
  assert.equal(body.needs_review, 1);

  const broken = await fixture();
  await writeFile(join(broken, '.mnema', 'events.jsonl'), '{"not": "a record"\n', 'utf8');
  const result = await runCli(['upkeep', '--root', broken]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /jsonl|json/i);
  const runRecord = JSON.parse(await readFile(join(broken, '.mnema', 'cache', 'upkeep-last.json'), 'utf8'));
  assert.equal(runRecord.status, 'broken');
  assert.equal(runRecord.steps[0].name, 'validate');
  assert.equal(runRecord.steps[0].status, 'failed');
  assert.equal(runRecord.errors[0].step, 'validate');

  // The background form never exits non-zero; it logs one line.
  const background = await runCli(['upkeep', '--root', broken, '--background']);
  assert.equal(background.code, 0);
  assert.equal(background.stdout, '');
  assert.match(await readFile(join(broken, '.mnema', 'cache', 'hook.log'), 'utf8'), /upkeep warn upkeep found invalid memory/);

  assert.equal((await runCli(['upkeep', '--root', root, '--time-budget', '0'])).code, 1);
});

test('the upkeep policy section is validated strictly and steps can be turned off', async () => {
  const issues = validatePolicy({
    version: 1,
    upkeep: { enabled: 'yes', time: '25:00', time_budget_s: 5, catch_up_hours: -1, steps: ['validate', 'report', 'report', 'nope'], extra: 1 },
  });
  const codes = issues.map((item) => `${item.code} ${item.path.replace(/^.*\$\./, '')}`);
  for (const expected of [
    'policy.unknown_field upkeep.extra',
    'policy.type upkeep.enabled',
    'policy.pattern upkeep.time',
    'policy.range upkeep.time_budget_s',
    'policy.range upkeep.catch_up_hours',
    'policy.enum upkeep.steps[0]',
    'policy.duplicate upkeep.steps[2]',
    'policy.enum upkeep.steps[3]',
  ]) assert.ok(codes.includes(expected), `${expected} in ${codes.join(' | ')}`);
  assert.deepEqual(validatePolicy({ version: 1, upkeep: { enabled: true, time: '03:17', time_budget_s: 600, catch_up_hours: 36, steps: ['report', 'projections'] } }), []);

  const root = await fixture({ policy: { ...POLICY, upkeep: { steps: ['projections', 'report'] } } });
  const result = await upkeepJson(root);
  assert.deepEqual(result.steps.filter((step) => step.status !== 'disabled').map((step) => step.name), ['validate', 'projections', 'report']);

  const off = await fixture({ policy: { ...POLICY, upkeep: { enabled: false } } });
  const disabled = await upkeepJson(off);
  assert.equal(disabled.status, 'disabled');
  assert.equal(await exists(join(off, '.mnema', 'cache', 'upkeep-last.json')), false);
});

// ---------------------------------------------------------------------------
// embeddings warm

test('embeddings warm fills the local cache and is incremental', async () => {
  const root = await fixture();
  const first = await runCli(['embeddings', 'warm', '--root', root, '--json']);
  assert.equal(first.code, 0, first.stderr);
  const body = JSON.parse(first.stdout);
  assert.equal(body.status, 'used');
  assert.equal(body.records, 2);
  assert.equal(body.embedded, 2);
  const cache = JSON.parse(await readFile(join(root, '.mnema', 'cache', 'embeddings', 'local.idx.json'), 'utf8'));
  assert.equal(Object.keys(cache.slots).length, 2);

  const second = JSON.parse((await runCli(['embeddings', 'warm', '--root', root, '--json'])).stdout);
  assert.equal(second.embedded, 0);
  assert.match((await runCli(['embeddings', 'warm', '--root', root])).stdout, /Embeddings warm \(local: 2 record\(s\), 0 archive chunk\(s\), 0 embedded/);

  const off = await fixture({ policy: { version: 1 } });
  const disabled = JSON.parse((await runCli(['embeddings', 'warm', '--root', off, '--json'])).stdout);
  assert.equal(disabled.status, 'off');
  assert.equal(await exists(join(off, '.mnema', 'cache', 'embeddings')), false);
});

test('embeddings warm exits non-zero with the provider error and hint when the provider fails, and writes no local cache', async () => {
  const policy = { ...POLICY, retrieval: { adapters: { embeddings: { enabled: true, provider: 'command', command: ['node', 'embed-fail.mjs'] } } } };
  const root = await fixture({ policy });
  await writeFile(join(root, 'embed-fail.mjs'), "process.stderr.write('model server unreachable');\nprocess.exit(1);\n", 'utf8');

  const text = await runCli(['embeddings', 'warm', '--root', root]);
  assert.equal(text.code, 1);
  assert.match(text.stderr, /Embeddings not warmed: the provider failed/);
  assert.match(text.stderr, /lower retrieval\.adapters\.embeddings\.batch_size \/ batch_max_chars or raise timeout_ms/);

  const json = await runCli(['embeddings', 'warm', '--root', root, '--json']);
  assert.equal(json.code, 1);
  const body = JSON.parse(json.stdout);
  assert.equal(body.status, 'failed');
  assert.match(body.detail, /raise timeout_ms/);
  assert.equal(await exists(join(root, '.mnema', 'cache', 'embeddings')), false);

  // Upkeep records its embeddings step as failed with the same hint, and does not swap providers either.
  // A provider that is down is a routine finding there, so the run itself still exits 0.
  const step = stepByName(await upkeepJson(root), 'embeddings');
  assert.equal(step.status, 'failed');
  assert.match(step.detail, /raise timeout_ms/);
  assert.equal(await exists(join(root, '.mnema', 'cache', 'embeddings')), false);
});

// ---------------------------------------------------------------------------
// schedule

const FAKE_LAUNCHCTL = `#!/bin/sh
echo "launchctl $*" >> "$MNEMA_FAKE_LOG"
case "$1" in
  print) [ -f "$MNEMA_FAKE_STATE/loaded-$(basename "$2")" ] ;;
  bootstrap) touch "$MNEMA_FAKE_STATE/loaded-$(basename "$3" .plist)" ;;
  bootout) rm -f "$MNEMA_FAKE_STATE/loaded-$(basename "$2")" ;;
esac
`;
const FAKE_CRONTAB = `#!/bin/sh
echo "crontab $*" >> "$MNEMA_FAKE_LOG"
if [ "$1" = "-l" ]; then
  if [ -f "$MNEMA_FAKE_STATE/crontab" ]; then cat "$MNEMA_FAKE_STATE/crontab"; else echo "no crontab for tester" >&2; exit 1; fi
elif [ "$1" = "-" ]; then
  cat > "$MNEMA_FAKE_STATE/crontab"
fi
`;
const FAKE_SYSTEMCTL = `#!/bin/sh
echo "systemctl $*" >> "$MNEMA_FAKE_LOG"
case "$2" in
  show-environment) [ "\${MNEMA_FAKE_SYSTEMD:-0}" = 1 ] ;;
  is-enabled) [ -f "$MNEMA_FAKE_STATE/enabled-$3" ] ;;
  enable) touch "$MNEMA_FAKE_STATE/enabled-$4" ;;
  disable) rm -f "$MNEMA_FAKE_STATE/enabled-$4" ;;
  *) true ;;
esac
`;

// A temporary HOME, fake scheduler binaries, and a call log.
async function fakeUser({ systemd = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'mnema-fake-user-'));
  const home = join(dir, 'home');
  const bin = join(dir, 'bin');
  const state = join(dir, 'state');
  await mkdir(home);
  await mkdir(bin);
  await mkdir(state);
  for (const [name, body] of [['launchctl', FAKE_LAUNCHCTL], ['crontab', FAKE_CRONTAB], ['systemctl', FAKE_SYSTEMCTL]]) {
    await writeFile(join(bin, name), body, 'utf8');
    await chmod(join(bin, name), 0o755);
  }
  const log = join(dir, 'calls.log');
  await writeFile(log, '', 'utf8');
  const env = cleanEnv({ HOME: home, MNEMA_FAKE_LOG: log, MNEMA_FAKE_STATE: state, MNEMA_FAKE_SYSTEMD: systemd ? '1' : '0', XDG_CONFIG_HOME: '' });
  const bins = { launchctl: join(bin, 'launchctl'), crontab: join(bin, 'crontab'), systemctl: join(bin, 'systemctl') };
  return {
    home,
    bin,
    state,
    env,
    calls: async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean),
    context: (platform) => ({ env, home, platform, uid: 501, bins }),
  };
}

test('launchd schedule: install is idempotent, keeps other agents, and uninstall removes only ours', async () => {
  const root = await fixture();
  const user = await fakeUser();
  const agents = join(user.home, 'Library', 'LaunchAgents');
  await mkdir(agents, { recursive: true });
  const unrelated = join(agents, 'com.example.other.plist');
  await writeFile(unrelated, '<plist>other</plist>\n', 'utf8');
  const context = user.context('darwin');
  const id = scheduleId(root);

  const first = await installSchedule(root, { context });
  assert.equal(first.ok, true);
  assert.equal(first.scheduler, 'launchd');
  assert.equal(first.load, 'loaded');
  assert.deepEqual(first.changes.map((change) => change.result), ['created', 'created']);
  const plistPath = join(agents, `com.mnema.upkeep.${id}.plist`);
  const plist = await readFile(plistPath, 'utf8');
  assert.match(plist, new RegExp(`<string>com\\.mnema\\.upkeep\\.${id}</string>`));
  assert.match(plist, /<key>StartCalendarInterval<\/key>/);
  const scriptPath = join(user.home, '.mnema', 'schedule', `${id}.sh`);
  const script = await readFile(scriptPath, 'utf8');
  assert.match(script, /MNEMA_BIN:-/);
  assert.match(script, /upkeep --root "\$root" --background/);
  assert.ok(script.includes(`root='${root}'`));
  assert.match(first.remove, /mnema schedule uninstall/);
  assert.ok((await user.calls()).some((line) => line === `launchctl bootstrap gui/501 ${plistPath}`));

  const callsBefore = (await user.calls()).length;
  const second = await installSchedule(root, { context });
  assert.deepEqual(second.changes.map((change) => change.result), ['unchanged', 'unchanged']);
  assert.equal(second.load, 'already loaded');
  assert.ok((await user.calls()).slice(callsBefore).every((line) => line.startsWith('launchctl print')), 'no reload on an unchanged re-run');

  const status = await scheduleStatus(root, { context });
  assert.equal(status.installed, true);
  assert.deepEqual(status.schedulers.map((entry) => [entry.scheduler, entry.installed, entry.current, entry.loaded]), [['launchd', true, true, true]]);

  const removed = await uninstallSchedule(root, { context });
  assert.deepEqual(removed.changes.map((change) => change.result), ['removed', 'removed']);
  assert.equal(await exists(plistPath), false);
  assert.equal(await exists(scriptPath), false);
  assert.equal(await readFile(unrelated, 'utf8'), '<plist>other</plist>\n');
  assert.ok((await user.calls()).includes(`launchctl bootout gui/501/com.mnema.upkeep.${id}`));
  assert.deepEqual((await uninstallSchedule(root, { context })).changes, []);
  assert.equal((await scheduleStatus(root, { context })).installed, false);
});

test('cron schedule keeps existing entries, replaces only its own line, and uninstall removes only it', async () => {
  const root = await fixture();
  const user = await fakeUser();
  const existing = '# user jobs\n0 1 * * * /usr/bin/backup\n*/5 * * * * echo hi\n';
  await writeFile(join(user.state, 'crontab'), existing, 'utf8');
  const context = user.context('linux');
  const marker = `# mnema-upkeep:${scheduleId(root)}`;

  const first = await installSchedule(root, { context });
  assert.equal(first.scheduler, 'cron', 'no systemd user manager: cron');
  assert.equal(first.load, 'installed');
  let table = await readFile(join(user.state, 'crontab'), 'utf8');
  assert.ok(table.startsWith(existing));
  const ours = table.split('\n').filter((line) => line.endsWith(marker));
  assert.equal(ours.length, 1);
  assert.match(ours[0], /^\d+ \d+ \* \* \* \/bin\/sh '.+\.sh' # mnema-upkeep:/);

  const writes = (await user.calls()).filter((line) => line === 'crontab -').length;
  const second = await installSchedule(root, { context });
  assert.deepEqual(second.changes.map((change) => change.result), ['unchanged', 'unchanged']);
  assert.equal((await user.calls()).filter((line) => line === 'crontab -').length, writes, 'no crontab write on an unchanged re-run');

  // A new time replaces our line in place (one that differs from the derived time).
  const derived = scheduleTime(root, { time: null });
  const [hour, minute] = derived.hour === 4 && derived.minute === 5 ? [3, 6] : [4, 5];
  await writeFile(join(user.state, 'crontab'), `${table}30 2 * * * echo after\n`, 'utf8');
  await writeFile(join(root, '.mnema', 'policy.yaml'), `${JSON.stringify({ ...POLICY, upkeep: { catch_up_hours: 36, time: `0${hour}:0${minute}` } })}\n`, 'utf8');
  const moved = await installSchedule(root, { context });
  assert.equal(moved.changes[1].result, 'updated', JSON.stringify({ moved, table }));
  table = await readFile(join(user.state, 'crontab'), 'utf8');
  assert.deepEqual(table.split('\n').filter(Boolean).map((line) => (line.endsWith(marker) ? 'OURS' : line)), [
    '# user jobs', '0 1 * * * /usr/bin/backup', '*/5 * * * * echo hi', 'OURS', '30 2 * * * echo after',
  ]);
  assert.ok(table.includes(`${minute} ${hour} * * * /bin/sh`));
  const status = await scheduleStatus(root, { context });
  assert.equal(status.schedulers.find((entry) => entry.scheduler === 'cron').current, true);

  await uninstallSchedule(root, { context });
  assert.equal(await readFile(join(user.state, 'crontab'), 'utf8'), `${existing}30 2 * * * echo after\n`);
});

test('systemd user timer is used when available and removed cleanly', async () => {
  const root = await fixture();
  const user = await fakeUser({ systemd: true });
  const context = user.context('linux');
  const id = scheduleId(root);
  const units = join(user.home, '.config', 'systemd', 'user');
  await mkdir(units, { recursive: true });
  await writeFile(join(units, 'other.timer'), '[Timer]\n', 'utf8');

  const first = await installSchedule(root, { context });
  assert.equal(first.scheduler, 'systemd');
  assert.equal(first.load, 'enabled');
  const timer = await readFile(join(units, `mnema-upkeep-${id}.timer`), 'utf8');
  assert.match(timer, /OnCalendar=\*-\*-\* \d{2}:\d{2}:00/);
  assert.match(timer, /Persistent=true/);
  assert.match(await readFile(join(units, `mnema-upkeep-${id}.service`), 'utf8'), /ExecStart=\/bin\/sh ".+\.sh"/);
  assert.ok((await user.calls()).includes(`systemctl --user enable --now mnema-upkeep-${id}.timer`));

  const second = await installSchedule(root, { context });
  assert.equal(second.load, 'already enabled');
  assert.equal((await user.calls()).filter((line) => line.includes('enable --now')).length, 1);

  await uninstallSchedule(root, { context });
  assert.equal(await exists(join(units, `mnema-upkeep-${id}.timer`)), false);
  assert.equal(await exists(join(units, `mnema-upkeep-${id}.service`)), false);
  assert.equal(await readFile(join(units, 'other.timer'), 'utf8'), '[Timer]\n');
  assert.ok((await user.calls()).includes(`systemctl --user disable --now mnema-upkeep-${id}.timer`));
});

test('schedule CLI and scaffold install through PATH fakes and print how to remove it', async () => {
  const root = await fixture();
  const user = await fakeUser();
  const env = { ...user.env, PATH: `${user.bin}:${process.env.PATH}` };

  const status = await runCli(['schedule', 'status', '--root', root, '--json'], { env });
  assert.equal(status.code, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).installed, false);

  const install = await runCli(['schedule', 'install', '--root', root], { env });
  assert.equal(install.code, 0, install.stderr);
  assert.match(install.stdout, /user-level configuration outside the project\. Remove it with mnema schedule uninstall/);
  const after = JSON.parse((await runCli(['schedule', 'status', '--root', root, '--json'], { env })).stdout);
  assert.equal(after.installed, true);
  assert.ok(after.script.path.startsWith(user.home));

  const uninstall = await runCli(['schedule', 'uninstall', '--root', root, '--json'], { env });
  assert.equal(uninstall.code, 0, uninstall.stderr);
  assert.ok(JSON.parse(uninstall.stdout).changes.length >= 1);

  // Scaffold installs the schedule by default and says how to remove it.
  const project = await mkdtemp(join(tmpdir(), 'mnema-upkeep-scaffold-'));
  const scaffold = await runCli(['scaffold', 'adopt-existing', '--import', 'none', '--hooks', 'none', '--root', project], { env });
  assert.equal(scaffold.code, 0, scaffold.stderr);
  assert.match(scaffold.stdout, /## Scheduled Upkeep/);
  assert.match(scaffold.stdout, /Remove it with mnema schedule uninstall/);
  assert.ok(await exists(join(user.home, '.mnema', 'schedule', `${scheduleId(project)}.sh`)));
  const policy = JSON.parse((await readFile(join(project, '.mnema', 'policy.yaml'), 'utf8')).split('\n').filter((line) => !line.startsWith('#')).join('\n'));
  assert.deepEqual(policy.upkeep, { catch_up_hours: 36 });

  const none = await mkdtemp(join(tmpdir(), 'mnema-upkeep-scaffold-none-'));
  const skipped = JSON.parse((await runCli(['scaffold', 'adopt-existing', '--import', 'none', '--hooks', 'none', '--schedule', 'none', '--root', none, '--json'], { env })).stdout);
  assert.equal(skipped.schedule.mode, 'none');
  assert.deepEqual(skipped.schedule.changes, []);
  assert.equal(await exists(join(user.home, '.mnema', 'schedule', `${scheduleId(none)}.sh`)), false);

  const ci = await mkdtemp(join(tmpdir(), 'mnema-upkeep-scaffold-ci-'));
  const inCi = JSON.parse((await runCli(['scaffold', 'adopt-existing', '--import', 'none', '--hooks', 'none', '--root', ci, '--json'], { env: { ...env, CI: 'true' } })).stdout);
  assert.match(inCi.schedule.skipped, /CI environment variable/);

  assert.equal((await runCli(['scaffold', 'adopt-existing', '--schedule', 'hourly', '--root', none], { env })).code, 1);

  // Nothing reached the real user's LaunchAgents.
  for (const dir of [root, project]) {
    assert.equal(await exists(join(homedir(), 'Library', 'LaunchAgents', `com.mnema.upkeep.${scheduleId(dir)}.plist`)), false);
  }
});

test('the CI workflow is written only when absent, with least privilege and no cache', async () => {
  const root = await fixture();
  const path = join(root, GITHUB_WORKFLOW_PATH);
  const dry = await runCli(['schedule', 'install', '--ci', 'github', '--dry-run', '--root', root]);
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(await exists(path), false);

  const created = JSON.parse((await runCli(['schedule', 'install', '--ci', 'github', '--root', root, '--json'])).stdout);
  assert.equal(created.changes[0].result, 'created');
  const workflow = await readFile(path, 'utf8');
  assert.match(workflow, /^permissions: \{\}$/m);
  assert.match(workflow, /contents: write/);
  assert.match(workflow, /pull-requests: write/);
  assert.match(workflow, /cron: "\d+ \d+ \* \* \*"/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /uses: actions\/checkout@v4/);
  assert.match(workflow, /':\(exclude\)\.mnema\/cache'/);
  assert.match(workflow, /mnema\.mjs upkeep --root \./);
  assert.doesNotMatch(workflow, /secrets\./);

  await writeFile(path, '# my own workflow\n', 'utf8');
  const kept = JSON.parse((await runCli(['schedule', 'install', '--ci', 'github', '--root', root, '--json'])).stdout);
  assert.equal(kept.changes[0].result, 'kept');
  assert.equal(await readFile(path, 'utf8'), '# my own workflow\n');

  assert.equal((await runCli(['schedule', 'install', '--ci', 'gitlab', '--root', root])).code, 1);
  assert.equal((await runCli(['schedule', 'status', '--ci', 'github', '--root', root])).code, 1);
});

// ---------------------------------------------------------------------------
// session-start: catch-up and the review note

function spawnRecorder() {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    return { on() {}, unref() {} };
  };
  return { calls, spawnImpl };
}

async function writeRunRecord(root, { finishedAt, needsReview = 0 }) {
  await mkdir(join(root, '.mnema', 'cache'), { recursive: true });
  await writeFile(join(root, '.mnema', 'cache', 'upkeep-last.json'), `${JSON.stringify({
    schema: UPKEEP_RECORD_SCHEMA,
    status: 'ok',
    started_at: finishedAt,
    finished_at: finishedAt,
    duration_ms: 10,
    needs_review: needsReview,
    steps: [],
    errors: [],
  })}\n`, 'utf8');
}

test('session-start starts a background catch-up run only when upkeep is overdue', async () => {
  const root = await fixture();
  const env = cleanEnv();
  const now = new Date('2026-09-10T12:00:00Z');

  const missing = spawnRecorder();
  const first = await runHook('session-start', '{"source":"startup"}', { root, env, now, spawnImpl: missing.spawnImpl });
  assert.equal(first.exitCode, 0);
  assert.equal(missing.calls.length, 1, 'no run recorded yet: catch up');
  assert.deepEqual(missing.calls[0].args.slice(1), ['upkeep', '--root', root, '--background']);
  assert.equal(missing.calls[0].options.detached, true);
  assert.equal(missing.calls[0].options.stdio, 'ignore');
  assert.match(await readFile(join(root, '.mnema', 'cache', 'hook.log'), 'utf8'), /started background upkeep catch-up/);

  await writeRunRecord(root, { finishedAt: '2026-09-10T00:00:00Z' });
  const fresh = spawnRecorder();
  await runHook('session-start', '{}', { root, env, now, spawnImpl: fresh.spawnImpl });
  assert.equal(fresh.calls.length, 0, 'a 12-hour-old run is fresh');

  await writeRunRecord(root, { finishedAt: '2026-09-08T23:00:00Z' });
  const overdue = spawnRecorder();
  await runHook('session-start', '{}', { root, env, now, spawnImpl: overdue.spawnImpl });
  assert.equal(overdue.calls.length, 1, 'a 37-hour-old run is overdue');

  await mkdir(join(root, '.mnema', 'cache'), { recursive: true });
  await writeFile(join(root, '.mnema', 'cache', 'upkeep.lock'), lockFileText(), 'utf8');
  const locked = spawnRecorder();
  await runHook('session-start', '{}', { root, env, now, spawnImpl: locked.spawnImpl });
  assert.equal(locked.calls.length, 0, 'a run in progress is not doubled');

  const off = await fixture({ policy: { ...POLICY, upkeep: undefined } });
  const disabled = spawnRecorder();
  await runHook('session-start', '{}', { root: off, env, now, spawnImpl: disabled.spawnImpl });
  assert.equal(disabled.calls.length, 0, 'catch-up is off without upkeep.catch_up_hours');
});

test('session-start boot adds the review note when the last upkeep left escalations', async () => {
  const root = await fixture({ policy: { ...POLICY, upkeep: undefined } });
  const env = cleanEnv();
  const context = async () => JSON.parse((await runHook('session-start', '{}', { root, env })).stdout).hookSpecificOutput.additionalContext;

  assert.doesNotMatch(await context(), /need you/);
  await writeRunRecord(root, { finishedAt: '2026-09-10T00:00:00Z', needsReview: 2 });
  assert.match(await context(), /2 need you \(review-digest\.md\)/);
  await writeRunRecord(root, { finishedAt: '2026-09-10T00:00:00Z', needsReview: 1 });
  assert.match(await context(), /1 need you \(review-digest\.md\)/);
  await writeRunRecord(root, { finishedAt: '2026-09-10T00:00:00Z', needsReview: 0 });
  assert.doesNotMatch(await context(), /need you/);

  // After a real upkeep run the note reflects its digest.
  await upkeepJson(root);
  assert.match(await context(), /1 need you \(review-digest\.md\)/);
});
