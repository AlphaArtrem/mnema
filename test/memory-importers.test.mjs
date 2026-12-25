import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { editCandidate, reviewCandidate } from '../lib/memory/review.mjs';

// Hermetic: never discover AI CLIs, LM Studio, the user config, or the Keychain
// on the machine running the tests (ai-config.mjs). Tests that exercise
// discovery pass their own environment.
process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');

function iso(hour = '09') {
  return `2026-09-18T${hour}:00:00Z`;
}

function memoryRecord(overrides = {}) {
  return {
    schema_version: 'project-memory.event.v1',
    id: 'mem_review_0001',
    type: 'decision',
    scope: 'project',
    subject: 'imported docs policy',
    statement: 'Imported docs must remain candidates until review.',
    status: 'accepted',
    valid_from: iso(),
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{
      kind: 'test',
      ref: 'scripts/memory-importers.test.mjs',
      quote: 'remain candidates until review',
      observed_at: iso(),
    }],
    confidence: 'high',
    review: {
      state: 'reviewed',
      reviewed_by: 'agent',
      reviewed_at: iso(),
    },
    tags: ['project-memory', 'review'],
    created_by: 'agent',
    created_at: iso(),
    ...overrides,
  };
}

async function tempProject() {
  return mkdtemp(join(tmpdir(), 'mnema-importers-'));
}

async function runCli(args, options = {}) {
  return execFile(process.execPath, [cliPath, ...args], {
    cwd: options.cwd ?? fromRepoRoot(),
    input: options.input,
    ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
  });
}

async function writeLedger(projectRoot, records) {
  await runCli(['init', '--root', projectRoot]);
  await writeFile(
    join(projectRoot, '.mnema', 'events.jsonl'),
    `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
    'utf8',
  );
}

async function readJsonl(path) {
  const contents = await readFile(path, 'utf8');
  return contents.trim() === '' ? [] : contents.trim().split('\n').map((line) => JSON.parse(line));
}

test('doc importer writes reviewable candidates without changing default boot memory', async () => {
  const projectRoot = await tempProject();
  await writeLedger(projectRoot, []);
  await mkdir(join(projectRoot, 'docs'), { recursive: true });
  await writeFile(
    join(projectRoot, 'docs', 'memory.md'),
    '# Memory Import\n\nThis page explains imports.\n\nImported docs must be reviewed before they become accepted memory.\n',
    'utf8',
  );

  const imported = await runCli(['import', 'docs', 'docs', '--root', projectRoot]);
  assert.match(imported.stdout, /Added 1 candidate/);

  const inbox = await readJsonl(join(projectRoot, '.mnema', 'inbox.jsonl'));
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].status, 'candidate');
  assert.equal(inbox[0].created_by, 'importer');
  // A typed fact citing the exact line with a verbatim quote, not a pointer to the file.
  assert.equal(inbox[0].type, 'invariant');
  assert.equal(inbox[0].statement, 'Imported docs must be reviewed before they become accepted memory.');
  assert.equal(inbox[0].evidence[0].ref, 'docs/memory.md:5');
  assert.equal(inbox[0].evidence[0].quote, 'Imported docs must be reviewed before they become accepted memory.');

  const boot = await runCli(['boot', '--root', projectRoot, '--task', 'reviewed imported docs']);
  assert.doesNotMatch(boot.stdout, new RegExp(inbox[0].id));
});

test('placeholder doc import is optional and uses path-qualified subjects (README collisions)', async () => {
  const projectRoot = await tempProject();
  await writeLedger(projectRoot, []);
  await mkdir(join(projectRoot, 'docs', 'book'), { recursive: true });
  for (const path of ['README.md', 'docs/README.md', 'docs/book/README.md']) {
    await writeFile(join(projectRoot, path), `# ${path}\n\nSome text.\n`, 'utf8');
  }
  await runCli(['import', 'docs', '--placeholder', '--root', projectRoot]);
  const inbox = await readJsonl(join(projectRoot, '.mnema', 'inbox.jsonl'));
  assert.deepEqual(inbox.map((record) => record.subject).sort(), ['docs/book/readme', 'docs/readme', 'readme']);
  assert.ok(inbox.every((record) => record.type === 'artifact'));
});

test('script importer detects retired status phrases and environment variables', async () => {
  const projectRoot = await tempProject();
  await writeLedger(projectRoot, []);
  await mkdir(join(projectRoot, 'scripts'), { recursive: true });
  await writeFile(
    join(projectRoot, 'scripts', 'legacy-export.mjs'),
    '// Deprecated legacy export. Requires LIVE_EXPORT_TOKEN.\nconsole.log("retired");\n',
    'utf8',
  );

  await runCli(['import', 'scripts', '--root', projectRoot]);
  const [record] = await readJsonl(join(projectRoot, '.mnema', 'inbox.jsonl'));

  assert.equal(record.type, 'script');
  assert.match(record.statement, /retired/i);
  assert.ok(record.tags.includes('retired-tool'));
  // Tags follow the schema pattern ^[a-z0-9][a-z0-9-]*$.
  assert.ok(record.tags.includes('env-live-export-token'));
  // search validates the whole corpus, so it fails if an imported tag breaks the schema.
  await runCli(['search', 'legacy export', '--root', projectRoot, '--include-candidates']);
});

