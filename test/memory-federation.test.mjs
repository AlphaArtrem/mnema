import { execFile as execFileCallback, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import {
  extractRelativeMarkdownLinks,
  loadNeutralityPatterns,
  validateLessonDraft,
} from '../lib/memory/federation.mjs';

// Hermetic: never discover AI CLIs, LM Studio, the user config, or the Keychain
// on the machine running the tests (ai-config.mjs). Tests that exercise
// discovery pass their own environment.
process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const serverPath = fromRepoRoot('bin', 'mnema-mcp.mjs');

async function runCli(args, { stdin } = {}) {
  try {
    const promise = execFile(process.execPath, [cliPath, ...args], { cwd: fromRepoRoot() });
    if (stdin !== undefined) promise.child.stdin.end(stdin);
    const { stdout, stderr } = await promise;
    return { stdout, stderr, code: 0 };
  } catch (error) {
    if (typeof error.code !== 'number') throw error;
    return { stdout: error.stdout, stderr: error.stderr, code: error.code };
  }
}

async function json(args) {
  const result = await runCli([...args, '--json']);
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

const T = '2026-09-01T00:00:00Z';

function record(id, type, subject, statement, { status = 'accepted', evidence, tags = ['general'] } = {}) {
  return {
    schema_version: 'project-memory.event.v1',
    id,
    type,
    scope: 'project',
    subject,
    statement,
    status,
    valid_from: T,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: evidence ?? [{ kind: 'file', ref: 'docs/private/incident-notes.md', quote: 'retry storm hit the queue', observed_at: T }],
    confidence: 'high',
    review: status === 'candidate'
      ? { state: 'unreviewed', reviewed_by: null, reviewed_at: null }
      : { state: 'reviewed', reviewed_by: 'human', reviewed_at: T },
    tags,
    created_by: 'human',
    created_at: T,
  };
}

const LESSON = record('mem_fed_trap', 'trap', 'retry backoff cap', 'Unbounded retry loops against a rate-limited API amplify outages; cap retries and add jitter.', { tags: ['resilience'] });
const DECISION = record('mem_fed_decision', 'decision', 'queue choice', 'Use a durable queue for webhook fan-out.');
const OPERATOR = record('mem_fed_operator', 'operator_action', 'release approval', 'Only the owner publishes releases.');
const LEAKY = record('mem_fed_leaky', 'trap', 'worker host', 'The worker at jobs.corp-name.internal reads src/billing/ledger.ts and /Users/dev/keys; page ops@corp-name.io or 10.2.3.4 via https://status.corp-name.io/x before restarting.');
const LOCAL_ONLY = record('mem_fed_local', 'trap', 'local only fact', 'Staging refresh happens every Tuesday for this team only.');

async function project({ policy, records = [LESSON, DECISION, OPERATOR, LEAKY, LOCAL_ONLY] } = {}) {
  const base = await mkdtemp(join(tmpdir(), 'mnema-federation-'));
  const root = join(base, 'service');
  await mkdir(root);
  assert.equal((await runCli(['init', '--root', root])).code, 0);
  if (records.length > 0) {
    const appended = await runCli(['append', '--root', root], { stdin: JSON.stringify(records) });
    assert.equal(appended.code, 0, appended.stderr);
  }
  if (policy) await writeFile(join(root, '.mnema', 'policy.yaml'), `${JSON.stringify(policy, null, 2)}\n`, 'utf8');
  return { base, root, store: join(base, 'shared') };
}

function sharingPolicy(sharing = {}) {
  return { version: 1, sharing: { enabled: true, types: ['trap', 'decision'], project_label: 'service-a', store: '../shared', ...sharing } };
}

async function readJsonl(path) {
  try {
    return (await readFile(path, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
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

async function memoryBytes(root) {
  const dir = join(root, '.mnema');
  return {
    events: await readFile(join(dir, 'events.jsonl'), 'utf8'),
    inbox: await readFile(join(dir, 'inbox.jsonl'), 'utf8'),
  };
}

async function proposeAndAccept(root, id, extra = []) {
  const proposed = await json(['share', 'propose', id, '--root', root, ...extra]);
  const accepted = await runCli(['share', 'review', 'accept', proposed.record.id, '--root', root, '--reviewer', 'human']);
  assert.equal(accepted.code, 0, accepted.stderr);
  return proposed.record;
}

test('sharing is off by default: propose refuses and writes nothing', async () => {
  const { root, base } = await project();
  const before = await memoryBytes(root);

  const refused = await runCli(['share', 'propose', LESSON.id, '--root', root, '--store', join(base, 'shared')]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /share\.disabled sharing\.enabled: sharing is off for this project/);
  assert.equal(await exists(join(base, 'shared')), false, 'no shared store is created');

  // Enabled with no types still shares nothing.
  const noTypes = await project({ policy: sharingPolicy({ types: [] }) });
  const typeless = await runCli(['share', 'propose', LESSON.id, '--root', noTypes.root]);
  assert.equal(typeless.code, 1);
  assert.match(typeless.stderr, /share\.type_not_allowed [^\n]*not in sharing\.types \(empty\)/);
  assert.equal(await exists(noTypes.store), false);

  assert.deepEqual(await memoryBytes(root), before, 'project memory is untouched');
});

test('disallowed types, unshareable types, and non-current records are refused', async () => {
  const { root, store } = await project({ policy: sharingPolicy({ types: ['trap'] }) });

  const decision = await runCli(['share', 'propose', DECISION.id, '--root', root]);
  assert.equal(decision.code, 1);
  assert.match(decision.stderr, /share\.type_not_allowed mem_fed_decision: decision is not in sharing\.types \(trap\)/);

  const operator = await runCli(['share', 'propose', OPERATOR.id, '--root', root]);
  assert.match(operator.stderr, /share\.type_not_allowed [^\n]*operator_action records describe one project and are never shared/);

  // A candidate is not in the ledger yet; it must be reviewed first.
  const recorded = await runCli(['record', 'trap', '--root', root, '--subject', 'cache warmup', '--statement', 'Warm caches before load tests.', '--evidence', 'file:docs/perf.md', '--candidate']);
  assert.equal(recorded.code, 0, recorded.stderr);
  const candidateId = (await readJsonl(join(root, '.mnema', 'inbox.jsonl')))[0].id;
  const candidate = await runCli(['share', 'propose', candidateId, '--root', root]);
  assert.match(candidate.stderr, /share\.not_found [^\n]*only accepted records in events\.jsonl can be shared/);

  // A retired record is not current accepted memory.
  const retired = await project({ policy: sharingPolicy({ types: ['trap'] }), records: [record('mem_fed_retired', 'trap', 'old tool', 'Old tool is gone.', { status: 'retired' })] });
  const retiredResult = await runCli(['share', 'propose', 'mem_fed_retired', '--root', retired.root]);
  assert.match(retiredResult.stderr, /share\.not_current [^\n]*record is retired/);

  // A type that can never be shared is a policy error, not a silent no-op.
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify({ version: 1, sharing: { enabled: true, types: ['operator_action'] } }), 'utf8');
  const invalid = await runCli(['validate', '--root', root]);
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /policy\.enum [^\n]*sharing\.types\[0\]/);

  assert.equal(await exists(store), false, 'refusals never create the shared store');
});

test('secrets, neutrality violations, and project identifiers are refused with actionable diagnostics', async (t) => {
  const patternsFile = join(await mkdtemp(join(tmpdir(), 'mnema-patterns-')), 'patterns.json');
  const bannedWord = 'acmevendor';
  await writeFile(patternsFile, JSON.stringify({ patterns: [{ source: bannedWord, flags: 'i' }] }), 'utf8');
  const prevPatterns = process.env.MNEMA_NEUTRALITY_PATTERNS;
  process.env.MNEMA_NEUTRALITY_PATTERNS = patternsFile;
  t.after(() => {
    if (prevPatterns === undefined) delete process.env.MNEMA_NEUTRALITY_PATTERNS;
    else process.env.MNEMA_NEUTRALITY_PATTERNS = prevPatterns;
  });
  const records = [
    LEAKY,
    LESSON,
    record('mem_fed_neutral', 'trap', 'vendor sync', `The ${bannedWord} sync drops fields on retry.`),
  ];
  const { root, store } = await project({ policy: sharingPolicy({ private_terms: ['corp-name'] }), records });

  const leaky = await runCli(['share', 'propose', LEAKY.id, '--root', root]);
  assert.equal(leaky.code, 1);
  for (const code of ['share.hostname', 'share.project_path', 'share.absolute_path', 'share.email', 'share.ip_address', 'share.url', 'share.private_term']) {
    assert.match(leaky.stderr, new RegExp(`${code.replace('.', '\\.')} mem_shared_[a-z0-9]+\\.statement`), `${code} is reported`);
  }
  assert.match(leaky.stderr, /share\.project_path [^\n]*"src\/billing\/ledger\.ts"/, 'the offending token is named so it can be fixed');
  assert.match(leaky.stderr, /share\.refused share propose: nothing was written[^\n]*--statement/);

  // Project memory already refuses secrets, so the risk is in reworded text.
  const secret = await runCli(['share', 'propose', LESSON.id, '--root', root, '--statement', 'Rotate the token when leaked: token=abcd1234efgh5678']);
  assert.equal(secret.code, 1);
  assert.match(secret.stderr, /redaction\.assignment_secret /);
  assert.doesNotMatch(secret.stderr, /abcd1234efgh5678/, 'secret values are never echoed');

  const neutral = await runCli(['share', 'propose', 'mem_fed_neutral', '--root', root]);
  assert.equal(neutral.code, 1);
  assert.match(neutral.stderr, /share\.neutrality /);

  assert.equal(await exists(store), false, 'nothing reaches the shared store');

  // Neutral wording supplied by the proposer is checked again and accepted as a candidate.
  const reworded = await json(['share', 'propose', LEAKY.id, '--root', root,
    '--subject', 'restart ordering', '--statement', 'Drain background workers before restarting the service that owns their queue.', '--tags', 'operations']);
  assert.equal(reworded.record.status, 'candidate');
  assert.deepEqual(reworded.record.provenance.rewritten, ['subject', 'statement', 'tags']);
  assert.equal(reworded.record.provenance.source_statement_sha256, sha256(LEAKY.statement));
  assert.doesNotMatch(JSON.stringify(reworded.record), /corp-name|src\/billing|Users\/dev/);

  // Reworded text is checked too.
  const stillLeaky = await runCli(['share', 'propose', LEAKY.id, '--root', root, '--statement', 'See https://wiki.corp-name.io for the runbook.']);
  assert.equal(stillLeaky.code, 1);
  assert.match(stillLeaky.stderr, /share\.url /);
});

test('promotion yields shared candidates only, and lessons are accepted only after review', async () => {
  const { root, store } = await project({ policy: sharingPolicy() });

  const proposed = await json(['share', 'propose', LESSON.id, '--root', root]);
  assert.match(proposed.record.id, /^mem_shared_[a-z0-9]+$/);
  assert.equal(proposed.record.status, 'candidate');
  assert.equal(proposed.record.review.state, 'unreviewed');
  assert.deepEqual((await readJsonl(join(store, 'shared-inbox.jsonl'))).map((item) => item.id), [proposed.record.id]);
  assert.equal(await exists(join(store, 'shared-events.jsonl')), false, 'nothing is accepted by proposing');

  const before = await json(['search', 'retry', '--root', root, '--federated']);
  assert.deepEqual(before.federated.find((source) => source.source === 'shared').records, [], 'candidates are not searchable');
  const earlyExport = await json(['share', 'export', join(await mkdtemp(join(tmpdir(), 'mnema-drafts-')), 'out'), '--root', root]);
  assert.deepEqual(earlyExport.drafts, [], 'candidates are not exported');

  const duplicate = await runCli(['share', 'propose', LESSON.id, '--root', root]);
  assert.match(duplicate.stderr, /share\.duplicate /);

  const listed = await json(['share', 'review', 'list', '--root', root]);
  assert.deepEqual(listed.candidates.map((item) => item.id), [proposed.record.id]);
  assert.deepEqual(listed.accepted, []);

  const accepted = await runCli(['share', 'review', 'accept', proposed.record.id, '--root', root, '--reviewer', 'human']);
  assert.equal(accepted.code, 0, accepted.stderr);
  const ledger = await readJsonl(join(store, 'shared-events.jsonl'));
  assert.deepEqual(ledger.map((item) => [item.id, item.status, item.review.reviewed_by]), [[proposed.record.id, 'accepted', 'human']]);
  assert.deepEqual(await readJsonl(join(store, 'shared-inbox.jsonl')), []);

  // Rejected lessons stay auditable in the shared ledger but are never searched.
  const decision = await json(['share', 'propose', DECISION.id, '--root', root]);
  assert.equal((await runCli(['share', 'review', 'reject', decision.record.id, '--root', root])).code, 0);
  const rejected = (await readJsonl(join(store, 'shared-events.jsonl'))).find((item) => item.id === decision.record.id);
  assert.equal(rejected.status, 'rejected');
  const after = await json(['search', 'queue', '--root', root, '--federated']);
  assert.deepEqual(after.federated[0].records, []);

  // Review re-runs sanitization with the reviewer's private terms.
  const other = await json(['share', 'propose', LOCAL_ONLY.id, '--root', root, '--statement', 'Refresh staging data on a fixed weekly schedule.']);
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify(sharingPolicy({ private_terms: ['weekly'] })), 'utf8');
  const blocked = await runCli(['share', 'review', 'accept', other.record.id, '--root', root]);
  assert.equal(blocked.code, 1);
  assert.match(blocked.stderr, /share\.private_term [^\n]*"weekly"/);
  assert.match(blocked.stderr, /share\.refused [^\n]*share review reject/);

  const badAction = await runCli(['share', 'review', 'supersede', other.record.id, '--root', root]);
  assert.match(badAction.stderr, /share\.review_action /);
});

test('provenance is preserved and evidence refs are reduced to non-private form', async () => {
  const { root, store } = await project({ policy: sharingPolicy() });
  const lesson = await proposeAndAccept(root, LESSON.id);
  const [shared] = await readJsonl(join(store, 'shared-events.jsonl'));

  assert.equal(shared.scope, 'workspace');
  assert.equal(shared.type, LESSON.type);
  assert.equal(shared.statement, LESSON.statement);
  assert.deepEqual(shared.provenance, {
    format: 'mnema.shared.v1',
    source_project: 'service-a',
    source_project_hash: lesson.provenance.source_project_hash,
    source_id: LESSON.id,
    source_type: 'trap',
    source_reviewed_at: T,
    source_statement_sha256: sha256(LESSON.statement),
    evidence_count: 1,
    rewritten: [],
  });
  assert.match(shared.provenance.source_project_hash, /^[0-9a-f]{16}$/);
  const [evidence] = shared.evidence;
  const refHash = sha256(`file\u0000${LESSON.evidence[0].ref}`).slice(0, 12);
  assert.deepEqual(evidence, { kind: 'file', ref: `service-a:${LESSON.id}#${refHash}`, observed_at: T });
  assert.doesNotMatch(JSON.stringify(shared), /incident-notes|retry storm hit the queue/, 'original refs and quotes stay local');

  // Without a label, provenance uses a hash-derived one.
  const unlabeled = await project({ policy: sharingPolicy({ project_label: undefined }) });
  const proposed = await json(['share', 'propose', LESSON.id, '--root', unlabeled.root]);
  assert.match(proposed.record.provenance.source_project, /^project-[0-9a-f]{8}$/);
});

test('federated search is off by default and labeled by source when requested', async () => {
  const { root } = await project({ policy: sharingPolicy() });
  await proposeAndAccept(root, LESSON.id);

  const plain = await runCli(['search', 'retry', '--root', root]);
  assert.doesNotMatch(plain.stdout, /Federated|shared from project/);
  const plainJson = await json(['search', 'retry', '--root', root]);
  assert.ok(Array.isArray(plainJson), 'without --federated the JSON shape is unchanged');

  const federated = await runCli(['search', 'retry', '--root', root, '--federated']);
  assert.equal(federated.code, 0, federated.stderr);
  assert.match(federated.stdout, /## Federated Results/);
  assert.match(federated.stdout, /### Shared memory \(reviewed, sanitized lessons\)\n\n- `mem_shared_[a-z0-9]+` \[trap\/workspace\/accepted\] retry backoff cap: [^\n]*\[shared from project service-a, record mem_fed_trap\]/);

  const payload = await json(['search', 'retry', '--root', root, '--federated']);
  assert.equal(payload.records[0].id, LESSON.id, 'project results keep their own section');
  assert.ok(payload.records.every((item) => !item.id.startsWith('mem_shared_') && item.origin === undefined));
  assert.equal(payload.federated.length, 1);
  const [shared] = payload.federated;
  assert.equal(shared.source, 'shared');
  assert.equal(shared.status, 'ok');
  assert.deepEqual(shared.records[0].origin, { source: 'shared', project: 'service-a', source_id: LESSON.id });

  // Federated search never writes this project's cache or index for other sources.
  const cache = await readdir(join(root, '.mnema', 'cache'));
  assert.ok(!cache.some((name) => name.includes('shared')));
});

test('other projects are read only when the policy lists them', async () => {
  const { root, base } = await project({ policy: sharingPolicy() });
  const siblingRoot = join(base, 'sibling');
  await mkdir(join(siblingRoot, '.mnema'), { recursive: true });
  // A malformed ledger proves whether the sibling was read at all.
  await writeFile(join(siblingRoot, '.mnema', 'events.jsonl'), 'not json\n', 'utf8');

  const unlisted = await json(['search', 'retry', '--root', root, '--federated']);
  assert.deepEqual(unlisted.federated.map((source) => source.source), ['shared'], 'unlisted projects are never read');

  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify(sharingPolicy({ federated_projects: [{ name: 'sibling', root: '../sibling' }] })), 'utf8');
  const listed = await json(['search', 'retry', '--root', root, '--federated']);
  const sibling = listed.federated.find((source) => source.name === 'sibling');
  assert.deepEqual([sibling.status, sibling.codes], ['unavailable', ['ledger.malformed_jsonl']], 'a listed project is read; failures are reported, not fatal');
  assert.equal(listed.records[0].id, LESSON.id, 'project results are unaffected');

  // A valid sibling contributes only accepted, current records, labeled with its name.
  const siblingRecords = [
    record('mem_sib_trap', 'trap', 'retry budget', 'Retry budgets belong to the caller.'),
    record('mem_sib_candidate', 'trap', 'retry candidate', 'Unreviewed retry claim.', { status: 'candidate' }),
  ];
  await writeFile(join(siblingRoot, '.mnema', 'events.jsonl'), `${siblingRecords.map((item) => JSON.stringify(item)).join('\n')}\n`, 'utf8');
  await writeFile(join(siblingRoot, '.mnema', 'inbox.jsonl'), `${JSON.stringify(record('mem_sib_inbox', 'trap', 'retry inbox', 'Inbox retry claim.', { status: 'candidate' }))}\n`, 'utf8');
  const valid = await json(['search', 'retry', '--root', root, '--federated']);
  const siblingSource = valid.federated.find((source) => source.name === 'sibling');
  assert.equal(siblingSource.status, 'ok');
  assert.deepEqual(siblingSource.records.map((item) => [item.id, item.origin.project]), [['mem_sib_trap', 'sibling']]);

  // Listing the project itself is skipped rather than read twice.
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify(sharingPolicy({ federated_projects: [{ name: 'self', root: '.' }] })), 'utf8');
  const self = await json(['search', 'retry', '--root', root, '--federated']);
  assert.deepEqual(self.federated.find((source) => source.name === 'self').codes, ['share.project_is_self']);
});

test('shared lesson export drafts pass standalone validation and refuse overwrite', async () => {
  const { root } = await project({ policy: sharingPolicy() });
  await proposeAndAccept(root, LESSON.id);
  await proposeAndAccept(root, DECISION.id);

  const out = join(await mkdtemp(join(tmpdir(), 'mnema-drafts-')), 'drafts');
  const exported = await json(['share', 'export', out, '--root', root]);
  assert.equal(exported.drafts.length, 2);
  assert.deepEqual(exported.skipped, []);
  const written = (await readdir(out)).sort();
  assert.deepEqual(written, [...exported.drafts.map((draft) => draft.filename), 'registry-entries.json'].sort());

  const patterns = await loadNeutralityPatterns();
  const entries = JSON.parse(await readFile(join(out, 'registry-entries.json'), 'utf8'));
  for (const draft of exported.drafts) {
    const contents = await readFile(join(out, draft.filename), 'utf8');
    const entry = entries.find((item) => item.path.endsWith(draft.filename));
    assert.deepEqual(patterns.filter((pattern) => pattern.test(contents) || pattern.test(draft.filename)), []);
    assert.deepEqual(extractRelativeMarkdownLinks(contents), []);
    assert.deepEqual(validateLessonDraft({ contents, entry }, { patterns }), []);
    assert.match(contents, /^# Retry backoff cap|^# Queue choice/);
    assert.match(contents, /## Provenance\n\n- Shared lesson `mem_shared_[a-z0-9]+`[^\n]*\n- Source: project label `service-a`/);
  }

  const insideMem = await runCli(['share', 'export', join(root, '.mnema', 'drafts'), '--root', root]);
  assert.equal(insideMem.code, 1);
  assert.match(insideMem.stderr, /share\.export_location /);
  const again = await runCli(['share', 'export', out, '--root', root]);
  assert.match(again.stderr, /share\.export_exists /);
});

test('a project using sharing does not expose its local memory', async () => {
  const { root, store, base } = await project({ policy: sharingPolicy() });
  const before = await memoryBytes(root);
  await proposeAndAccept(root, LESSON.id);
  assert.deepEqual(await memoryBytes(root), before, 'propose and review never write project memory');

  // `.mnema-state` holds the store's write lock and recovery state (Phase 17).
  const storeFiles = (await readdir(store)).filter((name) => name !== '.mnema-state').sort();
  assert.deepEqual(storeFiles, ['shared-events.jsonl', 'shared-inbox.jsonl']);
  const sharedText = (await Promise.all(storeFiles.map((name) => readFile(join(store, name), 'utf8')))).join('\n');
  for (const local of [DECISION, OPERATOR, LEAKY, LOCAL_ONLY]) {
    assert.ok(!sharedText.includes(local.id) && !sharedText.includes(local.statement), `${local.id} stays local`);
  }
  assert.ok(!sharedText.includes(LESSON.evidence[0].ref));
  for (const item of await readJsonl(join(store, 'shared-events.jsonl'))) assert.match(item.id, /^mem_shared_/);

  // The project's transfer bundle is unchanged by sharing: no shared files, no extra records.
  const bundle = join(base, 'bundle');
  const exported = await json(['export', bundle, '--root', root]);
  assert.deepEqual(exported.manifest.files.map((file) => file.path), ['events.jsonl', 'inbox.jsonl', 'policy.yaml', 'schemas.lock.json']);
  assert.equal(exported.manifest.files.find((file) => file.path === 'events.jsonl').records, 5);

  // The shared store cannot be placed inside any .mnema directory.
  const inside = await runCli(['share', 'propose', DECISION.id, '--root', root, '--store', join(root, '.mnema', 'shared')]);
  assert.equal(inside.code, 1);
  assert.match(inside.stderr, /share\.store_location /);
});

test('the sharing policy section is validated strictly', async () => {
  const { root } = await project({
    policy: {
      version: 1,
      sharing: {
        enabled: 'yes',
        types: ['trap', 'trap'],
        project_label: 'Service A',
        private_terms: ['x'],
        federated_projects: [{ name: 'other' }, { name: 'other', root: '../b', path: '../c' }],
        typo: true,
      },
    },
  });
  const result = await runCli(['validate', '--root', root]);
  assert.equal(result.code, 1);
  for (const expected of [
    /policy\.unknown_field [^\n]*sharing\.typo/,
    /policy\.type [^\n]*sharing\.enabled/,
    /policy\.duplicate [^\n]*sharing\.types\[1\]/,
    /policy\.pattern [^\n]*sharing\.project_label/,
    /policy\.pattern [^\n]*sharing\.private_terms\[0\]/,
    /policy\.required [^\n]*sharing\.federated_projects\[0\]\.root/,
    /policy\.duplicate [^\n]*sharing\.federated_projects\[1\]\.name/,
    /policy\.unknown_field [^\n]*sharing\.federated_projects\[1\]\.path/,
  ]) assert.match(result.stderr, expected);
});

// Minimal MCP stdio client for the parity check.
async function callSearchTool(root, argsList) {
  const child = spawn(process.execPath, [serverPath, '--root', root], { stdio: ['pipe', 'pipe', 'pipe'] });
  const waiters = new Map();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    waiters.get(message.id)?.(message);
  });
  const request = (id, method, params) => new Promise((resolveResponse) => {
    waiters.set(id, resolveResponse);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  try {
    await request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'federation-test', version: '0' } });
    const tools = (await request(2, 'tools/list')).result.tools;
    const results = [];
    for (const [index, args] of argsList.entries()) {
      results.push((await request(index + 3, 'tools/call', { name: 'mnema_search', arguments: args })).result);
    }
    return { tools, results };
  } finally {
    child.stdin.end();
    await new Promise((resolveClose) => child.once('close', resolveClose));
  }
}

test('MCP federated search matches the CLI and sharing stays CLI-only', async () => {
  const { root } = await project({ policy: sharingPolicy() });
  await proposeAndAccept(root, LESSON.id);

  const { tools, results: [plain, federated] } = await callSearchTool(root, [
    { query: 'retry' },
    { query: 'retry', federated: true, full: true },
  ]);
  const search = tools.find((tool) => tool.name === 'mnema_search');
  assert.equal(search.inputSchema.properties.federated.type, 'boolean');
  assert.deepEqual(tools.filter((tool) => /share|export|federat/.test(tool.name)).map((tool) => tool.name), [], 'propose, review, and export are not MCP tools');

  assert.equal(plain.isError, undefined);
  assert.equal('federated' in plain.structuredContent, false, 'off unless requested');

  const cliText = await runCli(['search', 'retry', '--root', root, '--federated', '--full']);
  const cliJson = await json(['search', 'retry', '--root', root, '--federated']);
  assert.equal(federated.content[0].text, cliText.stdout);
  assert.deepEqual(federated.structuredContent.records, cliJson.records);
  assert.deepEqual(federated.structuredContent.federated, cliJson.federated);
});
