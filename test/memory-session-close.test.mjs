import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { createMcpHandler } from '../lib/memory/mcp-protocol.mjs';
import { PLANNED_TOOLS } from '../lib/memory/mcp-tools.mjs';
import { closeSession } from '../lib/memory/operations.mjs';
import { findAnsweredOpenQuestions, isCodeChange, planSessionClose, readSessionGitState } from '../lib/memory/session-close.mjs';

// Hermetic: never discover AI CLIs, LM Studio, the user config, or the Keychain
// on the machine running the tests (ai-config.mjs). Tests that exercise
// discovery pass their own environment.
process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');

function iso(day = '10') {
  return `2026-09-${day}T09:00:00Z`;
}

function memoryRecord(overrides = {}) {
  return {
    schema_version: 'project-memory.event.v1',
    id: 'mem_close_0001',
    type: 'decision',
    scope: 'project',
    subject: 'placeholder subject',
    statement: 'Placeholder statement.',
    status: 'accepted',
    valid_from: iso(),
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'docs/notes.md', observed_at: iso() }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: iso() },
    tags: ['fixture'],
    created_by: 'human',
    created_at: iso(),
    ...overrides,
  };
}

async function tempProject() {
  return mkdtemp(join(tmpdir(), 'mnema-close-'));
}