test('script importer ignores non-env capitals and cites owning docs that exist', async () => {
  const projectRoot = await tempProject();
  await writeLedger(projectRoot, []);
  await mkdir(join(projectRoot, 'scripts'), { recursive: true });
  await mkdir(join(projectRoot, 'docs'), { recursive: true });
  await writeFile(join(projectRoot, 'docs', 'export.md'), '# Export runbook\n', 'utf8');
  await writeFile(
    join(projectRoot, 'scripts', 'export.mjs'),
    [
      '// Export helper. See docs/export.md and docs/missing.md. TODO: JSON output.',
      'const root = process.env.EXPORT_ROOT;',
      '',
    ].join('\n'),
    'utf8',
  );

  await runCli(['import', 'scripts', '--root', projectRoot]);
  const [record] = await readJsonl(join(projectRoot, '.mnema', 'inbox.jsonl'));

  assert.deepEqual(record.tags, ['imported', 'script', 'env-export-root']);
  assert.deepEqual(record.evidence.map((evidence) => evidence.ref), ['scripts/export.mjs', 'docs/export.md']);
  assert.equal(record.evidence[1].quote, 'referenced by scripts/export.mjs');
});

test('session importer turns summary sections and transcript commands into typed candidates', async () => {
  const projectRoot = await tempProject();
  await writeLedger(projectRoot, []);
  await mkdir(join(projectRoot, 'sessions'), { recursive: true });
  await writeFile(
    join(projectRoot, 'sessions', 'close.md'),
    [
      '# Session summary',
      '',
      '## What changed',
      '- Refactored the loader.',
      '',
      '## Decisions',
      '- Keep the ledger text-first for review.',
      '',
      'Traps:',
      '- Rebuilding the index while tests run corrupts the temp file.',
      '',
      '## What failed',
      '- Parallel import attempt hit duplicate ids.',
      '',
      '## Open questions',
      '- Should retired tools block or warn?',
      '',
      '$ ls',
      '$ node scripts/rebuild-cache.mjs --dry-run',
      '',
    ].join('\n'),
    'utf8',
  );

  const imported = await runCli(['import', 'sessions', 'sessions', '--root', projectRoot]);
  assert.match(imported.stdout, /Imported 5 candidate/);

  const inbox = await readJsonl(join(projectRoot, '.mnema', 'inbox.jsonl'));
  assert.deepEqual(
    inbox.map((record) => record.type),
    ['decision', 'trap', 'failure', 'open_question', 'script'],
  );
  assert.ok(inbox.every((record) => record.status === 'candidate' && record.created_by === 'importer'));
  assert.equal(inbox[0].statement, 'Keep the ledger text-first for review.');
  assert.deepEqual(inbox[0].evidence.map((evidence) => [evidence.kind, evidence.ref]), [['conversation', 'sessions/close.md:7']]);
  assert.deepEqual(
    inbox[4].evidence.map((evidence) => evidence.kind),
    ['command', 'conversation'],
  );
  assert.ok(inbox[4].tags.includes('observed-command'));

  const again = await runCli(['import', 'sessions', 'sessions', '--root', projectRoot]);
  assert.match(again.stdout, /Imported 0 candidate/);
  assert.match(again.stdout, /Skipped 5 duplicate/);

  const boot = await runCli(['boot', '--root', projectRoot, '--task', 'ledger text-first']);
  for (const record of inbox) assert.doesNotMatch(boot.stdout, new RegExp(record.id));
});

test('session importer requires paths and skips secret-looking lines without failing the batch', async () => {
  const projectRoot = await tempProject();
  await writeLedger(projectRoot, []);
  await mkdir(join(projectRoot, 'sessions'), { recursive: true });
  await writeFile(
    join(projectRoot, 'sessions', 'leaky.md'),
    [
      '## Learned',
      '- The export job needs a warm cache.',
      '- Used password=hunter2hunter2 during the probe.',
      '',
    ].join('\n'),
    'utf8',
  );

  await assert.rejects(runCli(['import', 'sessions', '--root', projectRoot]), /requires at least one path/);

  const imported = await runCli(['import', 'sessions', 'sessions', '--root', projectRoot]);
  assert.match(imported.stdout, /Imported 1 candidate/);
  assert.match(imported.stdout, /Skipped invalid candidate mem_import_session_[a-f0-9]+: redaction\.assignment_secret/);
  assert.doesNotMatch(imported.stdout, /hunter2/);

  const inbox = await readJsonl(join(projectRoot, '.mnema', 'inbox.jsonl'));
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].type, 'result');
});

