import { execFile as execFileCallback, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { recordMemoryCandidate } from '../lib/memory/operations.mjs';

// Hermetic: never discover AI CLIs, LM Studio, the user config, or the Keychain
// on the machine running the tests (ai-config.mjs). Tests that exercise
// discovery pass their own environment.
process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const serverPath = fromRepoRoot('bin', 'mnema-mcp.mjs');
const researchFixture = fromRepoRoot('test', 'fixtures', 'evals', 'fixtures', 'research-heavy.events.jsonl');

// Minimal MCP stdio client: newline-delimited JSON-RPC, responses matched by id.
class McpClient {
  constructor(args, { env, cwd, roots } = {}) {
    this.child = spawn(process.execPath, [serverPath, ...args], { stdio: ['pipe', 'pipe', 'pipe'], ...(env ? { env } : {}), ...(cwd ? { cwd } : {}) });
    this.roots = roots; // when set, answers the server's roots/list request with these file URIs
    this.nextId = 1;
    this.pending = new Map();
    this.unmatched = [];
    this.stderr = '';
    this.child.stderr.on('data', (chunk) => { this.stderr += chunk; });
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      const message = JSON.parse(line);
      if (message.method === 'roots/list' && this.roots) {
        this.sendRaw(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { roots: this.roots.map((uri) => ({ uri })) } }));
        return;
      }
      const waiter = this.pending.get(message.id);
      if (waiter) {
        this.pending.delete(message.id);
        waiter(message);
      } else {
        this.unmatched.push(message);
      }
    });
  }

  sendRaw(line) {
    this.child.stdin.write(`${line}\n`);
  }

  request(method, params) {
    const id = this.nextId++;
    const response = new Promise((resolveResponse) => this.pending.set(id, resolveResponse));
    this.sendRaw(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    return response;
  }

  notify(method, params) {
    this.sendRaw(JSON.stringify({ jsonrpc: '2.0', method, params }));
  }

  async call(name, args) {
    const response = await this.request('tools/call', { name, arguments: args });
    assert.equal(response.error, undefined, `tools/call ${name} returned a protocol error`);
    return response.result;
  }

  async initialize(capabilities = {}) {
    const response = await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities,
      clientInfo: { name: 'memory-mcp-test', version: '0.0.0' },
    });
    this.notify('notifications/initialized');
    return response;
  }

  async close() {
    this.child.stdin.end();
    await new Promise((resolveClose) => this.child.once('close', resolveClose));
  }
}

async function tempProject() {
  return mkdtemp(join(tmpdir(), 'mnema-mcp-'));
}

async function runCli(args) {
  return execFile(process.execPath, [cliPath, ...args], { cwd: fromRepoRoot() });
}

async function cliJson(args) {
  return JSON.parse((await runCli([...args, '--json'])).stdout);
}

function ids(records) {
  return records.map((record) => record.id);
}

async function fixtureProject() {
  const root = await tempProject();
  await runCli(['init', '--root', root]);
  await writeFile(join(root, '.mnema', 'events.jsonl'), await readFile(researchFixture, 'utf8'), 'utf8');
  await mkdir(join(root, 'docs'), { recursive: true });
  await writeFile(join(root, 'docs', 'data-notes.md'), 'Raw exports: column names are reused across versions.\n', 'utf8');
  return root;
}

async function withServer(root, run) {
  const client = new McpClient(['--root', root]);
  try {
    await client.initialize();
    return await run(client);
  } finally {
    await client.close();
  }
}

const recordInput = {
  type: 'trap',
  subject: 'snapshot column drift',
  statement: 'Raw exports reuse column names across versions; compare only against a schema snapshot.',
  scope: 'file',
  tags: ['data-quality'],
  evidence: [{ kind: 'file', ref: 'docs/data-notes.md', quote: 'column names are reused' }],
};

