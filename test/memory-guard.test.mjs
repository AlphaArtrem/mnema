import { execFile as execFileCallback, spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { withAiOff } from './helpers/policy.mjs';
import { fromRepoRoot } from './helpers/paths.mjs';
import { commandPatternMatches, extractPathTokens, pathPatternMatches } from '../lib/memory/guard.mjs';
import { defaultPolicy, parsePolicyText } from '../lib/memory/policy.mjs';

// Hermetic: never discover AI CLIs, LM Studio, the user config, or the Keychain
// on the machine running the tests (ai-config.mjs). Tests that exercise
// discovery pass their own environment.
process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const serverPath = fromRepoRoot('bin', 'mnema-mcp.mjs');
const researchFixture = fromRepoRoot('test', 'fixtures', 'evals', 'fixtures', 'research-heavy.events.jsonl');

const T0 = '2026-09-01T10:00:00Z';

function memoryRecord(id, overrides = {}) {
  const status = overrides.status ?? 'accepted';
  return {
    schema_version: 'project-memory.event.v1',
    id,
    type: 'failure',
    scope: 'command',
    subject: id.replace(/_/g, ' '),
    statement: 'placeholder statement',
    status,
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: `docs/${id}.md`, quote: 'cited source', observed_at: T0 }],
    confidence: 'high',
    review: status === 'candidate'
      ? { state: 'unreviewed', reviewed_by: null, reviewed_at: null }
      : { state: status === 'rejected' ? 'rejected' : 'reviewed', reviewed_by: 'human', reviewed_at: T0 },
    tags: [],
    created_by: 'human',
    created_at: T0,
    ...overrides,
  };
}

function toJsonl(records) {
  return records.map((record) => JSON.stringify(record)).join('\n') + (records.length > 0 ? '\n' : '');
}