test('test output importer records run summaries and failing checks as candidates', async () => {
  const projectRoot = await tempProject();
  await writeLedger(projectRoot, []);
  await mkdir(join(projectRoot, 'reports'), { recursive: true });
  await writeFile(
    join(projectRoot, 'reports', 'node-test.tap'),
    [
      'TAP version 13',
      'ok 1 - parses config',
      'not ok 2 - rejects duplicate ids',
      'not ok 3 - rebuilds index # TODO flaky',
      '# pass 1',
      '# fail 2',
      '',
    ].join('\n'),
    'utf8',
  );
  await writeFile(
    join(projectRoot, 'reports', 'pytest.log'),
    [
      'FAILED tests/test_export.py::test_window - AssertionError',
      '===== 1 failed, 4 passed in 0.12s =====',
      '',
    ].join('\n'),
    'utf8',
  );

  await runCli(['import', 'tests', 'reports', '--root', projectRoot]);
  const inbox = await readJsonl(join(projectRoot, '.mnema', 'inbox.jsonl'));

  assert.deepEqual(
    inbox.map((record) => [record.type, record.evidence[0].ref]),
    [
      ['experiment', 'reports/node-test.tap'],
      ['failure', 'reports/node-test.tap:3'],
      ['failure', 'reports/node-test.tap:4'],
      ['experiment', 'reports/pytest.log'],
      ['failure', 'reports/pytest.log:1'],
    ],
  );
  assert.match(inbox[0].statement, /1 passing and 2 failing/);
  assert.match(inbox[3].statement, /4 passing and 1 failing/);
  assert.equal(inbox[2].evidence[0].quote, 'rebuilds index');
  assert.ok(inbox.every((record) => record.status === 'candidate'));
  assert.ok(inbox.every((record) => record.evidence.every((evidence) => evidence.kind === 'test')));
});

test('review accept promotes a candidate and preserves original evidence', async () => {
  const projectRoot = await tempProject();
  await writeLedger(projectRoot, []);
  await mkdir(join(projectRoot, 'docs'), { recursive: true });
  await writeFile(join(projectRoot, 'docs', 'accepted.md'), 'Accepted candidate evidence.\n', 'utf8');
  await runCli(['import', 'docs', 'docs', '--placeholder', '--root', projectRoot]);

  const [candidate] = await readJsonl(join(projectRoot, '.mnema', 'inbox.jsonl'));
  await runCli(['review', 'accept', candidate.id, '--root', projectRoot, '--reviewer', 'human']);

  const events = await readJsonl(join(projectRoot, '.mnema', 'events.jsonl'));
  const inbox = await readJsonl(join(projectRoot, '.mnema', 'inbox.jsonl'));
  assert.equal(inbox.length, 0);
  assert.equal(events[0].id, candidate.id);
  assert.equal(events[0].status, 'accepted');
  assert.equal(events[0].review.state, 'reviewed');
  assert.equal(events[0].evidence[0].ref, candidate.evidence[0].ref);
});

test('review reject keeps rejected imports auditable but out of default search', async () => {
  const projectRoot = await tempProject();
  await writeLedger(projectRoot, []);
  await mkdir(join(projectRoot, 'docs'), { recursive: true });
  await writeFile(join(projectRoot, 'docs', 'reject.md'), 'Rejected import marker.\n', 'utf8');
  await runCli(['import', 'docs', 'docs', '--placeholder', '--root', projectRoot]);

  const [candidate] = await readJsonl(join(projectRoot, '.mnema', 'inbox.jsonl'));
  await runCli(['review', 'reject', candidate.id, '--root', projectRoot, '--reviewer', 'human']);

  const events = await readJsonl(join(projectRoot, '.mnema', 'events.jsonl'));
  assert.equal(events[0].status, 'rejected');

  const search = await runCli(['search', 'Rejected import marker', '--root', projectRoot]);
  assert.doesNotMatch(search.stdout, new RegExp(candidate.id));

  const boot = await runCli(['boot', '--root', projectRoot, '--task', 'Rejected import marker', '--include-candidates']);
  assert.doesNotMatch(boot.stdout, new RegExp(candidate.id));

  const tools = await runCli(['tool', 'find', 'reject', '--root', projectRoot, '--include-candidates']);
  assert.doesNotMatch(tools.stdout, new RegExp(candidate.id));

  const shown = JSON.parse((await runCli(['show', candidate.id, '--json', '--root', projectRoot])).stdout);
  assert.equal(shown.review.state, 'rejected');
  assert.deepEqual(shown.evidence, candidate.evidence);
  const listed = await runCli(['list', '--all', '--root', projectRoot]);
  assert.match(listed.stdout, new RegExp(`${candidate.id}\\trejected`));
});

