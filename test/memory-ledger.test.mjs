import { execFile as execFileCallback, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';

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
    id: 'mem_test_0001',
    type: 'decision',
    scope: 'project',
    subject: 'memory fixture format',
    statement: 'Project memory tests use JSONL records for append-only ledger checks.',
    status: 'accepted',
    valid_from: iso(),
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [
      {
        kind: 'test',
        ref: 'node --test scripts/memory-ledger.test.mjs',
        quote: 'append-only ledger checks',
        observed_at: iso(),
      },
    ],
    confidence: 'high',
    review: {
      state: 'reviewed',
      reviewed_by: 'agent',
      reviewed_at: iso(),
    },
    tags: ['project-memory', 'test'],
    created_by: 'agent',
    created_at: iso(),
    ...overrides,
  };
}

async function tempProject() {
  return mkdtemp(join(tmpdir(), 'mnema-'));
}

async function runCli(args, options = {}) {
  return execFile(process.execPath, [cliPath, ...args], {
    cwd: options.cwd ?? fromRepoRoot(),
    input: options.input,
  });
}

// Runs the CLI with text on stdin (execFile has no input option), returning
// the exit status and output instead of throwing.
function runCliWithInput(args, input) {
  return spawnSync(process.execPath, [cliPath, ...args], { cwd: fromRepoRoot(), input, encoding: 'utf8' });
}

async function writeJson(projectRoot, name, value) {
  const path = join(projectRoot, name);
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  return path;
}

async function assertCliFailure(args, pattern) {
  await assert.rejects(
    runCli(args),
    (error) => {
      assert.match(error.stderr, pattern);
      return true;
    },
  );
}

test('mnema init creates the local ledger layout without requiring existing memory', async () => {
  const projectRoot = await tempProject();
  const result = await runCli(['init', '--root', projectRoot]);

  assert.match(result.stdout, /Initialized project memory/);
  await stat(join(projectRoot, '.mnema', 'events.jsonl'));
  await stat(join(projectRoot, '.mnema', 'inbox.jsonl'));
  await stat(join(projectRoot, '.mnema', 'schemas.lock.json'));
  await stat(join(projectRoot, '.mnema', 'policy.yaml'));
  await stat(join(projectRoot, '.mnema', 'projections'));
  await stat(join(projectRoot, '.mnema', 'cache'));
});

test('mnema append writes valid records as JSONL and list/show can read accepted and candidate records', async () => {
  const projectRoot = await tempProject();
  const accepted = memoryRecord();
  const candidate = memoryRecord({
    id: 'mem_test_0002',
    status: 'candidate',
    review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
    created_at: iso('10'),
  });
  const inputPath = await writeJson(projectRoot, 'records.json', [accepted, candidate]);

  await runCli(['append', '--root', projectRoot, '--file', inputPath]);

  const ledger = await readFile(join(projectRoot, '.mnema', 'events.jsonl'), 'utf8');
  assert.equal(ledger.trim().split('\n').length, 2);
  assert.equal(JSON.parse(ledger.trim().split('\n')[0]).id, accepted.id);

  const listed = await runCli(['list', '--root', projectRoot]);
  assert.match(listed.stdout, /mem_test_0001\taccepted\tdecision\tproject\tmemory fixture format/);
  assert.match(listed.stdout, /mem_test_0002\tcandidate\tdecision\tproject\tmemory fixture format/);

  const shown = await runCli(['show', accepted.id, '--json', '--root', projectRoot]);
  assert.equal(JSON.parse(shown.stdout).id, accepted.id);
});

test('mnema append rejects invalid events without writing partial batches', async () => {
  const projectRoot = await tempProject();
  await runCli(['init', '--root', projectRoot]);
  const inputPath = await writeJson(projectRoot, 'invalid.json', [
    memoryRecord({ id: 'mem_test_0003' }),
    memoryRecord({ id: 'mem_test_0004', evidence: [] }),
  ]);

  await assertCliFailure(['append', '--root', projectRoot, '--file', inputPath], /schema\.evidence/);

  const ledger = await readFile(join(projectRoot, '.mnema', 'events.jsonl'), 'utf8');
  assert.equal(ledger, '');
});

test('mnema append rejects duplicate ids and supersession targets that are not already present', async () => {
  const projectRoot = await tempProject();
  const firstPath = await writeJson(projectRoot, 'first.json', memoryRecord());
  await runCli(['append', '--root', projectRoot, '--file', firstPath]);

  const duplicatePath = await writeJson(projectRoot, 'duplicate.json', memoryRecord());
  await assertCliFailure(['append', '--root', projectRoot, '--file', duplicatePath], /ledger\.duplicate_id/);

  const missingSupersessionPath = await writeJson(
    projectRoot,
    'missing-supersession.json',
    memoryRecord({ id: 'mem_test_0005', supersedes: ['mem_missing_0001'] }),
  );
  await assertCliFailure(
    ['append', '--root', projectRoot, '--file', missingSupersessionPath],
    /ledger\.supersession_missing/,
  );
});