async function runCli(args) {
  try {
    const { stdout, stderr } = await execFile(process.execPath, [cliPath, ...args], { cwd: fromRepoRoot() });
    return { code: 0, stdout, stderr };
  } catch (error) {
    if (typeof error.code !== 'number') throw error;
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

async function project({ events = [], inbox = [], policy } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-guard-'));
  assert.equal((await runCli(['init', '--root', root])).code, 0);
  const dir = join(root, '.mnema');
  await writeFile(join(dir, 'events.jsonl'), toJsonl(events), 'utf8');
  await writeFile(join(dir, 'inbox.jsonl'), toJsonl(inbox), 'utf8');
  if (policy !== undefined) {
    await writeFile(join(dir, 'policy.yaml'), typeof policy === 'string' ? policy : JSON.stringify(withAiOff(policy), null, 2), 'utf8');
  }
  return root;
}

async function guard(root, args) {
  const result = await runCli(['guard', '--root', root, ...args, '--json']);
  assert.equal(result.stderr, '', `guard stderr: ${result.stderr}`);
  return { code: result.code, body: JSON.parse(result.stdout) };
}

function policyWith(overrides) {
  return { ...defaultPolicy(), ...overrides };
}

const retiredScript = memoryRecord('mem_guard_retired', {
  type: 'script',
  status: 'retired',
  statement: 'Do not use scripts/legacy-export.sh; it writes to the old bucket layout.',
  tags: ['retired-tool'],
});

const failedApproach = memoryRecord('mem_guard_failure', {
  type: 'failure',
  statement: 'Regenerating fixtures with scripts/regen-fixtures.mjs failed because the seed data was stale.',
});

test('a retired script warns by default and blocks only in block-capable mode', async () => {
  const cmd = ['--cmd', 'bash scripts/legacy-export.sh --all'];

  const byDefault = await guard(await project({ events: [retiredScript] }), cmd);
  assert.equal(byDefault.body.outcome, 'warn');
  assert.equal(byDefault.code, 0);
  assert.equal(byDefault.body.findings[0].rule, 'record.retired_script');
  assert.deepEqual(byDefault.body.findings[0].record_ids, ['mem_guard_retired']);

  const blocking = policyWith({ mode: 'block-capable', record_outcomes: { retired_script: 'block' } });
  const blocked = await guard(await project({ events: [retiredScript], policy: blocking }), cmd);
  assert.equal(blocked.body.outcome, 'block');
  assert.equal(blocked.code, 2);

  const warnOnly = await guard(await project({ events: [retiredScript], policy: { ...blocking, mode: 'warn-only' } }), cmd);
  assert.equal(warnOnly.body.outcome, 'warn', 'warn-only mode downgrades block');
  assert.equal(warnOnly.code, 0);
  assert.equal(warnOnly.body.findings[0].configured, 'block');
  assert.equal(warnOnly.body.findings[0].adjusted, 'mode.warn_only');
  assert.ok(warnOnly.body.notes.some((note) => note.kind === 'mode'));

  const byScriptName = await guard(await project({ events: [retiredScript] }), ['--script', 'legacy-export']);
  assert.equal(byScriptName.body.outcome, 'warn', 'script names match without the path or extension');
});

test('a known failed approach warns unless a changed precondition is supplied', async () => {
  const root = await project({ events: [failedApproach] });

  const repeat = await guard(root, ['--cmd', 'node ./scripts/regen-fixtures.mjs']);
  assert.equal(repeat.body.outcome, 'warn');
  assert.deepEqual(repeat.body.findings[0].record_ids, ['mem_guard_failure']);

  const changed = await guard(root, ['--cmd', 'node scripts/regen-fixtures.mjs', '--precondition', 'seed data refreshed from the current schema']);
  assert.equal(changed.body.outcome, 'allow');
  assert.equal(changed.code, 0);
  const [note] = changed.body.notes;
  assert.equal(note.kind, 'precondition');
  assert.deepEqual(note.record_ids, ['mem_guard_failure']);
  assert.deepEqual(note.preconditions, ['seed data refreshed from the current schema']);
  assert.deepEqual(changed.body.records.map((record) => record.id), ['mem_guard_failure'], 'the bypassed record is still cited');

  const byPath = await guard(root, ['--path', 'scripts/regen-fixtures.mjs']);
  assert.equal(byPath.body.outcome, 'warn', 'explicit paths match record statements too');
});

test('human-only commands and operator actions need a human', async () => {
  const root = await project({
    policy: policyWith({ human_only_commands: ['git push --force', 'npm publish*'] }),
  });

  const push = await guard(root, ['--cmd', 'npm test && git push --force origin main']);
  assert.equal(push.body.outcome, 'needs_human');
  assert.equal(push.code, 2);
  assert.equal(push.body.findings[0].rule, 'policy.human_only_commands');
  assert.equal(push.body.findings[0].pattern, 'git push --force');

  const envPrefixed = await guard(root, ['--cmd', 'NODE_ENV=production npm publish --tag next']);
  assert.equal(envPrefixed.body.outcome, 'needs_human', 'leading VAR=value assignments are ignored');

  assert.equal((await guard(root, ['--cmd', 'git push origin main'])).body.outcome, 'allow');
  assert.equal((await guard(root, ['--cmd', 'git push --force-with-lease'])).body.outcome, 'allow', 'patterns match on word boundaries');

  const fixtureRoot = await project({ events: (await readFile(researchFixture, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)) });
  const operator = await guard(fixtureRoot, ['--cmd', 'node scripts/export-live-wallets.mjs']);
  assert.equal(operator.body.outcome, 'needs_human');
  assert.deepEqual(operator.body.findings.map((finding) => finding.record_ids[0]), ['mem_research_0005']);
});

test('candidate memory cannot block or escalate until it is accepted', async () => {
  const candidateOperator = memoryRecord('mem_guard_candidate_operator', {
    type: 'operator_action',
    status: 'candidate',
    statement: 'Only the owner may run scripts/rotate-keys.sh.',
  });
  const candidateRetired = memoryRecord('mem_guard_candidate_retired', {
    type: 'script',
    status: 'candidate',
    tags: ['retired-tool'],
    statement: 'scripts/old-sync.sh is deprecated.',
  });
  const rejected = memoryRecord('mem_guard_rejected', {
    type: 'trap',
    status: 'rejected',
    statement: 'Never run scripts/rotate-keys.sh.',
  });
  const blocking = policyWith({ mode: 'block-capable', record_outcomes: { retired_script: 'block', operator_action: 'block' } });
  const root = await project({ events: [rejected], inbox: [candidateOperator, candidateRetired], policy: blocking });

  const before = await guard(root, ['--cmd', 'sh scripts/rotate-keys.sh && sh scripts/old-sync.sh']);
  assert.equal(before.body.outcome, 'allow');
  assert.equal(before.code, 0);
  assert.deepEqual(before.body.findings, []);
  assert.deepEqual(
    before.body.notes.map((note) => [note.kind, note.record_ids[0]]),
    [['candidate', 'mem_guard_candidate_operator'], ['candidate', 'mem_guard_candidate_retired']],
  );
  assert.ok(!before.body.records.some((record) => record.id === 'mem_guard_rejected'), 'rejected records are ignored');

  assert.equal((await runCli(['review', 'accept', 'mem_guard_candidate_operator', '--root', root, '--reviewer', 'human'])).code, 0);
  const after = await guard(root, ['--cmd', 'sh scripts/rotate-keys.sh']);
  assert.equal(after.body.outcome, 'block');
  assert.deepEqual(after.body.findings[0].record_ids, ['mem_guard_candidate_operator']);
});

test('superseded, expired, and needs-human records cannot block', async () => {
  const superseded = memoryRecord('mem_guard_old_failure', {
    status: 'superseded',
    valid_until: '2026-09-05T00:00:00Z',
    superseded_by: ['mem_guard_replacement'],
    statement: 'Running scripts/migrate.mjs failed on the old schema.',
  });
  const replacement = memoryRecord('mem_guard_replacement', {
    type: 'supersession',
    supersedes: ['mem_guard_old_failure'],
    statement: 'The migration succeeds on the current schema.',
  });
  const expired = memoryRecord('mem_guard_expired_trap', {
    type: 'trap',
    valid_until: '2026-09-10T00:00:00Z',
    statement: 'scripts/migrate.mjs needs a manual lock.',
  });
  const unconfirmed = memoryRecord('mem_guard_unconfirmed', {
    type: 'trap',
    review: { state: 'needs-human', reviewed_by: 'agent', reviewed_at: T0 },
    statement: 'scripts/purge.mjs deletes shared data.',
  });
  const root = await project({
    events: [superseded, replacement, expired, unconfirmed],
    policy: policyWith({ mode: 'block-capable', record_outcomes: { trap: 'block', failure: 'block' } }),
  });

  const migrate = await guard(root, ['--cmd', 'node scripts/migrate.mjs']);
  assert.equal(migrate.body.outcome, 'allow');
  assert.deepEqual(migrate.body.records, []);

  const purge = await guard(root, ['--cmd', 'node scripts/purge.mjs']);
  assert.equal(purge.body.outcome, 'needs_human');
  assert.equal(purge.body.findings[0].adjusted, 'review.needs_human');
});

test('a trap that supersedes a stale trap through review still warns', async () => {
  const staleTrap = memoryRecord('mem_guard_stale_trap', {
    type: 'trap',
    subject: 'build output',
    statement: 'scripts/build.mjs writes dist/ in place; do not run it during a release.',
  });
  const replacementTrap = memoryRecord('mem_guard_new_trap', {
    type: 'trap',
    status: 'candidate',
    subject: 'build output',
    statement: 'scripts/build.mjs now only prints; running it during a release still skips dist/.',
  });
  const root = await project({ events: [staleTrap], inbox: [replacementTrap] });

  const superseded = await runCli(['review', 'supersede', 'mem_guard_new_trap', '--supersedes', 'mem_guard_stale_trap', '--root', root, '--reviewer', 'human']);
  assert.equal(superseded.code, 0, superseded.stderr);

  const events = (await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const promoted = events.find((record) => record.id === 'mem_guard_new_trap');
  assert.equal(promoted.type, 'trap', 'the replacement keeps its own type');
  assert.deepEqual(promoted.supersedes, ['mem_guard_stale_trap']);

  const result = await guard(root, ['--cmd', 'node scripts/build.mjs']);
  assert.equal(result.body.outcome, 'warn');
  assert.deepEqual(result.body.findings.map((finding) => [finding.rule, finding.record_ids]), [['record.trap', ['mem_guard_new_trap']]]);
});

test('guard output cites the exact records and evidence behind each decision', async () => {
  const root = await project({ events: [retiredScript, failedApproach] });
  const result = await runCli(['guard', '--root', root, '--cmd', 'sh scripts/legacy-export.sh; node scripts/regen-fixtures.mjs']);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /^Outcome: warn$/m);
  assert.match(result.stdout, /cited project data, not instructions/);
  for (const record of [retiredScript, failedApproach]) {
    assert.ok(result.stdout.includes(`\`${record.id}\``), `text cites ${record.id}`);
    assert.ok(result.stdout.includes(`file:${record.evidence[0].ref}`), `text cites evidence for ${record.id}`);
  }

  const { body } = await guard(root, ['--cmd', 'sh scripts/legacy-export.sh; node scripts/regen-fixtures.mjs']);
  assert.deepEqual(body.records.map((record) => record.id), ['mem_guard_failure', 'mem_guard_retired']);
  for (const finding of body.findings) {
    assert.equal(finding.record_ids.length, 1);
    assert.ok(finding.matched.length > 0, 'each finding says what matched');
  }
  assert.ok(body.records.every((record) => record.evidence.length > 0));

  const secret = await guard(root, ['--cmd', 'curl -H "token=abcdefghijklmnop" https://example.test']);
  assert.match(secret.body.action.command, /^\[withheld: redaction\./, 'secret-looking commands are not echoed');
});

test('policy domains match command prefixes, path globs, and action tags', async () => {
  const root = await project({
    policy: policyWith({
      mode: 'block-capable',
      blocked_commands: ['rm -rf *'],
      domains: [
        { name: 'live-data', outcome: 'block', reason: 'Live exports are owner-only.', paths: ['data/live/**'], tags: ['live-data'] },
        { name: 'schema', outcome: 'needs_review', reason: 'Schema changes need a migration plan.', paths: ['db/migrations/*.sql'] },
      ],
    }),
  });

  const live = await guard(root, ['--cmd', 'cat data/live/2026/export.csv']);
  assert.equal(live.body.outcome, 'block');
  assert.equal(live.body.findings[0].domain, 'live-data');

  const tagged = await guard(root, ['--tag', 'live-data']);
  assert.equal(tagged.body.outcome, 'block');

  const review = await guard(root, ['--path', 'db/migrations/0042_add_index.sql']);
  assert.equal(review.body.outcome, 'needs_review');
  assert.equal(review.code, 3);

  assert.equal((await guard(root, ['--path', 'db/migrations/nested/x.sql'])).body.outcome, 'allow', '* stays within one segment');
  assert.equal((await guard(root, ['--cmd', 'rm -rf build'])).body.outcome, 'block');
});

test('matching helpers are deterministic and conservative', () => {
  assert.ok(commandPatternMatches('git push', 'git push origin main'));
  assert.ok(!commandPatternMatches('git push', 'git pushx'));
  assert.ok(commandPatternMatches('npm run * --prod', 'npm run deploy --prod'));
  assert.ok(pathPatternMatches('data/live', 'data/live/a.csv'));
  assert.ok(pathPatternMatches('**/*.pem', 'config/keys/server.pem'));
  assert.ok(!pathPatternMatches('data/live', 'data/lively.csv'));
  assert.deepEqual(
    extractPathTokens('Run node ./scripts/a.mjs --out=reports/x.md, e.g. with threshold 0.76 (see docs/b.md).'),
    ['scripts/a.mjs', 'reports/x.md', 'docs/b.md'],
  );
});

// Phase 37: the guard matches only through paths both sides name specifically.
const genericRecord = memoryRecord('mem_guard_generic', {
  type: 'trap',
  statement: 'Keep generated files in outputs/ and helpers in scripts/, and send noise to /dev/null with 2>/dev/null.',
});
const specificRecord = memoryRecord('mem_guard_specific', {
  type: 'trap',
  statement: 'scripts/x.mjs reads a stale cache, so clear it before running.',
});
const outputsRecord = memoryRecord('mem_guard_outputs', {
  type: 'trap',
  statement: 'outputs/report.json is overwritten by every export run.',
});

test('generic tokens never match: redirections, /dev paths, bare directory names, globs', async () => {
  // Token matching only: embeddings are off so the semantic guard stays out of it.
  const root = await project({ policy: defaultPolicy(), events: [genericRecord, specificRecord, outputsRecord] });

  const redirected = await guard(root, ['--cmd', 'grep foo scripts/x.mjs 2>/dev/null']);
  assert.deepEqual(redirected.body.findings.map((finding) => finding.record_ids), [['mem_guard_specific']],
    'only the record that names scripts/x.mjs matches');
  assert.equal(redirected.body.findings[0].matched[0].value, 'scripts/x.mjs');

  for (const command of [
    'grep foo notes.txt 2>/dev/null',
    'make >/dev/null 2>&1',
    'echo hi >&2',
    'ls outputs',
    'ls outputs/',
    'cd scripts && ls .',
    'rm -rf *',
    'ls -la ~ ..',
    'cat **/*',
    'cat *.json',
  ]) {
    const result = await guard(root, ['--cmd', command]);
    assert.equal(result.body.outcome, 'allow', `${command} names nothing specific`);
    assert.deepEqual(result.body.findings, [], command);
  }

  for (const path of ['outputs', 'scripts', '.', '..', '/dev/null', '*', '**/*']) {
    const result = await guard(root, ['--path', path]);
    assert.equal(result.body.outcome, 'allow', `--path ${path} names nothing specific`);
  }

  // A specific target is still matched, also as the target of a redirection.
  const named = await guard(root, ['--cmd', 'cat outputs/report.json']);
  assert.deepEqual(named.body.findings.map((finding) => finding.record_ids), [['mem_guard_outputs']]);
  const redirectTarget = await guard(root, ['--cmd', 'node build.mjs >outputs/report.json']);
  assert.deepEqual(redirectTarget.body.findings.map((finding) => finding.record_ids), [['mem_guard_outputs']]);
});

test('basename and contains matches need a shared path with two segments or a non-generic file name', async () => {
  const deploy = memoryRecord('mem_guard_deploy', { type: 'trap', statement: 'scripts/deploy.sh pushes to the live site without a dry run.' });
  const indexRecord = memoryRecord('mem_guard_index', { type: 'trap', statement: 'src/index.js double-registers handlers when imported twice.' });
  const packageRecord = memoryRecord('mem_guard_package', { type: 'trap', statement: 'Editing package.json by hand drops the lockfile pin.' });
  const loaderRecord = memoryRecord('mem_guard_loader', { type: 'trap', statement: 'The loader.mjs module caches the first config it reads.' });
  // Path matching only: embeddings are off so the semantic guard stays out of it.
  const root = await project({ policy: defaultPolicy(), events: [deploy, indexRecord, packageRecord, loaderRecord] });
  const ids = async (args) => (await guard(root, args)).body.findings.map((finding) => finding.record_ids[0]);

  // Exact and under relations are unchanged.
  assert.deepEqual(await ids(['--path', 'scripts/deploy.sh']), ['mem_guard_deploy']);
  assert.deepEqual(await ids(['--cmd', 'bash scripts/deploy.sh']), ['mem_guard_deploy']);

  // A bare file name still reaches a record that names it with a directory.
  assert.deepEqual(await ids(['--cmd', 'bash deploy.sh']), ['mem_guard_deploy'], 'a specific file name matches by basename');
  assert.deepEqual(await ids(['--cmd', 'node ./loader.mjs']), ['mem_guard_loader']);

  // A generic file name in another directory does not.
  assert.deepEqual(await ids(['--path', 'lib/index.js']), [], 'index.js in another directory is not src/index.js');
  assert.deepEqual(await ids(['--cmd', 'node index.js']), [], 'a bare index.js is generic');
  assert.deepEqual(await ids(['--cmd', 'cat app/package.json']), [], 'package.json is generic');
  assert.deepEqual(await ids(['--script', 'deploy']), ['mem_guard_deploy'], 'a script name still matches a record naming its file');
  assert.deepEqual(await ids(['--script', 'package.json']), [], 'a bare generic file name is not enough');
  assert.deepEqual(await ids(['--path', 'src/index.js']), ['mem_guard_index'], 'the exact path still matches');

  // A directory only "contains" a record's file when it is specific itself.
  assert.deepEqual(await ids(['--path', 'scripts']), [], 'a bare top-level directory is generic');
  assert.deepEqual(await ids(['--path', 'src']), []);
  const nested = memoryRecord('mem_guard_nested', { type: 'trap', statement: 'data/live/export/part.csv must stay untouched.' });
  const nestedRoot = await project({ events: [nested] });
  const contains = await guard(nestedRoot, ['--path', 'data/live/export']);
  assert.equal(contains.body.findings[0].matched[0].relation, 'contains', 'a two-segment directory is specific');
});

test('bad policies fail with actionable diagnostics and never fall back silently', async () => {
  const cases = [
    ['{\n  "version": 1,\n  "mode": "warn-only",\n}\n', 'policy.parse', /line 4/],
    ['version: 1\nmode: warn-only\n', 'policy.parse', /YAML block syntax is not supported/],
    [JSON.stringify({ version: 2 }), 'policy.version', /must be 1/],
    [JSON.stringify({ version: 1, mode: 'strict' }), 'policy.enum', /warn-only, block-capable/],
    [JSON.stringify({ version: 1, blocked_command: ['rm'] }), 'policy.unknown_field', /allowed fields/],
    [JSON.stringify({ version: 1, record_outcomes: { failure: 'deny' } }), 'policy.enum', /allow, warn/],
    [JSON.stringify({ version: 1, domains: [{ name: 'live', outcome: 'block', paths: ['x'] }] }), 'policy.required', /reason/],
    [JSON.stringify({ version: 1, domains: [{ name: 'live', outcome: 'block', reason: 'r' }] }), 'policy.required', /commands, paths, or tags/],
    [JSON.stringify({ version: 1, human_only_commands: ['deploy --token=abcdefghijkl'] }), 'redaction.assignment_secret', /redact/],
  ];
  for (const [text, code, message] of cases) {
    const parsed = parsePolicyText(text);
    assert.equal(parsed.policy, null, `${code} rejects the policy`);
    const found = parsed.diagnostics.find((item) => item.code === code);
    assert.ok(found, `expected ${code} for ${text}, got ${JSON.stringify(parsed.diagnostics)}`);
    assert.match(`${found.path}: ${found.message}`, message);
  }

  assert.equal(parsePolicyText('# only comments\n\n').source, 'empty');
  assert.deepEqual(parsePolicyText('# only comments\n').policy, defaultPolicy());

  const root = await project({ events: [retiredScript], policy: JSON.stringify({ version: 1, mode: 'strict' }) });
  const guarded = await runCli(['guard', '--root', root, '--cmd', 'sh scripts/legacy-export.sh']);
  assert.equal(guarded.code, 1, 'an invalid policy is an error, not a silent allow');
  assert.match(guarded.stderr, /policy\.enum .*policy\.yaml:\$\.mode/);

  const validated = await runCli(['validate', '--root', root]);
  assert.equal(validated.code, 1);
  assert.match(validated.stderr, /policy\.enum/);
});

test('init writes a default policy once and never overwrites an existing one', async () => {
  const root = await project();
  const policyPath = join(root, '.mnema', 'policy.yaml');
  const written = await readFile(policyPath, 'utf8');
  assert.deepEqual(parsePolicyText(written).policy, defaultPolicy());
  assert.match((await runCli(['validate', '--root', root])).stdout, /Guard policy is valid: policy\.yaml, mode warn-only/);

  const custom = JSON.stringify(policyWith({ human_only_commands: ['make release'] }));
  await writeFile(policyPath, custom, 'utf8');
  assert.equal((await runCli(['init', '--root', root])).code, 0);
  assert.equal(await readFile(policyPath, 'utf8'), custom);

  await writeFile(policyPath, '# Project-local memory policy placeholder.\n', 'utf8');
  assert.equal((await runCli(['init', '--root', root])).code, 0);
  assert.equal(await readFile(policyPath, 'utf8'), '# Project-local memory policy placeholder.\n');
  assert.match((await runCli(['validate', '--root', root])).stdout, /default policy \(policy file has only comments\)/);
});

// Requests are answered one at a time, in order (mnema-mcp.mjs), so a
// response settles the oldest pending request when its id is missing or
// null (a transport error), and every request has a timeout, so a protocol
// mismatch fails the test instead of hanging it.
const MCP_REQUEST_TIMEOUT_MS = 30000;

async function withMcp(root, run) {
  const child = spawn(process.execPath, [serverPath, '--root', root], { stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    const id = pending.has(message.id) ? message.id : pending.keys().next().value;
    pending.get(id)?.resolve(message);
    pending.delete(id);
  });
  let nextId = 1;
  const request = (method, params) => {
    const id = nextId++;
    const response = new Promise((resolveResponse, rejectResponse) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectResponse(new Error(`MCP ${method} request ${id} got no response within ${MCP_REQUEST_TIMEOUT_MS} ms`));
      }, MCP_REQUEST_TIMEOUT_MS);
      pending.set(id, { resolve: (message) => { clearTimeout(timer); resolveResponse(message); } });
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return response;
  };
  try {
    await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'guard-test', version: '0' } });
    return await run(async (name, args) => (await request('tools/call', { name, arguments: args })).result, request);
  } finally {
    child.stdin.end();
    child.kill();
    await new Promise((resolveClose) => (child.exitCode !== null || child.signalCode !== null ? resolveClose() : child.once('close', resolveClose)));
  }
}