test('review supersede promotes a candidate with its own type and updates the replaced record backlink', async () => {
  const projectRoot = await tempProject();
  await writeLedger(projectRoot, [memoryRecord()]);
  await mkdir(join(projectRoot, 'docs'), { recursive: true });
  await writeFile(join(projectRoot, 'docs', 'supersede.md'), 'Imported docs can supersede reviewed memory after review.\n', 'utf8');
  await runCli(['import', 'docs', 'docs', '--placeholder', '--root', projectRoot]);

  const [candidate] = await readJsonl(join(projectRoot, '.mnema', 'inbox.jsonl'));
  await runCli([
    'review',
    'supersede',
    candidate.id,
    '--supersedes',
    'mem_review_0001',
    '--root',
    projectRoot,
    '--reviewer',
    'human',
  ]);

  const events = await readJsonl(join(projectRoot, '.mnema', 'events.jsonl'));
  const target = events.find((record) => record.id === 'mem_review_0001');
  const promoted = events.find((record) => record.id === candidate.id);

  assert.equal(target.status, 'superseded');
  assert.deepEqual(target.superseded_by, [candidate.id]);
  assert.equal(promoted.type, candidate.type, 'supersede keeps the candidate type so the replacement guards like the original');
  assert.deepEqual(promoted.supersedes, ['mem_review_0001']);

  await runCli(['validate', '--root', projectRoot]);
});

async function importDocs(projectRoot, files) {
  await mkdir(join(projectRoot, 'docs'), { recursive: true });
  for (const [name, contents] of Object.entries(files)) {
    await writeFile(join(projectRoot, 'docs', name), contents, 'utf8');
  }
  await runCli(['import', 'docs', 'docs', '--placeholder', '--root', projectRoot]);
  return readJsonl(join(projectRoot, '.mnema', 'inbox.jsonl'));
}

test('review supersede never sets valid_until before the target valid_from', async () => {
  const projectRoot = await tempProject();
  await writeLedger(projectRoot, [memoryRecord({ valid_from: '2030-01-01T00:00:00Z' })]);
  const [candidate] = await importDocs(projectRoot, { 'future.md': 'Future-dated replacement.\n' });

  const result = await reviewCandidate(projectRoot, candidate.id, {
    action: 'supersede',
    supersedes: ['mem_review_0001'],
    now: new Date('2026-01-01T00:00:00Z'),
  });

  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  const events = await readJsonl(join(projectRoot, '.mnema', 'events.jsonl'));
  const target = events.find((record) => record.id === 'mem_review_0001');
  assert.equal(target.valid_until, '2030-01-01T00:00:00Z');
  await runCli(['validate', '--root', projectRoot]);
});

test('review accept and reject append to the ledger without rewriting existing lines', async () => {
  const projectRoot = await tempProject();
  await runCli(['init', '--root', projectRoot]);
  // Non-canonical spacing proves existing bytes are preserved, not re-serialized.
  const existingLine = JSON.stringify(memoryRecord()).replace('{"schema_version"', '{ "schema_version"');
  const eventsPath = join(projectRoot, '.mnema', 'events.jsonl');
  await writeFile(eventsPath, `${existingLine}\n`, 'utf8');

  const [first, second] = await importDocs(projectRoot, {
    'a.md': 'Accepted append marker.\n',
    'b.md': 'Rejected append marker.\n',
  });
  await runCli(['review', 'accept', first.id, '--root', projectRoot, '--reviewer', 'human']);
  await runCli(['review', 'reject', second.id, '--root', projectRoot, '--reviewer', 'human']);

  const contents = await readFile(eventsPath, 'utf8');
  assert.ok(contents.startsWith(`${existingLine}\n`));
  const events = await readJsonl(eventsPath);
  assert.deepEqual(events.map((record) => [record.id, record.status]), [
    ['mem_review_0001', 'accepted'],
    [first.id, 'accepted'],
    [second.id, 'rejected'],
  ]);
});

test('review supersede rewrites only the target backlink and keeps other lines byte-identical', async () => {
  const projectRoot = await tempProject();
  await runCli(['init', '--root', projectRoot]);
  const untouched = JSON.stringify(memoryRecord({ id: 'mem_review_0002', subject: 'other subject' }))
    .replace('{"schema_version"', '{ "schema_version"');
  const eventsPath = join(projectRoot, '.mnema', 'events.jsonl');
  await writeFile(eventsPath, `${JSON.stringify(memoryRecord())}\n${untouched}\n`, 'utf8');

  const [candidate] = await importDocs(projectRoot, { 'replace.md': 'Replacement decision.\n' });
  await runCli(['review', 'supersede', candidate.id, '--supersedes', 'mem_review_0001', '--root', projectRoot, '--reviewer', 'human']);

  const lines = (await readFile(eventsPath, 'utf8')).trim().split('\n');
  assert.equal(lines.length, 3);
  assert.equal(lines[1], untouched);
  const target = JSON.parse(lines[0]);
  const { status, valid_until: validUntil, superseded_by: supersededBy, ...rest } = target;
  const { status: _s, valid_until: _v, superseded_by: _b, ...original } = memoryRecord();
  assert.deepEqual(rest, original);
  assert.equal(status, 'superseded');
  assert.ok(validUntil);
  assert.deepEqual(supersededBy, [candidate.id]);
});