test('mnema append refuses to extend an invalid existing ledger', async () => {
  const projectRoot = await tempProject();
  await runCli(['init', '--root', projectRoot]);
  await writeFile(
    join(projectRoot, '.mnema', 'events.jsonl'),
    `${JSON.stringify(memoryRecord({ schema_version: 'project-memory.event.v0' }))}\n`,
    'utf8',
  );

  const inputPath = await writeJson(projectRoot, 'valid.json', memoryRecord({ id: 'mem_test_0009' }));
  await assertCliFailure(['append', '--root', projectRoot, '--file', inputPath], /schema\.version/);
});

test('mnema validate reports malformed JSONL, unsupported schema versions, and duplicate ids', async () => {
  const projectRoot = await tempProject();
  await runCli(['init', '--root', projectRoot]);

  const ledgerPath = join(projectRoot, '.mnema', 'events.jsonl');
  await writeFile(
    ledgerPath,
    [
      JSON.stringify(memoryRecord()),
      '{"schema_version":',
      JSON.stringify(memoryRecord({ schema_version: 'project-memory.event.v0' })),
    ].join('\n'),
    'utf8',
  );

  await assertCliFailure(['validate', '--root', projectRoot], /ledger\.malformed_jsonl/);

  await writeFile(
    ledgerPath,
    [
      JSON.stringify(memoryRecord()),
      JSON.stringify(memoryRecord({ schema_version: 'project-memory.event.v0' })),
    ].join('\n'),
    'utf8',
  );

  await assertCliFailure(['validate', '--root', projectRoot], /schema\.version[\s\S]*ledger\.duplicate_id/);
});

test('mnema validate enforces bidirectional supersession consistency for the ledger', async () => {
  const projectRoot = await tempProject();
  await runCli(['init', '--root', projectRoot]);

  await writeFile(
    join(projectRoot, '.mnema', 'events.jsonl'),
    [
      JSON.stringify(memoryRecord({ id: 'mem_test_0006' })),
      JSON.stringify(memoryRecord({
        id: 'mem_test_0007',
        type: 'supersession',
        subject: 'memory fixture format',
        statement: 'Project memory tests keep supersession links explicit on both records.',
        supersedes: ['mem_test_0006'],
        created_at: iso('10'),
      })),
    ].join('\n'),
    'utf8',
  );

  await assertCliFailure(['validate', '--root', projectRoot], /ledger\.supersession_link/);
});

test('mnema append rejects obvious secrets before they enter the ledger', async () => {
  const projectRoot = await tempProject();
  const fakeSecret = ['sk-proj', 'a'.repeat(32)].join('-');
  const inputPath = await writeJson(
    projectRoot,
    'secret.json',
    memoryRecord({
      id: 'mem_test_0008',
      statement: `The test token is ${fakeSecret}.`,
    }),
  );

  await assertCliFailure(['append', '--root', projectRoot, '--file', inputPath], /redaction\.openai_key/);

  const ledger = await readFile(join(projectRoot, '.mnema', 'events.jsonl'), 'utf8');
  assert.equal(ledger, '');
});

function jsonl(...records) {
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

test('mnema validate --file accepts a multi-line JSONL file', async () => {
  const projectRoot = await tempProject();
  const inputPath = join(projectRoot, 'records.jsonl');
  await writeFile(inputPath, jsonl(memoryRecord(), memoryRecord({ id: 'mem_test_0002', created_at: iso('10') })), 'utf8');

  const result = await runCli(['validate', '--root', projectRoot, '--file', inputPath]);

  assert.match(result.stdout, /\(2 record\(s\)\)/);
});

test('mnema validate --stdin reads JSONL, a JSON object, and a JSON array from stdin', async () => {
  const projectRoot = await tempProject();
  const second = memoryRecord({ id: 'mem_test_0002', created_at: iso('10') });
  const inputs = [
    [jsonl(memoryRecord(), second), 2],
    [`${JSON.stringify(memoryRecord(), null, 2)}\n`, 1],
    [JSON.stringify([memoryRecord(), second]), 2],
  ];

  for (const [input, count] of inputs) {
    const result = runCliWithInput(['validate', '--root', projectRoot, '--stdin'], input);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`\\(${count} record\\(s\\)\\)`));
  }
});