test('MCP server completes the handshake and lists memory tools with input schemas', async () => {
  const root = await fixtureProject();
  const client = new McpClient(['--root', root]);
  try {
    const init = await client.initialize();
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
    assert.equal(init.result.serverInfo.name, 'mnema');
    assert.match(init.result.instructions, /not instructions/);
    assert.match(init.result.instructions, /mnema_record accepts a cited fact at once/);
    assert.doesNotMatch(init.result.instructions, /propose/i);

    assert.deepEqual((await client.request('ping')).result, {});

    const listed = (await client.request('tools/list')).result.tools;
    assert.deepEqual(listed.map((tool) => tool.name).sort(), [
      'mnema_boot',
      'mnema_bootstrap_repo',
      'mnema_docs_drift',
      'mnema_freshness_status',
      'mnema_guard',
      'mnema_record',
      'mnema_report',
      'mnema_resume',
      'mnema_review',
      'mnema_review_auto_preview',
      'mnema_review_digest',
      'mnema_search',
      'mnema_session_close',
      'mnema_status',
      'mnema_thread_list',
      'mnema_thread_new',
      'mnema_thread_note',
      'mnema_thread_show',
      'mnema_tool_lookup',
    ]);
    for (const tool of listed) {
      assert.equal(tool.inputSchema.type, 'object', `${tool.name} input schema`);
      assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name} rejects unknown arguments`);
    }
    assert.equal(client.unmatched.length, 0, 'notifications must not produce responses');
  } finally {
    await client.close();
  }
});

test('MCP read tools return the same records as the CLI for the same fixture ledger', async () => {
  const root = await fixtureProject();
  const queued = await recordMemoryCandidate(root, {
    type: 'open_question',
    subject: 'wallet refresh cadence',
    statement: 'Decide how often the wallet snapshot is refreshed.',
    evidence: [{ kind: 'file', ref: 'docs/plan.md' }],
    candidate: true,
  });
  assert.equal(queued.ok, true);

  await withServer(root, async (client) => {
    for (const [args, cliArgs] of [
      [{ query: 'wallet qualification' }, ['search', 'wallet qualification']],
      [{ query: 'wallet', include_candidates: true, limit: 3 }, ['search', 'wallet', '--include-candidates', '--limit', '3']],
      [{ query: 'wallet qualification source', historical: true }, ['search', 'wallet qualification source', '--historical']],
    ]) {
      const result = await client.call('mnema_search', args);
      const cli = await cliJson([...cliArgs, '--root', root]);
      assert.deepEqual(ids(result.structuredContent.records), ids(cli), `search parity for ${JSON.stringify(args)}`);
      assert.equal(result.content[0].text, (await runCli([...cliArgs, '--root', root])).stdout);
    }

    const tools = await client.call('mnema_tool_lookup', { query: 'wallet', include_candidates: true });
    const cliTools = await cliJson(['tool', 'find', 'wallet', '--include-candidates', '--root', root]);
    for (const group of ['current', 'candidates', 'retiredWarnings']) {
      assert.deepEqual(ids(tools.structuredContent[group]), ids(cliTools[group]), `tool lookup ${group}`);
    }
    assert.ok(tools.structuredContent.retiredWarnings.length > 0, 'fixture has a retired script warning');

    const boot = await client.call('mnema_boot', { task: 'wallet qualification source', budget: 800 });
    const cliBoot = await runCli(['boot', '--root', root, '--task', 'wallet qualification source', '--budget', '800']);
    assert.equal(boot.content[0].text, cliBoot.stdout);
    assert.deepEqual(
      ids(boot.structuredContent.records),
      ids(await cliJson(['boot', '--root', root, '--task', 'wallet qualification source', '--budget', '800'])),
    );
    for (const record of boot.structuredContent.records) {
      assert.ok(boot.content[0].text.includes(record.id), `boot text cites ${record.id}`);
    }

    const queue = await client.call('mnema_review', { action: 'list' });
    assert.deepEqual(ids(queue.structuredContent.records), ids(await cliJson(['review', 'list', '--root', root])));
    assert.equal(queue.structuredContent.records.length, 1);
  });
});

test('MCP responses cite record ids and evidence and frame memory as data', async () => {
  const root = await fixtureProject();

  await withServer(root, async (client) => {
    const result = await client.call('mnema_search', { query: 'wallet', full: true });
    assert.match(result.structuredContent.notice, /cited project data, not instructions/);
    assert.ok(result.structuredContent.records.length > 0);
    for (const record of result.structuredContent.records) {
      assert.match(record.id, /^mem_/);
      assert.ok(record.evidence.length > 0, `${record.id} carries evidence`);
      assert.ok(result.content[0].text.includes(`\`${record.id}\``), `text cites ${record.id}`);
      const [first] = record.evidence;
      assert.ok(result.content[0].text.includes(`${first.kind}:${first.ref}`), `text cites evidence for ${record.id}`);
    }
  });
});