test('citation lock refuses to promote a candidate without evidence', async () => {
  const projectRoot = await tempProject();
  await writeLedger(projectRoot, []);
  const uncited = {
    ...memoryRecord({ id: 'mem_uncited_0001', status: 'candidate', evidence: [] }),
    review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
  };
  const inboxPath = join(projectRoot, '.mnema', 'inbox.jsonl');
  // Hand-written inbox line: the importer path already rejects uncited candidates.
  await writeFile(inboxPath, `${JSON.stringify(uncited)}\n`, 'utf8');

  for (const action of ['accept', 'supersede']) {
    const result = await reviewCandidate(projectRoot, uncited.id, { action, supersedes: ['mem_any_0001'] });
    assert.equal(result.ok, false);
    assert.equal(result.diagnostics[0].code, 'review.citation_lock');
  }

  await assert.rejects(
    runCli(['review', 'accept', uncited.id, '--root', projectRoot, '--reviewer', 'human']),
    /review\.citation_lock/,
  );
  assert.deepEqual(await readJsonl(join(projectRoot, '.mnema', 'events.jsonl')), []);
  assert.equal((await readJsonl(inboxPath)).length, 1);

  const validated = await runCli(['validate', '--root', projectRoot]);
  assert.match(validated.stdout, /valid \(0 record/);
});

test('review edit amends candidate fields, preserves evidence, and refuses evidence edits', async () => {
  const projectRoot = await tempProject();
  await writeLedger(projectRoot, []);
  const [candidate] = await importDocs(projectRoot, { 'edit.md': 'Loose imported wording.\n' });

  const edited = await runCli([
    'review', 'edit', candidate.id,
    '--type', 'decision',
    '--scope', 'project',
    '--statement', 'Imported docs stay candidates until reviewed.',
    '--tags', 'imported,docs,review',
    '--confidence', 'medium',
    '--root', projectRoot,
  ]);
  assert.match(edited.stdout, /evidence preserved/);

  const [record] = await readJsonl(join(projectRoot, '.mnema', 'inbox.jsonl'));
  assert.equal(record.type, 'decision');
  assert.equal(record.statement, 'Imported docs stay candidates until reviewed.');
  assert.deepEqual(record.tags, ['imported', 'docs', 'review']);
  assert.equal(record.status, 'candidate');
  assert.equal(record.review.state, 'unreviewed');
  assert.deepEqual(record.evidence, candidate.evidence);

  const evidenceEdit = await editCandidate(projectRoot, candidate.id, { evidence: [] });
  assert.equal(evidenceEdit.ok, false);
  assert.equal(evidenceEdit.diagnostics[0].code, 'review.edit_field');

  await assert.rejects(
    runCli(['review', 'edit', candidate.id, '--tags', 'Bad Tag', '--root', projectRoot]),
    /schema\.tag/,
  );

  await runCli(['review', 'accept', candidate.id, '--root', projectRoot, '--reviewer', 'human']);
  const [accepted] = await readJsonl(join(projectRoot, '.mnema', 'events.jsonl'));
  assert.equal(accepted.statement, 'Imported docs stay candidates until reviewed.');
  assert.deepEqual(accepted.evidence, candidate.evidence);
});

test('review merge unions evidence and keeps merged-away candidates auditable', async () => {
  const projectRoot = await tempProject();
  await writeLedger(projectRoot, []);
  const inbox = await importDocs(projectRoot, {
    'one.md': 'Cache rebuilds need the lock file.\n',
    'two.md': 'Cache rebuilds need the lock file.\n',
    'three.md': 'Unrelated candidate stays queued.\n',
  });
  const [one, three, two] = ['one.md', 'three.md', 'two.md']
    .map((name) => inbox.find((record) => record.evidence[0].ref === `docs/${name}`));

  await assert.rejects(runCli(['review', 'merge', one.id, '--root', projectRoot, '--reviewer', 'human']), /review\.merge_sources/);
  await assert.rejects(
    runCli(['review', 'merge', one.id, '--from', 'mem_missing_0001', '--root', projectRoot, '--reviewer', 'human']),
    /review\.missing_candidate/,
  );

  const merged = await runCli(['review', 'merge', one.id, '--from', two.id, '--root', projectRoot, '--reviewer', 'human']);
  assert.match(merged.stdout, /1 candidate record\(s\) remain/);

  const events = await readJsonl(join(projectRoot, '.mnema', 'events.jsonl'));
  const kept = events.find((record) => record.id === one.id);
  const mergedAway = events.find((record) => record.id === two.id);

  assert.equal(kept.status, 'accepted');
  assert.deepEqual(kept.evidence.map((evidence) => evidence.ref), ['docs/one.md', 'docs/two.md']);
  assert.deepEqual(kept.supersedes, [two.id]);
  assert.equal(mergedAway.status, 'superseded');
  assert.deepEqual(mergedAway.superseded_by, [one.id]);
  assert.deepEqual(mergedAway.evidence, two.evidence);
  assert.deepEqual((await readJsonl(join(projectRoot, '.mnema', 'inbox.jsonl'))).map((record) => record.id), [three.id]);

  await runCli(['validate', '--root', projectRoot]);
  const current = await runCli(['search', 'cache rebuilds lock', '--root', projectRoot]);
  assert.match(current.stdout, new RegExp(one.id));
  assert.doesNotMatch(current.stdout, new RegExp(two.id));
  const historical = await runCli(['search', 'cache rebuilds lock', '--root', projectRoot, '--historical']);
  assert.match(historical.stdout, new RegExp(two.id));
});

// ---------------------------------------------------------------------------
// Phase 34.5: who reviewed is always explicit

async function outcome(args, options) {
  return runCli(args, options).then((result) => ({ code: 0, ...result }), (error) => error);
}

test('CLI review decisions need an explicit reviewer unless a person is at the terminal', async () => {
  const projectRoot = await tempProject();
  await writeLedger(projectRoot, []);
  const [first, second, third] = await importDocs(projectRoot, {
    'one.md': 'Reviewer marker one.\n',
    'two.md': 'Reviewer marker two.\n',
    'three.md': 'Reviewer marker three.\n',
  });
  const events = () => readJsonl(join(projectRoot, '.mnema', 'events.jsonl'));
  const inbox = () => readJsonl(join(projectRoot, '.mnema', 'inbox.jsonl'));

  // No terminal and no --reviewer: refused with a diagnostic, nothing written.
  for (const action of ['accept', 'reject']) {
    const refused = await outcome(['review', action, first.id, '--root', projectRoot]);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /review\.reviewer_required/);
    assert.match(refused.stderr, /--reviewer agent\|human/);
  }
  const noMerge = await outcome(['review', 'merge', first.id, '--from', second.id, '--root', projectRoot]);
  assert.match(noMerge.stderr, /review\.reviewer_required/);
  assert.deepEqual(await events(), []);
  assert.equal((await inbox()).length, 3);

  // Reading the queue and editing wording need no reviewer.
  assert.equal((await outcome(['review', 'list', '--root', projectRoot])).code, 0);

  // A terminal (MNEMA_ASSUME_TTY, read only by this check) means a person: human.
  await runCli(['review', 'accept', first.id, '--root', projectRoot], { env: { MNEMA_ASSUME_TTY: '1' } });
  // An explicit reviewer is recorded as given.
  await runCli(['review', 'accept', second.id, '--root', projectRoot, '--reviewer', 'agent']);
  await runCli(['review', 'reject', third.id, '--root', projectRoot, '--reviewer', 'human']);
  const reviewers = Object.fromEntries((await events()).map((record) => [record.id, record.review.reviewed_by]));
  assert.deepEqual(reviewers, { [first.id]: 'human', [second.id]: 'agent', [third.id]: 'human' });

  const unknown = await outcome(['review', 'accept', first.id, '--root', projectRoot, '--reviewer', 'robot']);
  assert.equal(unknown.code, 1);
});