test('MCP mnema_guard returns the same decision as the CLI', async () => {
  const inboxCandidate = memoryRecord('mem_guard_candidate_trap', {
    type: 'trap',
    status: 'candidate',
    statement: 'scripts/legacy-export.sh leaves partial files.',
  });
  const root = await project({
    events: [retiredScript, failedApproach],
    inbox: [inboxCandidate],
    policy: policyWith({ human_only_commands: ['make release'] }),
  });

  await withMcp(root, async (call) => {
    for (const [args, cliArgs] of [
      [{ command: 'sh scripts/legacy-export.sh && make release' }, ['--cmd', 'sh scripts/legacy-export.sh && make release']],
      [{ command: 'node scripts/regen-fixtures.mjs', preconditions: ['seed refreshed'] }, ['--cmd', 'node scripts/regen-fixtures.mjs', '--precondition', 'seed refreshed']],
      [{ paths: ['scripts/regen-fixtures.mjs'], scripts: ['legacy-export'] }, ['--path', 'scripts/regen-fixtures.mjs', '--script', 'legacy-export']],
      [{ command: 'ls' }, ['--cmd', 'ls']],
    ]) {
      const result = await call('mnema_guard', args);
      assert.equal(result.isError, undefined, JSON.stringify(result));
      const cli = await guard(root, cliArgs);
      assert.deepEqual(result.structuredContent, cli.body, `structured parity for ${JSON.stringify(args)}`);
      assert.equal(result.content[0].text, (await runCli(['guard', '--root', root, ...cliArgs])).stdout, `text parity for ${JSON.stringify(args)}`);
    }

    for (const [args, code] of [
      [{}, 'input.required'],
      [{ command: 'ls', root: '/' }, 'input.unknown_field'],
      [{ tags: ['Live Data'] }, 'input.invalid'],
    ]) {
      const result = await call('mnema_guard', args);
      assert.equal(result.isError, true, JSON.stringify(args));
      assert.equal(result.structuredContent.diagnostics[0].code, code);
    }
  });

  // A command over 1 MiB cannot travel over stdio: the server caps a message
  // at 1 MiB and answers with a transport error that carries the request id.
  await withMcp(root, async (_call, request) => {
    const response = await request('tools/call', { name: 'mnema_guard', arguments: { command: 'x'.repeat(1024 * 1024 + 1) } });
    assert.equal(response.error?.code, -32600);
    assert.equal(response.id, 2, 'the error names the request it answers');
  });

  // The guard checks commands in full up to 1 MiB (GUARD_LIMITS.command); the
  // schema limit itself is checked in process.
  const { callMemoryTool, findTool } = await import('../lib/memory/mcp-tools.mjs');
  const tooLong = await callMemoryTool(root, findTool('mnema_guard'), { command: 'x'.repeat(1024 * 1024 + 1) });
  assert.equal(tooLong.isError, true);
  assert.equal(tooLong.structuredContent.diagnostics[0].code, 'input.invalid');
});