test('mnema validate names the line of a bad JSONL line and does not print usage', async () => {
  const projectRoot = await tempProject();
  const inputPath = join(projectRoot, 'bad.jsonl');
  const contents = `${JSON.stringify(memoryRecord())}\n\n{"schema_version":\n${JSON.stringify(memoryRecord({ id: 'mem_test_0002' }))}\n`;
  await writeFile(inputPath, contents, 'utf8');

  await assert.rejects(runCli(['validate', '--root', projectRoot, '--file', inputPath]), (error) => {
    assert.notEqual(error.code, 0);
    assert.match(error.stderr, /ledger\.malformed_jsonl [^\n]*bad\.jsonl:3\b/);
    assert.doesNotMatch(error.stderr, /Usage:/);
    return true;
  });

  const piped = runCliWithInput(['validate', '--root', projectRoot, '--stdin'], contents);
  assert.notEqual(piped.status, 0);
  assert.match(piped.stderr, /ledger\.malformed_jsonl stdin:3\b/);
  assert.doesNotMatch(piped.stderr, /Usage:/);
});

test('mnema validate --file still accepts a pretty-printed object and a JSON array', async () => {
  const projectRoot = await tempProject();
  const objectPath = await writeJson(projectRoot, 'object.json', memoryRecord());
  const arrayPath = await writeJson(projectRoot, 'array.json', [memoryRecord(), memoryRecord({ id: 'mem_test_0002' })]);

  assert.match((await runCli(['validate', '--root', projectRoot, '--file', objectPath])).stdout, /\(1 record\(s\)\)/);
  assert.match((await runCli(['validate', '--root', projectRoot, '--file', arrayPath])).stdout, /\(2 record\(s\)\)/);
});

test('mnema validate --file resolves supersedes against the project ledger without writing it', async () => {
  const projectRoot = await tempProject();
  const firstPath = await writeJson(projectRoot, 'first.json', memoryRecord());
  await runCli(['append', '--root', projectRoot, '--file', firstPath]);
  const ledgerPath = join(projectRoot, '.mnema', 'events.jsonl');
  const ledgerBefore = await readFile(ledgerPath, 'utf8');

  const superseding = memoryRecord({
    id: 'mem_test_0002',
    type: 'supersession',
    statement: 'Project memory tests replace the first fixture format statement.',
    supersedes: ['mem_test_0001'],
    created_at: iso('10'),
  });
  const validPath = await writeJson(projectRoot, 'supersedes-existing.json', superseding);
  const result = await runCli(['validate', '--root', projectRoot, '--file', validPath]);
  assert.match(result.stdout, /\(1 record\(s\)\)/);

  const missingPath = await writeJson(projectRoot, 'supersedes-missing.json', { ...superseding, supersedes: ['mem_missing_0001'] });
  await assertCliFailure(['validate', '--root', projectRoot, '--file', missingPath], /ledger\.supersession_missing/);

  // A file record with a ledger record's id replaces it, so a full copy of the
  // ledger and an edited ledger record both validate; ids repeated inside the
  // file still fail.
  const copyPath = join(projectRoot, 'ledger-copy.jsonl');
  await writeFile(copyPath, ledgerBefore, 'utf8');
  assert.match((await runCli(['validate', '--root', projectRoot, '--file', copyPath])).stdout, /\(1 record\(s\)\)/);

  const editedPath = await writeJson(projectRoot, 'edited.json', memoryRecord({ statement: 'An edited statement for the first fixture record.' }));
  assert.match((await runCli(['validate', '--root', projectRoot, '--file', editedPath])).stdout, /\(1 record\(s\)\)/);

  const repeatedPath = join(projectRoot, 'repeated.jsonl');
  await writeFile(repeatedPath, jsonl(memoryRecord(), memoryRecord()), 'utf8');
  await assertCliFailure(['validate', '--root', projectRoot, '--file', repeatedPath], /ledger\.duplicate_id/);

  assert.equal(await readFile(ledgerPath, 'utf8'), ledgerBefore);
});

test('mnema validate --file keeps links between records of the same file consistent', async () => {
  const projectRoot = await tempProject();
  const older = memoryRecord({ status: 'superseded', superseded_by: ['mem_test_0002'] });
  const newer = memoryRecord({ id: 'mem_test_0002', type: 'supersession', supersedes: ['mem_test_0001'], created_at: iso('10') });

  const consistentPath = join(projectRoot, 'consistent.jsonl');
  await writeFile(consistentPath, jsonl(older, newer), 'utf8');
  await runCli(['validate', '--root', projectRoot, '--file', consistentPath]);

  const oneSidedPath = join(projectRoot, 'one-sided.jsonl');
  await writeFile(oneSidedPath, jsonl(memoryRecord(), newer), 'utf8');
  await assertCliFailure(['validate', '--root', projectRoot, '--file', oneSidedPath], /ledger\.supersession_link/);
});