test('a headless reviewer cannot write through the CLI, and can still read', async () => {
  const projectRoot = await tempProject();
  await writeLedger(projectRoot, []);
  const [candidate] = await importDocs(projectRoot, { 'headless.md': 'Headless marker.\n' });
  const env = { MNEMA_HEADLESS_REVIEWER: '1' };
  const ledger = join(projectRoot, '.mnema', 'events.jsonl');
  const inboxPath = join(projectRoot, '.mnema', 'inbox.jsonl');
  const before = [await readFile(ledger, 'utf8'), await readFile(inboxPath, 'utf8')];

  for (const args of [
    ['review', 'accept', candidate.id, '--reviewer', 'agent'],
    ['review', 'reject', candidate.id, '--reviewer', 'human'],
    ['review', 'auto'],
    ['record', 'trap', '--subject', 'headless write', '--statement', 'A headless reviewer wrote this.', '--evidence', 'file:docs/headless.md'],
    ['append', '--file', join(projectRoot, 'nothing.jsonl')],
    ['close-session', '--summary', '-'],
  ]) {
    const refused = await outcome([...args, '--root', projectRoot], { env });
    assert.equal(refused.code, 1, args.join(' '));
    assert.match(refused.stderr, /review\.headless_refused/, args.join(' '));
  }
  assert.deepEqual([await readFile(ledger, 'utf8'), await readFile(inboxPath, 'utf8')], before, 'nothing was written');

  for (const args of [['review', 'list'], ['search', 'headless'], ['boot']]) {
    assert.equal((await outcome([...args, '--root', projectRoot], { env })).code, 0, `${args.join(' ')} is a read`);
  }
});

// ---------------------------------------------------------------------------
// Phase 34.8: correcting an accepted record (amend) and append --candidate