// Resolves with { code, stdout, stderr } instead of rejecting on a non-zero exit.
async function runCli(args, { input, env } = {}) {
  return new Promise((resolveRun) => {
    const child = execFileCallback(process.execPath, [cliPath, ...args], { cwd: fromRepoRoot(), env: env ?? process.env }, (error, stdout, stderr) => {
      resolveRun({ code: error ? error.code : 0, stdout, stderr });
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

async function cliJson(args, options) {
  const result = await runCli([...args, '--json'], options);
  return { ...result, json: JSON.parse(result.stdout) };
}

async function initProject(records = []) {
  const root = await tempProject();
  const init = await runCli(['init', '--root', root]);
  assert.equal(init.code, 0, init.stderr);
  await writeFile(
    join(root, '.mnema', 'events.jsonl'),
    records.map((record) => `${JSON.stringify(record)}\n`).join(''),
    'utf8',
  );
  return root;
}

async function git(root, args) {
  return execFile('git', ['-c', 'user.email=test@example.invalid', '-c', 'user.name=test', '-c', 'commit.gpgsign=false', ...args], { cwd: root });
}

async function gitProject() {
  const root = await initProject();
  await git(root, ['init', '-q']);
  await writeFile(join(root, 'app.mjs'), 'export const value = 1;\n', 'utf8');
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-q', '-m', 'initial']);
  return root;
}

async function readJsonl(path) {
  const contents = await readFile(path, 'utf8');
  return contents.trim() === '' ? [] : contents.trim().split('\n').map((line) => JSON.parse(line));
}

function memoryFile(root, name) {
  return join(root, '.mnema', name);
}

test('close-session accepts one typed record per structured field directly into events.jsonl and never touches docs', async () => {
  const root = await initProject([memoryRecord()]);
  await mkdir(join(root, 'docs'), { recursive: true });
  await writeFile(join(root, 'docs', 'handoff.md'), '# Handoff\n\nHand-written.\n', 'utf8');
  const eventsBefore = await readJsonl(memoryFile(root, 'events.jsonl'));

  const args = [
    'close-session', '--root', root,
    '--decision', 'Exports use JSONL so appends stay line-based.',
    '--learned', 'The sample export finishes in under two minutes.',
    '--trap', 'scripts/export.mjs silently truncates rows above the page size.',
    '--failed', 'Streaming through scripts/stream-export.mjs ran out of memory on the full dataset.',
    '--invariant', 'Every export row carries a schema version.',
    '--script', 'node scripts/export.mjs --out reports/export.jsonl',
    '--artifact', 'reports/export.jsonl holds the reviewed sample export.',
    '--next', 'Decide the export retention window.',
    '--changed', 'Added the JSONL export path.',
    '--regenerate', 'docs/handoff.md',
  ];
  const first = await cliJson(args);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(first.json.events, '.mnema/events.jsonl');
  assert.deepEqual(first.json.candidates, []);

  const byType = new Map(first.json.accepted.map((record) => [record.type, record]));
  assert.deepEqual([...byType.keys()], ['decision', 'result', 'trap', 'failure', 'invariant', 'script', 'artifact', 'open_question']);
  for (const record of first.json.accepted) {
    assert.equal(record.status, 'accepted');
    assert.equal(record.accepted_by, 'agent-direct');
    assert.equal(record.review.state, 'reviewed');
    assert.equal(record.review.reviewed_by, 'agent');
    assert.equal(record.created_by, 'agent');
    assert.match(record.id, /^mem_session_[0-9a-f]{12}$/);
    assert.equal(record.evidence[0].kind, 'conversation');
    assert.match(record.evidence[0].ref, /^session-close:[a-z]+\[0\]$/);
    assert.ok(record.tags.includes('session-close'));
  }
  assert.equal(byType.get('script').scope, 'command');
  assert.deepEqual(byType.get('script').evidence[1], {
    kind: 'command',
    ref: 'node scripts/export.mjs --out reports/export.jsonl',
    observed_at: byType.get('script').evidence[1].observed_at,
  });
  assert.deepEqual(first.json.changed, ['Added the JSONL export path.']);
  assert.deepEqual(first.json.regenerate.requested, ['docs/handoff.md']);
  assert.deepEqual(first.json.regenerate.projections, [
    'boot-context.md',
    'scripts.md',
    'open-questions.md',
    'session-checklist.md',
    'current-state.md',
    'handoff.md',
    'traps.md',
  ]);

  const ledger = await readJsonl(memoryFile(root, 'events.jsonl'));
  assert.deepEqual(ledger.slice(eventsBefore.length).map((record) => record.id), first.json.accepted.map((record) => record.id));
  assert.deepEqual(await readJsonl(memoryFile(root, 'inbox.jsonl')), [], 'inbox.jsonl stays empty');
  assert.equal(await readFile(join(root, 'docs', 'handoff.md'), 'utf8'), '# Handoff\n\nHand-written.\n', 'requested docs are not written');
  assert.deepEqual(await readdir(memoryFile(root, 'projections')), [], 'projections are reported, not written');

  const again = await cliJson(args);
  assert.equal(again.code, 0, again.stderr);
  assert.deepEqual(again.json.candidates, []);
  assert.deepEqual(again.json.accepted, []);
  assert.deepEqual(again.json.already_recorded, first.json.accepted.map((record) => record.id));
  assert.equal((await readJsonl(memoryFile(root, 'events.jsonl'))).length, ledger.length, 're-running does not duplicate records');

  // candidateOnly: true queues candidates to inbox.jsonl without touching events.jsonl.
  const queued = await closeSession(root, { learned: ['Queued candidate only.'] }, { candidateOnly: true, semantic: false });
  assert.equal(queued.ok, true);
  assert.equal(queued.candidates.length, 1);
  assert.equal((await readJsonl(memoryFile(root, 'inbox.jsonl'))).length, 1);
  assert.equal((await readJsonl(memoryFile(root, 'events.jsonl'))).length, ledger.length);
});

test('close-session parses a session summary and cites the summary file, lines, and named commands', async () => {
  const root = await initProject();
  await mkdir(join(root, 'notes'), { recursive: true });
  await writeFile(join(root, 'notes', 'session.md'), [
    '# Session',
    '',
    '## What changed',
    '- Moved the export into scripts/export.mjs',
    '',
    '## What was learned',
    '- scripts/export.mjs needs the normalized snapshot first',
    '',
    '## What failed',
    '- Parallel export workers deadlocked on the shared cache',
    '',
    '## Next steps',
    '- Decide whether the export runs nightly',
    '',
    '## Projections to regenerate',
    '- scripts.md',
    '',
    '$ node scripts/export.mjs --dry-run',
    '$ ls',
    '',
  ].join('\n'), 'utf8');

  const result = await cliJson(['close-session', '--root', root, '--summary', join(root, 'notes', 'session.md')]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.json.accepted.map((record) => [record.type, record.evidence[0].ref]), [
    ['result', 'notes/session.md:7'],
    ['failure', 'notes/session.md:10'],
    ['open_question', 'notes/session.md:13'],
  ]);
  assert.deepEqual(result.json.changed, ['Moved the export into scripts/export.mjs']);
  assert.deepEqual(result.json.regenerate.requested, ['scripts.md']);
  assert.deepEqual(result.json.commands, ['node scripts/export.mjs --dry-run'], 'trivial commands are dropped');
  const learned = result.json.accepted[0];
  assert.ok(learned.evidence.some((entry) => entry.kind === 'command' && entry.ref === 'node scripts/export.mjs --dry-run'),
    'a learning that names the script cites the session command');
  assert.ok(!result.json.accepted[1].evidence.some((entry) => entry.kind === 'command'), 'unrelated items do not cite it');

  const piped = await cliJson(['close-session', '--root', root, '--summary', '-', '--dry-run'], {
    input: '## Decisions\n- Nightly export stays opt-in\n',
  });
  assert.equal(piped.code, 0, piped.stderr);
  assert.equal(piped.json.direct, true);
  assert.equal(piped.json.accepted[0].evidence[0].ref, 'stdin:2');
});

test('close-session runs offline without git and does not depend on network modules', async () => {
  const source = await readFile(fromRepoRoot('lib', 'memory', 'session-close.mjs'), 'utf8');
  assert.doesNotMatch(source, /node:(?:https?|net|dgram|tls)|\bfetch\(/, 'session close has no network code path');

  const root = await initProject();
  const result = await cliJson(['close-session', '--root', root, '--learned', 'Offline capture works without git.'], {
    env: { ...process.env, PATH: '' },
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.json.git.available, false);
  assert.equal(result.json.accepted.length, 1);
});

test('close-session suggests open questions a newer result or decision may answer, without closing them', async () => {
  const question = memoryRecord({
    id: 'mem_close_q_retention',
    type: 'open_question',
    subject: 'export retention window',
    statement: 'Decide how long files under data/exports/ are kept.',
    tags: ['retention'],
    created_at: iso('10'),
  });
  const unrelated = memoryRecord({
    id: 'mem_close_q_colors',
    type: 'open_question',
    subject: 'chart palette choice',
    statement: 'Pick the chart palette.',
    created_at: iso('10'),
  });
  const olderAnswer = memoryRecord({ id: 'mem_close_old_result', type: 'result', subject: 'export retention window', created_at: iso('05') });
  const newerAnswer = memoryRecord({ id: 'mem_close_new_result', type: 'result', subject: 'export retention window', statement: 'Thirty days.', created_at: iso('12') });
  const referencing = memoryRecord({ id: 'mem_close_ref_decision', subject: 'storage budget', statement: 'Answers mem_close_q_retention with a size cap.', created_at: iso('13') });
  const root = await initProject([question, unrelated, olderAnswer, newerAnswer, referencing]);

  const result = await cliJson(['close-session', '--root', root,
    '--learned', 'Files under data/exports/ older than thirty days are never read again.']);
  assert.equal(result.code, 0, result.stderr);

  const sessionId = result.json.accepted[0].id;
  assert.deepEqual(result.json.stale_questions.map((item) => [item.question_id, item.answer_id, item.basis]), [
    ['mem_close_q_retention', 'mem_close_new_result', 'accepted'],
    ['mem_close_q_retention', 'mem_close_ref_decision', 'accepted'],
    ['mem_close_q_retention', sessionId, 'session-candidate'],
  ].sort((left, right) => `${left[0]}\u0000${left[1]}`.localeCompare(`${right[0]}\u0000${right[1]}`)));
  const reasons = new Map(result.json.stale_questions.map((item) => [item.answer_id, item.reasons]));
  assert.ok(reasons.get('mem_close_new_result').includes('subject'));
  assert.ok(reasons.get('mem_close_ref_decision').includes('reference'));
  assert.ok(reasons.get(sessionId).includes('path:data/exports'));
  const text = await runCli(['close-session', '--root', root, '--dry-run']);
  assert.match(text.stdout, /`mem_close_q_retention` \(export retention window\) may be answered by `mem_close_new_result` \[result, accepted\]: subject/);
  const questionAfter = (await readJsonl(memoryFile(root, 'events.jsonl'))).find((r) => r.id === 'mem_close_q_retention');
  assert.equal(questionAfter.status, 'accepted', 'questions are not closed automatically');

  // Superseded questions and candidate answers from the ledger are ignored.
  const superseded = { ...question, status: 'superseded', superseded_by: ['mem_x'], valid_until: iso('20') };
  const candidateAnswer = { ...newerAnswer, status: 'candidate', review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null } };
  assert.deepEqual(findAnsweredOpenQuestions([superseded, newerAnswer]), []);
  assert.deepEqual(findAnsweredOpenQuestions([question, candidateAnswer]), []);
});

test('strict close fails on code changes with no candidates or acknowledgement', async () => {
  const root = await gitProject();
  const eventsBefore = await readFile(memoryFile(root, 'events.jsonl'), 'utf8');

  const clean = await cliJson(['close-session', '--root', root, '--strict']);
  assert.equal(clean.code, 0, clean.stderr);
  assert.equal(clean.json.strict.reason, 'no_code_changes', 'memory files alone are not code changes');

  await writeFile(join(root, 'README.md'), '# Notes\n', 'utf8');
  const docsOnly = await cliJson(['close-session', '--root', root, '--strict']);
  assert.equal(docsOnly.code, 0);
  assert.deepEqual(docsOnly.json.git.code_changes, []);

  await writeFile(join(root, 'app.mjs'), 'export const value = 2;\n', 'utf8');
  const failing = await cliJson(['close-session', '--root', root, '--strict']);
  assert.equal(failing.code, 2);
  assert.deepEqual(failing.json.git.code_changes, ['app.mjs']);
  assert.deepEqual(failing.json.strict, { enabled: true, passed: false, reason: 'code_changes_without_learning' });
  assert.match(failing.stderr, /strict check failed/);

  const notStrict = await cliJson(['close-session', '--root', root]);
  assert.equal(notStrict.code, 0, 'without --strict the same state passes');

  const acknowledged = await cliJson(['close-session', '--root', root, '--strict', '--no-learning', 'Renamed a constant; nothing durable.']);
  assert.equal(acknowledged.code, 0);
  assert.equal(acknowledged.json.strict.reason, 'no_learning_acknowledged');

  const captured = await cliJson(['close-session', '--root', root, '--strict', '--dry-run', '--learned', 'app.mjs value 2 matches the new contract.']);
  assert.equal(captured.code, 0);
  assert.equal(captured.json.strict.reason, 'candidates_captured');

  await git(root, ['add', 'app.mjs']);
  await git(root, ['commit', '-q', '-m', 'bump value']);
  const committed = await cliJson(['close-session', '--root', root, '--strict']);
  assert.equal(committed.code, 0, 'committed work is outside the default window');
  const window = await cliJson(['close-session', '--root', root, '--strict', '--commits', '1']);
  assert.equal(window.code, 2);
  assert.deepEqual(window.json.git.code_changes, ['app.mjs']);
  assert.equal(window.json.git.commits[0].subject, 'bump value');

  const cited = await cliJson(['close-session', '--root', root, '--commits', '1', '--dry-run', '--decision', 'Keep the value in app.mjs.']);
  assert.deepEqual(cited.json.accepted[0].evidence.slice(1).map((entry) => entry.kind), ['file', 'commit']);

  const noGit = await initProject();
  const unavailable = await cliJson(['close-session', '--root', noGit, '--strict']);
  assert.equal(unavailable.code, 2);
  assert.equal(unavailable.json.strict.reason, 'git_unavailable');

  assert.equal(await readFile(memoryFile(root, 'events.jsonl'), 'utf8'), eventsBefore);
  assert.equal(isCodeChange('.mnema/inbox.jsonl'), false);
  assert.equal(isCodeChange('docs/guide.MD'), false);
  assert.equal(isCodeChange('package-lock.json'), true);
});

test('project docs writes a deterministic session checklist from accepted invariants and open questions', async () => {
  const root = await initProject([
    memoryRecord({ id: 'mem_close_inv', type: 'invariant', subject: 'rows carry schema version', statement: 'Every export row carries a schema version.', supersedes: ['mem_close_old_inv'] }),
    memoryRecord({ id: 'mem_close_q', type: 'open_question', subject: 'export retention', statement: 'Decide the retention window.' }),
    memoryRecord({ id: 'mem_close_old_inv', type: 'invariant', subject: 'old rule', status: 'superseded', superseded_by: ['mem_close_inv'], valid_until: iso('11') }),
    memoryRecord({ id: 'mem_close_rejected_q', type: 'open_question', subject: 'rejected', status: 'rejected', review: { state: 'rejected', reviewed_by: 'human', reviewed_at: iso() }, valid_until: iso('11') }),
    memoryRecord({ id: 'mem_close_candidate_inv', type: 'invariant', subject: 'unreviewed', status: 'candidate', review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null } }),
  ]);
  const checklistPath = memoryFile(root, join('projections', 'session-checklist.md'));

  const docs = await runCli(['project', 'docs', '--root', root]);
  assert.equal(docs.code, 0, docs.stderr);
  const first = await readFile(checklistPath, 'utf8');
  assert.equal((await runCli(['project', 'docs', '--root', root, '--include-candidates'])).code, 0);
  assert.equal(await readFile(checklistPath, 'utf8'), first, 'stable across runs and candidate flags');

  assert.match(first, /^# Project Memory Session Checklist/);
  assert.match(first, /## Invariants\n\n- \[ \] `mem_close_inv`/);
  assert.match(first, /## Open Questions\n\n- \[ \] `mem_close_q`/);
  assert.match(first, /not instructions/);
  for (const excluded of ['mem_close_old_inv', 'mem_close_rejected_q', 'mem_close_candidate_inv']) {
    assert.doesNotMatch(first, new RegExp(excluded));
  }
});

test('close-session skips or withholds secret-looking input and never echoes it', async () => {
  const root = await initProject();
  await mkdir(join(root, 'notes'), { recursive: true });
  await writeFile(join(root, 'notes', 'secret.md'), '## Traps\n- Export used token=abcdef0123456789 in the URL\n- Exports need the snapshot first\n', 'utf8');

  const result = await cliJson(['close-session', '--root', root,
    '--summary', join(root, 'notes', 'secret.md'),
    '--decision', 'Store password=hunter2hunter2 in the config.',
    '--changed', 'Rotated api_key=zzzzzzzzzzzzzzzz for staging.',
    '--command', 'curl https://user:pa55word@example.invalid/export',
    '--no-learning', 'secret=abcdefgh12345678',
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.json.accepted.map((record) => record.statement), ['Exports need the snapshot first']);
  assert.deepEqual(result.json.skipped.map((item) => [item.source, item.codes[0]]), [
    ['session-close:decisions[0]', 'redaction.assignment_secret'],
    ['notes/secret.md:2', 'redaction.assignment_secret'],
  ]);
  assert.deepEqual(result.json.changed, []);
  assert.deepEqual(result.json.commands, []);
  assert.equal(result.json.withheld, 3);
  assert.equal(result.json.no_learning, '[withheld]');

  const text = await runCli(['close-session', '--root', root, '--dry-run',
    '--decision', 'Store password=hunter2hunter2 in the config.', '--changed', 'Rotated api_key=zzzzzzzzzzzzzzzz for staging.']);
  for (const output of [result.stdout, result.stderr, text.stdout, text.stderr]) {
    for (const secret of ['hunter2hunter2', 'abcdef0123456789', 'zzzzzzzzzzzzzzzz', 'pa55word', 'abcdefgh12345678']) {
      assert.ok(!output.includes(secret), `output must not echo ${secret}`);
    }
  }
  const events = await readFile(memoryFile(root, 'events.jsonl'), 'utf8');
  assert.ok(!/hunter2|abcdef0123456789|pa55word/.test(events));
});

test('mnema_session_close matches the CLI, accepts directly by default, and queues when candidate: true', async () => {
  const records = [memoryRecord({
    id: 'mem_close_q_nightly',
    type: 'open_question',
    subject: 'nightly export schedule',
    statement: 'Decide whether the export runs nightly.',
  })];
  const cliRoot = await initProject(records);
  const mcpRoot = await initProject(records);
  const input = {
    decisions: ['The nightly export schedule stays opt-in.'],
    scripts: ['node scripts/export.mjs --nightly'],
    next: ['Measure nightly export duration.'],
    changed: ['Added the nightly flag.'],
    regenerate: ['scripts.md'],
    summary: '## Traps\n- The nightly flag skips archived rows\n',
  };

  const cli = await cliJson(['close-session', '--root', cliRoot,
    '--decision', input.decisions[0], '--script', input.scripts[0], '--next', input.next[0],
    '--changed', input.changed[0], '--regenerate', input.regenerate[0], '--summary', '-'], { input: input.summary });
  assert.equal(cli.code, 0, cli.stderr);
  const cliText = await runCli(['close-session', '--root', cliRoot, '--dry-run',
    '--decision', input.decisions[0], '--script', input.scripts[0], '--next', input.next[0],
    '--changed', input.changed[0], '--regenerate', input.regenerate[0], '--summary', '-'], { input: input.summary });

  const handle = createMcpHandler({ root: mcpRoot });
  const listed = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const tool = listed.result.tools.find((item) => item.name === 'mnema_session_close');
  assert.ok(tool, 'mnema_session_close is advertised');
  assert.equal(tool.annotations.readOnlyHint, false);
  assert.deepEqual(PLANNED_TOOLS, {}, 'no planned tools remain');

  const call = async (args) => (await handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mnema_session_close', arguments: args } })).result;
  const mcp = await call(input);
  assert.equal(mcp.isError, undefined, mcp.content[0].text);

  const stripTimes = (report) => ({
    ...report,
    accepted: (report.accepted ?? []).map(({ valid_from: _from, created_at: _created, review: _review, evidence, ...rest }) => ({
      ...rest,
      evidence: evidence.map(({ observed_at: _observed, ref, ...entry }) => ({ ...entry, ref: ref.replace(/^(?:stdin|session-close:summary):/, 'summary:') })),
    })),
    candidates: report.candidates.map(({ valid_from: _from, created_at: _created, evidence, ...rest }) => ({
      ...rest,
      evidence: evidence.map(({ observed_at: _observed, ref, ...entry }) => ({ ...entry, ref: ref.replace(/^(?:stdin|session-close:summary):/, 'summary:') })),
    })),
  });
  assert.deepEqual(stripTimes(mcp.structuredContent), stripTimes(cli.json), 'MCP structuredContent equals CLI --json');
  assert.equal(mcp.structuredContent.accepted.find((record) => record.type === 'trap').evidence[0].ref, 'session-close:summary:2');
  assert.ok(mcp.structuredContent.stale_questions.some((item) => item.question_id === 'mem_close_q_nightly'));

  const mcpDry = await call({ ...input, dry_run: true });
  assert.match(mcpDry.content[0].text, /would be accepted directly into \.mnema\/events\.jsonl/);
  assert.equal(mcpDry.content[0].text.replace(/session-close:summary:/g, 'stdin:'), cliText.stdout, 'MCP text equals CLI text');

  assert.deepEqual(await readJsonl(memoryFile(mcpRoot, 'inbox.jsonl')), []);
  const ledgerIds = (await readJsonl(memoryFile(mcpRoot, 'events.jsonl'))).slice(1).map((record) => record.id);
  assert.deepEqual(ledgerIds, mcp.structuredContent.accepted.map((record) => record.id));

  // candidate: true queues to inbox.jsonl and leaves events.jsonl unchanged.
  const eventsBeforeCandidate = await readFile(memoryFile(mcpRoot, 'events.jsonl'), 'utf8');
  const candidateClose = await call({ learned: ['Candidate close queues to inbox.'], candidate: true });
  assert.equal(candidateClose.isError, undefined);
  assert.equal(candidateClose.structuredContent.candidates.length, 1);
  assert.equal(await readFile(memoryFile(mcpRoot, 'events.jsonl'), 'utf8'), eventsBeforeCandidate);
  assert.equal((await readJsonl(memoryFile(mcpRoot, 'inbox.jsonl'))).length, 1);

  for (const [args, code] of [
    [{ root: '/' }, 'input.unknown_field'],
    [{ commits: -1 }, 'input.invalid'],
    [{ decisions: [''] }, 'input.invalid'],
    [{ strict: 'yes' }, 'input.invalid'],
  ]) {
    const result = await call(args);
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.equal(result.structuredContent.diagnostics[0].code, code, JSON.stringify(args));
  }

  const strictResult = await call({ strict: true });
  assert.equal(strictResult.isError, undefined, 'a failed strict check is a result, not a tool error');
  assert.equal(strictResult.structuredContent.strict.passed, false);

  const uninitialized = await tempProject();
  const missing = await createMcpHandler({ root: uninitialized })({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'mnema_session_close', arguments: { learned: ['x y z'] } } });
  assert.equal(missing.result.structuredContent.diagnostics[0].code, 'ledger.missing');
});

test('caller-built items keep their own subject and an id that ignores the statement', () => {
  const git = { available: false, head: null, commits: [], changed_files: [], code_changes: [] };
  const item = (text) => ({
    type: 'failure', scope: 'project', text, subject: 'command failure: node scripts/build.mjs',
    idParts: ['failure', 'project', 'node scripts/build.mjs', 'error: cannot find module'], source: { kind: 'transcript' },
  });
  const plan = (text) => planSessionClose([], { commands: ['node scripts/build.mjs'] }, { git, summaryRef: 'transcript:abc', extraItems: [item(text)] });

  const first = plan('Command `node scripts/build.mjs` failed 2 time(s) across 1 session(s): Error: Cannot find module x');
  const later = plan('Command `node scripts/build.mjs` failed 5 time(s) across 3 session(s): Error: Cannot find module x');
  assert.equal(first.candidates.length, 1);
  assert.equal(first.candidates[0].subject, 'command failure: node scripts/build.mjs');
  assert.equal(first.candidates[0].id, later.candidates[0].id);
  assert.equal(first.candidates[0].evidence[0].ref, 'transcript:abc');
  assert.ok(first.candidates[0].evidence.some((entry) => entry.kind === 'command' && entry.ref === 'node scripts/build.mjs'));
});

test('closeSession dry_run previews events.jsonl and fails closed on unverified file evidence, while candidate dry_run previews inbox.jsonl', async () => {
  const root = await gitProject();
  const eventsBefore = await readFile(memoryFile(root, 'events.jsonl'), 'utf8');
  const inboxBefore = await readFile(memoryFile(root, 'inbox.jsonl'), 'utf8');

  // Verified file evidence in dry_run previews direct acceptance into events.jsonl without writing.
  await writeFile(join(root, 'app.mjs'), 'export const value = 99;\n', 'utf8');
  const verifiedDry = await closeSession(root, {
    decisions: ['app.mjs exports value 99.'],
    dry_run: true,
  }, { semantic: false });
  assert.equal(verifiedDry.ok, true, JSON.stringify(verifiedDry.diagnostics));
  assert.equal(verifiedDry.direct, true);
  assert.equal(verifiedDry.events, '.mnema/events.jsonl');
  assert.deepEqual(verifiedDry.candidates, []);
  assert.equal(verifiedDry.accepted.length, 1);
  assert.match(verifiedDry.text, /would be accepted directly into \.mnema\/events\.jsonl\. Nothing was written\./);
  assert.equal(await readFile(memoryFile(root, 'events.jsonl'), 'utf8'), eventsBefore);
  assert.equal(await readFile(memoryFile(root, 'inbox.jsonl'), 'utf8'), inboxBefore);

  // Deleted/unverified cited file in dry_run fails closed with evidence.unverified.
  await git(root, ['add', 'app.mjs']);
  await git(root, ['commit', '-q', '-m', 'update app']);
  const { rm } = await import('node:fs/promises');
  await rm(join(root, 'app.mjs'));

  const unverifiedDry = await closeSession(root, {
    decisions: ['Removed app.mjs after commit.'],
    commits: 1,
    dry_run: true,
  }, { semantic: false });
  assert.equal(unverifiedDry.ok, false);
  assert.equal(unverifiedDry.diagnostics[0].code, 'evidence.unverified');
  assert.equal(await readFile(memoryFile(root, 'events.jsonl'), 'utf8'), eventsBefore);
  assert.equal(await readFile(memoryFile(root, 'inbox.jsonl'), 'utf8'), inboxBefore);

  // With candidate: true and dry_run: true, unverified file evidence succeeds and previews inbox.jsonl.
  const candidateDry = await closeSession(root, {
    decisions: ['Removed app.mjs after commit.'],
    commits: 1,
    candidate: true,
    dry_run: true,
  }, { semantic: false });
  assert.equal(candidateDry.ok, true, JSON.stringify(candidateDry.diagnostics));
  assert.equal(candidateDry.direct, undefined);
  assert.equal(candidateDry.candidates.length, 1);
  assert.match(candidateDry.text, /would be added to \.mnema\/inbox\.jsonl\. Nothing was written\./);
  assert.equal(await readFile(memoryFile(root, 'events.jsonl'), 'utf8'), eventsBefore);
  assert.equal(await readFile(memoryFile(root, 'inbox.jsonl'), 'utf8'), inboxBefore);
});

test('readSessionGitState never runs a repo-controlled core.fsmonitor command', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mnema-fsmon-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'repo');
  await mkdir(root);
  const marker = join(dir, 'fsmonitor-ran');
  const script = join(dir, 'fsmonitor.sh');
  await writeFile(script, `#!/bin/sh\necho ran >> '${marker}'\nprintf 'x\\0'\n`, { mode: 0o755 });
  const globalConfig = join(dir, 'gitconfig');
  await writeFile(globalConfig, '');
  const saved = { nosys: process.env.GIT_CONFIG_NOSYSTEM, global: process.env.GIT_CONFIG_GLOBAL };
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
  t.after(() => {
    for (const [name, value] of [['GIT_CONFIG_NOSYSTEM', saved.nosys], ['GIT_CONFIG_GLOBAL', saved.global]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  await execFile('git', ['init', '-q', '-b', 'main'], { cwd: root });
  await execFile('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: root });
  await writeFile(join(root, 'a.txt'), 'x\n');
  await execFile('git', ['config', 'core.fsmonitor', script], { cwd: root });
  const state = await readSessionGitState(root);
  assert.equal(state.available, true);
  assert.deepEqual(state.changed_files, ['a.txt']);
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
});