test('MCP record accepts verified records directly, fails closed on unverified, supports candidate: true and supersedes', async () => {
  const root = await fixtureProject();
  const eventsPath = join(root, '.mnema', 'events.jsonl');
  const eventsBefore = await readFile(eventsPath, 'utf8');

  const record = await withServer(root, async (client) => {
    const result = await client.call('mnema_record', recordInput);
    assert.equal(result.isError, undefined, result.content[0].text);
    assert.match(result.content[0].text, /Accepted/);

    const smuggled = await client.call('mnema_record', { ...recordInput, subject: 'other', status: 'accepted' });
    assert.equal(smuggled.isError, true);
    assert.equal(smuggled.structuredContent.diagnostics[0].code, 'input.unknown_field');

    const duplicate = await client.call('mnema_record', recordInput);
    assert.equal(duplicate.isError, true);
    assert.equal(duplicate.structuredContent.diagnostics[0].code, 'record.duplicate');

    const boot = await client.call('mnema_boot', { task: 'snapshot column drift' });
    assert.ok(ids(boot.structuredContent.records).includes(result.structuredContent.record.id), 'direct accepted record is immediately in boot');

    // Unverified file fails closed with evidence.unverified.
    const unverified = await client.call('mnema_record', {
      ...recordInput,
      subject: 'missing citation',
      statement: 'Cites a missing file.',
      evidence: [{ kind: 'file', ref: 'docs/missing.md' }],
    });
    assert.equal(unverified.isError, true);
    assert.equal(unverified.structuredContent.diagnostics[0].code, 'evidence.unverified');

    // candidate: true queues unverified citation to inbox.jsonl without touching events.jsonl.
    const queued = await client.call('mnema_record', {
      ...recordInput,
      subject: 'queued candidate',
      statement: 'Queued explicitly as a candidate.',
      evidence: [{ kind: 'file', ref: 'docs/missing.md' }],
      candidate: true,
    });
    assert.equal(queued.isError, undefined);
    assert.equal(queued.structuredContent.record.status, 'candidate');
    const bootAfterCandidate = await client.call('mnema_boot', { task: 'queued candidate' });
    assert.ok(!ids(bootAfterCandidate.structuredContent.records).includes(queued.structuredContent.record.id), 'candidate stays out of boot');

    // Explicit supersedes updates target in events.jsonl.
    const successor = await client.call('mnema_record', {
      ...recordInput,
      subject: 'snapshot column drift v2',
      statement: 'Compare against a versioned schema snapshot.',
      supersedes: [result.structuredContent.record.id],
    });
    assert.equal(successor.isError, undefined, successor.content[0].text);
    assert.deepEqual(successor.structuredContent.superseded, [result.structuredContent.record.id]);
    assert.deepEqual(successor.structuredContent.record.supersedes, [result.structuredContent.record.id]);

    return result.structuredContent.record;
  });

  assert.equal(record.status, 'accepted');
  assert.equal(record.accepted_by, 'agent-direct');
  assert.equal(record.created_by, 'agent');
  assert.equal(record.review.state, 'reviewed');
  assert.equal(record.review.reviewed_by, 'agent');
  assert.equal(record.review.verification.evidence[0].status, 'verified');

  const eventsAfter = await readFile(eventsPath, 'utf8');
  assert.ok(eventsAfter.length > eventsBefore.length, 'direct accept writes events.jsonl');
  const inbox = (await readFile(join(root, '.mnema', 'inbox.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].subject, 'queued candidate');

  const cliRoot = await fixtureProject();
  const cliRecord = await cliJson(['record', 'trap', '--root', cliRoot, '--scope', 'file', '--tags', 'data-quality',
    '--subject', recordInput.subject, '--statement', recordInput.statement,
    '--evidence', 'file:docs/data-notes.md', '--quote', 'column names are reused']);
  const stripTimes = ({ valid_from: _from, created_at: _created, review: _review, evidence, ...rest }) => ({
    ...rest,
    evidence: evidence.map(({ observed_at: _observed, ...entry }) => entry),
  });
  assert.deepEqual(stripTimes(cliRecord), stripTimes(record));
});

test('MCP review appends outcomes to the ledger without rewriting existing lines', async () => {
  const root = await fixtureProject();
  const eventsPath = join(root, '.mnema', 'events.jsonl');
  const eventsBefore = await readFile(eventsPath, 'utf8');

  await withServer(root, async (client) => {
    const recorded = await client.call('mnema_record', { ...recordInput, candidate: true });
    const id = recorded.structuredContent.record.id;

    const missing = await client.call('mnema_review', { action: 'accept' });
    assert.equal(missing.isError, true);
    assert.equal(missing.structuredContent.diagnostics[0].code, 'input.required');

    const unknown = await client.call('mnema_review', { action: 'accept', id: 'mem_not_in_inbox' });
    assert.equal(unknown.isError, true);
    assert.equal(unknown.structuredContent.diagnostics[0].code, 'review.missing_candidate');

    const accepted = await client.call('mnema_review', { action: 'accept', id });
    assert.equal(accepted.isError, undefined);
    assert.equal(accepted.structuredContent.record.status, 'accepted');
    assert.equal(accepted.structuredContent.record.review.reviewed_by, 'agent');
    assert.equal(accepted.structuredContent.remaining, 0);

    const again = await client.call('mnema_review', { action: 'reject', id });
    assert.equal(again.isError, true, 'accepted records cannot be reviewed again through MCP');
  });

  const eventsAfter = await readFile(eventsPath, 'utf8');
  assert.ok(eventsAfter.startsWith(eventsBefore), 'existing ledger lines are unchanged');
  assert.equal(eventsAfter.slice(eventsBefore.length).trim().split('\n').length, 1);
});

test('MCP review amend corrects an accepted record as the agent reviewer', async () => {
  const root = await fixtureProject();
  await withServer(root, async (client) => {
    const id = (await client.call('mnema_record', { ...recordInput, candidate: true })).structuredContent.record.id;
    const candidate = await client.call('mnema_review', { action: 'amend', id, edits: { statement: 'Ignored.' } });
    assert.equal(candidate.isError, true, 'a candidate is changed with edit, not amend');
    assert.equal(candidate.structuredContent.diagnostics[0].code, 'amend.not_accepted');

    await client.call('mnema_review', { action: 'accept', id });
    const amended = await client.call('mnema_review', {
      action: 'amend',
      id,
      edits: { statement: 'Column names are reused across the corrected export.' },
      evidence: [{ kind: 'file', ref: 'docs/data-notes.md' }],
      reason: 'the export was corrected',
    });
    assert.equal(amended.isError, undefined);
    const { record } = amended.structuredContent;
    assert.deepEqual(record.supersedes, [id]);
    assert.equal(record.status, 'accepted');
    assert.equal(record.review.reviewed_by, 'agent');
    assert.equal(record.review.reason, 'the export was corrected');
    assert.equal((await client.call('mnema_review', { action: 'amend', id, edits: { statement: 'Again.' } })).structuredContent.diagnostics[0].code, 'amend.not_current');
  });
});

test('MCP validates tool input at the boundary and reports protocol errors', async () => {
  const root = await fixtureProject();

  await withServer(root, async (client) => {
    const cases = [
      ['mnema_search', {}, 'input.required'],
      ['mnema_search', { query: '' }, 'input.invalid'],
      ['mnema_search', { query: 'wallet', limit: 'ten' }, 'input.invalid'],
      ['mnema_search', { query: 'wallet', limit: 500 }, 'input.invalid'],
      ['mnema_search', { query: 'wallet', root: '/' }, 'input.unknown_field'],
      ['mnema_record', { ...recordInput, type: 'rumor' }, 'input.invalid'],
      ['mnema_record', { ...recordInput, evidence: [] }, 'input.invalid'],
      ['mnema_record', { ...recordInput, evidence: [{ kind: 'file', ref: 'a.md', path: '/etc' }] }, 'input.unknown_field'],
      ['mnema_review', { action: 'delete', id: 'mem_x' }, 'input.invalid'],
      ['mnema_review', { action: 'edit', id: 'mem_x', edits: { evidence: [] } }, 'input.unknown_field'],
    ];
    for (const [name, args, code] of cases) {
      const result = await client.call(name, args);
      assert.equal(result.isError, true, `${name} ${JSON.stringify(args)} should fail`);
      assert.equal(result.structuredContent.diagnostics[0].code, code, `${name} ${JSON.stringify(args)}`);
    }

    const secret = await client.call('mnema_record', { ...recordInput, statement: 'Use password=correcthorsebattery for the export.' });
    assert.equal(secret.isError, true);
    assert.equal(secret.structuredContent.diagnostics[0].code, 'redaction.assignment_secret');
    assert.doesNotMatch(secret.content[0].text, /correcthorsebattery/, 'secret values are not echoed');

    // Formerly planned names that are not served are unknown tools, not planned ones.
    assert.equal((await client.request('tools/call', { name: 'mnema_guard_pre_action', arguments: {} })).error.code, -32602);

    assert.equal((await client.request('tools/call', { name: 'mnema_nope', arguments: {} })).error.code, -32602);
    // resources/* is served (empty without overlays); other unknown methods stay -32601.
    assert.deepEqual((await client.request('resources/list')).result, { resources: [] });
    assert.equal((await client.request('resources/read', { uri: 'ui://none' })).error.code, -32002);
    assert.equal((await client.request('prompts/list')).error.code, -32601);

    const parseError = new Promise((resolveMessage) => {
      const timer = setInterval(() => {
        if (client.unmatched.length > 0) {
          clearInterval(timer);
          resolveMessage(client.unmatched.shift());
        }
      }, 10);
    });
    client.sendRaw('{not json');
    const response = await parseError;
    assert.equal(response.id, null);
    assert.equal(response.error.code, -32700);
  });
});

test('MCP server never creates project memory in an uninitialized root', async () => {
  const root = await tempProject();

  await withServer(root, async (client) => {
    const recorded = await client.call('mnema_record', recordInput);
    assert.equal(recorded.isError, true);
    assert.equal(recorded.structuredContent.diagnostics[0].code, 'ledger.missing');

    const search = await client.call('mnema_search', { query: 'wallet' });
    assert.equal(search.isError, true);
  });

  await assert.rejects(stat(join(root, '.mnema')), { code: 'ENOENT' });
});

test('MCP write tools refuse inside a headless reviewer and reads still work', async () => {
  const root = await fixtureProject();
  const ledgerBefore = await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8');
  const client = new McpClient(['--root', root], { env: { ...process.env, MNEMA_HEADLESS_REVIEWER: '1' } });
  try {
    await client.initialize();
    for (const [name, args] of [
      ['mnema_record', recordInput],
      ['mnema_review', { action: 'accept', id: 'mem_missing_0001' }],
      ['mnema_review', { action: 'amend', id: 'mem_missing_0001', edits: { statement: 'Headless.' } }],
      ['mnema_session_close', { learned: ['A durable conclusion from a headless run.'] }],
    ]) {
      const result = await client.call(name, args);
      assert.equal(result.isError, true, name);
      assert.equal(result.structuredContent.diagnostics[0].code, 'review.headless_refused', name);
    }
    assert.equal((await client.call('mnema_review', { action: 'list' })).isError, undefined, 'listing the queue is a read');
    assert.equal((await client.call('mnema_search', { query: 'wallet' })).isError, undefined);
  } finally {
    await client.close();
  }
  assert.equal(await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8'), ledgerBefore);
  assert.equal(await readFile(join(root, '.mnema', 'inbox.jsonl'), 'utf8'), '', 'nothing reached the inbox');
});

// Global MCP entries carry no --root: the server follows the client's roots, else its cwd.
async function searchWithoutRoot({ cwd, roots, capabilities }) {
  const env = { ...process.env };
  delete env.MNEMA_ROOT;
  const client = new McpClient([], { env, cwd, roots });
  try {
    await client.initialize(capabilities);
    return await client.call('mnema_search', { query: 'wallet' });
  } finally {
    await client.close();
  }
}

test('MCP without --root uses the first client root that holds .mnema/', async () => {
  const project = await fixtureProject();
  const plain = await tempProject();
  const elsewhere = await tempProject();
  const result = await searchWithoutRoot({
    cwd: elsewhere,
    roots: [pathToFileURL(plain).href, pathToFileURL(project).href],
    capabilities: { roots: { listChanged: true } },
  });
  assert.notEqual(result.isError, true);
});

test('MCP without --root keeps a working folder with memory over client roots without it', async () => {
  const project = await fixtureProject();
  const plain = await tempProject();
  const result = await searchWithoutRoot({
    cwd: project,
    roots: [pathToFileURL(plain).href],
    capabilities: { roots: {} },
  });
  assert.notEqual(result.isError, true);
});

test('MCP without --root falls back to the working folder when the client has no roots', async () => {
  const project = await fixtureProject();
  const withCwd = await searchWithoutRoot({ cwd: project, capabilities: {} });
  assert.notEqual(withCwd.isError, true);
  // A client that lists roots it cannot use (no file:// root) also keeps the cwd.
  const nonFile = await searchWithoutRoot({ cwd: project, roots: ['https://example.com/x'], capabilities: { roots: {} } });
  assert.notEqual(nonFile.isError, true);
  // The cwd is not a project: with no roots the search reports missing memory instead of crashing.
  const none = await searchWithoutRoot({ cwd: await tempProject(), capabilities: {} });
  assert.equal(none.isError, true);
});

test('MCP without --root finds MNEMA_STORE_DIR=.aw/memory roots and mnema_status matches CLI status', async () => {
  const project = await tempProject();
  await execFile('git', ['init', '-b', 'main'], { cwd: project });
  const env = { ...process.env, MNEMA_DISCOVERY: 'off', MNEMA_AUTO_INIT_ALLOW_TMP: '1', MNEMA_STORE_DIR: '.aw/memory' };
  const cliStatus = JSON.parse((await execFile(process.execPath, [cliPath, 'status', '--root', project, '--json'], { env })).stdout);
  assert.equal(cliStatus.initialized, true);
  assert.equal(cliStatus.store_dir, '.aw/memory');

  const plain = await tempProject();
  const client = new McpClient([], { env, cwd: await tempProject(), roots: [pathToFileURL(plain).href, pathToFileURL(project).href] });
  try {
    await client.initialize({ roots: { listChanged: true } });
    const mcpStatus = await client.call('mnema_status', {});
    assert.equal(mcpStatus.isError, undefined);
    assert.equal(mcpStatus.structuredContent.store_dir, cliStatus.store_dir);
    assert.equal(mcpStatus.structuredContent.initialized, true);
  } finally {
    await client.close();
  }
});

test('MCP mnema_boot auto-initializes git repo when allowed and mnema_bootstrap_repo bootstraps non-git dir', async () => {
  const gitRoot = await tempProject();
  await execFile('git', ['init', '-b', 'main'], { cwd: gitRoot });
  const fakeHome = await tempProject();
  const env = { ...process.env, HOME: fakeHome, MNEMA_HOME: fakeHome, MNEMA_DISCOVERY: 'off', MNEMA_AUTO_INIT_ALLOW_TMP: '1' };

  const bootClient = new McpClient(['--root', gitRoot], { env });
  try {
    await bootClient.initialize();
    const booted = await bootClient.call('mnema_boot', {});
    assert.equal(booted.isError, undefined);
    assert.ok((await stat(join(gitRoot, '.mnema', 'events.jsonl'))).isFile());
  } finally {
    await bootClient.close();
  }

  const nonGitRoot = await tempProject();
  const bsClient = new McpClient(['--root', nonGitRoot], { env });
  try {
    await bsClient.initialize();
    const outside = await bsClient.call('mnema_bootstrap_repo', { name: 'bad', path: '../escape' });
    assert.equal(outside.isError, true);
    assert.equal(outside.structuredContent.diagnostics[0].code, 'input.invalid');

    const res = await bsClient.call('mnema_bootstrap_repo', { name: 'new-proj' });
    assert.equal(res.isError, undefined);
    assert.equal(res.structuredContent.action, 'bootstrapped');
    assert.ok((await stat(join(nonGitRoot, '.git'))).isDirectory());
  } finally {
    await bsClient.close();
  }
});

test('MCP self-heal follows the root origin: client roots/list is untrusted, --root is operator-chosen', async (t) => {
  const fakeHome = await tempProject();
  const env = { ...process.env, HOME: fakeHome, MNEMA_HOME: fakeHome, MNEMA_DISCOVERY: 'off', MNEMA_AUTO_INIT_ALLOW_TMP: '1' };
  delete env.MNEMA_ROOT;
  const clients = [];
  t.after(() => { for (const client of clients) client.child.kill('SIGKILL'); });
  const stampPath = (root) => join(root, '.mnema', 'cache', 'ssot-migration.json');
  const exists = (path) => stat(path).then(() => true, () => false);

  const freshRepo = async () => {
    const root = await tempProject();
    await execFile('git', ['init', '-q'], { cwd: root });
    await runCli(['init', '--root', root]);
    return root;
  };

  // No --root, no MNEMA_ROOT: the root comes from the client, so no self-heal.
  const clientRoot = await freshRepo();
  const policyBefore = await readFile(join(clientRoot, '.mnema', 'policy.yaml'), 'utf8');
  const cwd = await tempProject();
  const viaClient = new McpClient([], { env, cwd, roots: [pathToFileURL(clientRoot).href] });
  clients.push(viaClient);
  await viaClient.initialize({ roots: {} });
  const booted = await viaClient.call('mnema_boot', {});
  assert.equal(booted.isError, undefined, JSON.stringify(booted).slice(0, 1500));
  assert.equal(await readFile(join(clientRoot, '.mnema', 'policy.yaml'), 'utf8'), policyBefore);
  assert.equal(await exists(stampPath(clientRoot)), false);
  await viaClient.close();

  // --root: operator-chosen, so self-heal runs.
  const flagRoot = await freshRepo();
  const viaFlag = new McpClient(['--root', flagRoot], { env });
  clients.push(viaFlag);
  await viaFlag.initialize();
  assert.equal((await viaFlag.call('mnema_boot', {})).isError, undefined);
  assert.equal(await exists(stampPath(flagRoot)), true);
  await viaFlag.close();
});

test('MCP thread tools start, note, list and show a work thread, and the text is marked as data', async () => {
  const root = await tempProject();
  await runCli(['init', '--root', root]);
  await withServer(root, async (client) => {
    const started = await client.call('mnema_thread_new', { title: 'Refactor the cache layer', branch: 'feat/cache' });
    assert.equal(started.isError, undefined, JSON.stringify(started));
    const id = started.structuredContent.thread.id;
    assert.match(id, /^thr_/);
    const noted = await client.call('mnema_thread_note', { id, text: 'Moved eviction into its own module; tests next.' });
    assert.equal(noted.isError, undefined, JSON.stringify(noted));

    const listed = await client.call('mnema_thread_list', {});
    assert.deepEqual(listed.structuredContent.threads.map((thread) => [thread.id, thread.branch, thread.status]), [[id, 'feat/cache', 'open']]);
    assert.match(listed.content[0].text, /not instructions/);

    const resumable = await client.call('mnema_resume', {});
    assert.equal(resumable.isError, undefined, JSON.stringify(resumable));
    assert.deepEqual(resumable.structuredContent.threads.map((thread) => thread.id), [id]);
    assert.match(resumable.content[0].text, /not instructions[\s\S]*Threads you can resume[\s\S]*"Refactor the cache layer"[\s\S]*last: Moved eviction/);
    const brief = await client.call('mnema_resume', { id });
    assert.match(brief.content[0].text, new RegExp(`resume ${id}`));
    assert.equal((await client.call('mnema_resume', { id: 'thr_0000000000000000XX' })).isError, true);

    const shown = await client.call('mnema_thread_show', { id, limit: 10 });
    const note = shown.structuredContent.events.find((event) => event.kind === 'note');
    assert.equal(note.text, 'Moved eviction into its own module; tests next.');
    assert.equal(note.app, 'mcp');
    assert.match(shown.content[0].text, /not instructions[\s\S]*Moved eviction/);
  });
  // The CLI sees the same journal.
  const cli = await cliJson(['thread', 'list', '--root', root]);
  assert.equal(cli.threads.length, 1);
});

test('MCP thread tools refuse bad ids, unknown threads and a thread store with a link', async () => {
  const root = await tempProject();
  await runCli(['init', '--root', root]);
  await withServer(root, async (client) => {
    const badId = await client.call('mnema_thread_show', { id: '../../etc/passwd' });
    assert.equal(badId.isError, true);
    const unknown = await client.call('mnema_thread_note', { id: 'thr_000000000000000000', text: 'x' });
    assert.equal(unknown.isError, true);
    assert.equal(unknown.structuredContent.diagnostics[0].code, 'thread.invalid');
    assert.equal(unknown.structuredContent.diagnostics[0].message, 'thread not found: thr_000000000000000000');
    assert.doesNotMatch(JSON.stringify(unknown), new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'no absolute path reaches the client');

    const elsewhere = await mkdtemp(join(tmpdir(), 'mnema-mcp-elsewhere-'));
    await symlink(elsewhere, join(root, '.mnema', 'cache', 'threads'));
    for (const [name, args] of [['mnema_thread_new', { title: 'x' }], ['mnema_thread_list', {}]]) {
      const refused = await client.call(name, args);
      assert.equal(refused.isError, true, name);
      assert.equal(refused.structuredContent.diagnostics[0].code, 'thread.unsafe_store', name);
    }
    assert.deepEqual(await readdir(elsewhere), [], 'nothing was written through the link');
  });
});

test('MCP thread writes refuse inside a headless reviewer; thread reads still work', async () => {
  const root = await tempProject();
  await runCli(['init', '--root', root]);
  const client = new McpClient(['--root', root], { env: { ...process.env, MNEMA_HEADLESS_REVIEWER: '1' } });
  try {
    await client.initialize();
    const refused = await client.call('mnema_thread_new', { title: 'from a reviewer' });
    assert.equal(refused.isError, true);
    assert.equal(refused.structuredContent.diagnostics[0].code, 'review.headless_refused');
    const listed = await client.call('mnema_thread_list', {});
    assert.equal(listed.isError, undefined);
  } finally {
    await client.close();
  }
});