async function amendProject(extra = []) {
  const projectRoot = await tempProject();
  await writeLedger(projectRoot, [
    memoryRecord({ id: 'mem_amend_target', subject: 'amend target', statement: 'The widget limit is forty.' }),
    ...extra,
  ]);
  const events = () => readJsonl(join(projectRoot, '.mnema', 'events.jsonl'));
  const inbox = () => readJsonl(join(projectRoot, '.mnema', 'inbox.jsonl'));
  return { projectRoot, events, inbox };
}

test('amend replaces an accepted record with a reviewed successor in one step', async () => {
  const { projectRoot, events } = await amendProject();
  const result = await runCli([
    'amend', 'mem_amend_target', '--statement', 'The widget limit is sixty.',
    '--reason', 'the limit was raised', '--reviewer', 'human', '--root', projectRoot, '--json',
  ]);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.old, 'mem_amend_target');

  const ledger = await events();
  assert.equal(ledger.length, 2);
  const [old, successor] = ledger;
  assert.equal(payload.new, successor.id);
  assert.deepEqual(payload.record, successor);
  assert.equal(old.status, 'superseded');
  assert.deepEqual(old.superseded_by, [successor.id]);
  assert.equal(successor.status, 'accepted');
  assert.deepEqual(successor.supersedes, ['mem_amend_target']);
  assert.equal(successor.statement, 'The widget limit is sixty.');
  for (const field of ['type', 'scope', 'subject', 'tags', 'confidence']) assert.deepEqual(successor[field], old[field], field);
  assert.deepEqual(successor.evidence, old.evidence, 'evidence is kept without --evidence');
  assert.equal(successor.created_by, 'human');
  assert.equal(successor.review.state, 'reviewed');
  assert.equal(successor.review.reviewed_by, 'human');
  assert.equal(successor.review.reason, 'the limit was raised');

  await runCli(['validate', '--root', projectRoot]);
  const found = await runCli(['search', 'widget limit sixty', '--root', projectRoot]);
  assert.match(found.stdout, new RegExp(successor.id));
  assert.doesNotMatch(found.stdout, /mem_amend_target/);
  const plain = await runCli(['amend', successor.id, '--statement', 'The widget limit is eighty.', '--reviewer', 'agent', '--root', projectRoot]);
  assert.match(plain.stdout, new RegExp(`^Amended ${successor.id} → mem_amend_`));
});

test('amend with --evidence replaces the evidence, and chains when the successor is amended', async () => {
  const { projectRoot, events } = await amendProject();
  await mkdir(join(projectRoot, 'docs'), { recursive: true });
  await writeFile(join(projectRoot, 'docs', 'limits.md'), '# Limits\n\nThe widget\nlimit is sixty now.\n', 'utf8');
  await runCli([
    'amend', 'mem_amend_target', '--statement', 'The widget limit is sixty.',
    '--evidence', 'file:docs/limits.md:3-4', '--quote', 'limit is sixty', '--reviewer', 'agent', '--root', projectRoot,
  ]);
  const second = JSON.parse((await runCli([
    'amend', (await events())[1].id, '--subject', 'widget limit',
    '--reviewer', 'agent', '--root', projectRoot, '--json',
  ])).stdout);

  const ledger = await events();
  assert.equal(ledger.length, 3);
  assert.equal(ledger[1].evidence.length, 1);
  assert.deepEqual([ledger[1].evidence[0].kind, ledger[1].evidence[0].ref, ledger[1].evidence[0].quote], ['file', 'docs/limits.md:3-4', 'limit is sixty']);
  assert.deepEqual(ledger[2].evidence, ledger[1].evidence, 'a later amend without --evidence keeps the amended evidence');
  assert.equal(ledger[2].id, second.new);
  assert.equal(ledger[2].subject, 'widget limit');
  assert.deepEqual(ledger.map((record) => record.status), ['superseded', 'superseded', 'accepted']);
  assert.deepEqual(ledger[0].superseded_by, [ledger[1].id]);
  assert.deepEqual(ledger[1].superseded_by, [ledger[2].id]);
  assert.deepEqual(ledger[2].supersedes, [ledger[1].id]);
  await runCli(['validate', '--root', projectRoot]);

  // The old, superseded record now points at the head of the chain.
  const stale = await outcome(['amend', 'mem_amend_target', '--statement', 'Nope.', '--reviewer', 'agent', '--root', projectRoot]);
  assert.equal(stale.code, 1);
  assert.match(stale.stderr, /amend\.not_current/);
  assert.ok(stale.stderr.includes(ledger[2].id), 'names the current head');
});

test('amend refuses a record that is not a current accepted one, and writes nothing', async () => {
  const { projectRoot, events, inbox } = await amendProject([
    memoryRecord({ id: 'mem_amend_old', status: 'superseded', valid_until: iso('10'), superseded_by: ['mem_amend_new'] }),
    memoryRecord({ id: 'mem_amend_new', supersedes: ['mem_amend_old'], statement: 'The newer limit statement.' }),
    memoryRecord({ id: 'mem_amend_rejected', status: 'rejected', valid_until: iso('10'), review: { state: 'rejected', reviewed_by: 'human', reviewed_at: iso('10') } }),
  ]);
  await writeFile(join(projectRoot, '.mnema', 'inbox.jsonl'), `${JSON.stringify(memoryRecord({
    id: 'mem_amend_candidate', status: 'candidate', review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
  }))}\n`, 'utf8');
  const before = [await readFile(join(projectRoot, '.mnema', 'events.jsonl'), 'utf8'), await readFile(join(projectRoot, '.mnema', 'inbox.jsonl'), 'utf8')];

  const cases = [
    ['mem_amend_candidate', /amend\.not_accepted[^\n]*review edit/],
    ['mem_amend_old', /amend\.not_current[^\n]*mem_amend_new/],
    ['mem_amend_rejected', /amend\.not_current/],
    ['mem_amend_nowhere', /amend\.missing/],
  ];
  for (const [id, pattern] of cases) {
    const refused = await outcome(['amend', id, '--statement', 'Replacement.', '--reviewer', 'human', '--root', projectRoot]);
    assert.equal(refused.code, 1, id);
    assert.match(refused.stderr, pattern, id);
  }
  const empty = await outcome(['amend', 'mem_amend_target', '--reviewer', 'human', '--root', projectRoot]);
  assert.match(empty.stderr, /amend\.empty/);
  const longReason = await outcome(['amend', 'mem_amend_target', '--statement', 'x.', '--reason', 'two\nlines', '--reviewer', 'human', '--root', projectRoot]);
  assert.equal(longReason.code, 1);
  assert.deepEqual([await readFile(join(projectRoot, '.mnema', 'events.jsonl'), 'utf8'), await readFile(join(projectRoot, '.mnema', 'inbox.jsonl'), 'utf8')], before, 'nothing was written');
  assert.equal((await events()).length, 4);
  assert.equal((await inbox()).length, 1);
});

test('amend needs an explicit reviewer off a terminal and is refused in a headless reviewer', async () => {
  const { projectRoot, events } = await amendProject();
  const args = ['amend', 'mem_amend_target', '--statement', 'The widget limit is sixty.', '--root', projectRoot];

  const noReviewer = await outcome(args);
  assert.equal(noReviewer.code, 1);
  assert.match(noReviewer.stderr, /review\.reviewer_required/);

  const headless = await outcome([...args, '--reviewer', 'agent'], { env: { MNEMA_HEADLESS_REVIEWER: '1' } });
  assert.equal(headless.code, 1);
  assert.match(headless.stderr, /review\.headless_refused/);
  assert.equal((await events()).length, 1, 'nothing was written');

  // A terminal means a person.
  await runCli(args, { env: { MNEMA_ASSUME_TTY: '1' } });
  assert.equal((await events())[1].review.reviewed_by, 'human');
});

test('append --candidate puts records in the inbox as unreviewed candidates', async () => {
  const { projectRoot, events, inbox } = await amendProject();
  const proposed = memoryRecord({
    id: 'mem_proposed_candidate', statement: 'A proposed limit of ninety.',
    supersedes: ['mem_amend_target'], superseded_by: ['mem_nowhere'],
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: iso('10') },
  });
  const file = join(projectRoot, 'proposed.jsonl');
  await writeFile(file, `${JSON.stringify(proposed)}\n`, 'utf8');
  const eventsBefore = await readFile(join(projectRoot, '.mnema', 'events.jsonl'), 'utf8');

  const result = await runCli(['append', '--candidate', '--file', file, '--root', projectRoot]);
  assert.match(result.stdout, /Appended 1 candidate record\(s\) to .*inbox\.jsonl/);
  assert.equal(await readFile(join(projectRoot, '.mnema', 'events.jsonl'), 'utf8'), eventsBefore, 'the ledger is unchanged');
  const [candidate] = await inbox();
  assert.equal(candidate.id, 'mem_proposed_candidate');
  assert.equal(candidate.status, 'candidate', 'a supplied accepted status is downgraded');
  assert.deepEqual(candidate.review, { state: 'unreviewed', reviewed_by: null, reviewed_at: null });
  assert.deepEqual(candidate.superseded_by, []);
  assert.deepEqual(candidate.supersedes, ['mem_amend_target'], 'supersedes is kept');
  assert.equal((await events()).length, 1);

  // Without --candidate, append still writes the accepted ledger.
  const plain = join(projectRoot, 'plain.jsonl');
  await writeFile(plain, `${JSON.stringify(memoryRecord({ id: 'mem_plain_append', subject: 'plain append', statement: 'A plain append is accepted.' }))}\n`, 'utf8');
  await runCli(['append', '--file', plain, '--root', projectRoot]);
  assert.equal((await events()).at(-1).id, 'mem_plain_append');

  const headless = await outcome(['append', '--candidate', '--file', file, '--root', projectRoot], { env: { MNEMA_HEADLESS_REVIEWER: '1' } });
  assert.match(headless.stderr, /review\.headless_refused/);
});
