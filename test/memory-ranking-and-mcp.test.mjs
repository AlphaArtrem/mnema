// What search, boot, the session card and the MCP server show, and where from.
import { execFile as execFileCallback } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBootCard, BOOT_CARD_CHARS } from '../lib/memory/boot-card.mjs';
import { loadBootCardInputs } from '../lib/memory/boot-card-data.mjs';
import { searchFederatedSources } from '../lib/memory/federation.mjs';
import { rankLexical } from '../lib/memory/lexical.mjs';
import { createMcpHandler } from '../lib/memory/mcp-protocol.mjs';
import { callMemoryTool, findTool } from '../lib/memory/mcp-tools.mjs';
import { bootMemory } from '../lib/memory/operations.mjs';
import { compactRecordLine, currencyPrecedence } from '../lib/memory/projections.mjs';
import { queryIntent } from '../lib/memory/query-intent.mjs';
import { SSOT_MIGRATION_FILENAME } from '../lib/memory/ssot-migration.mjs';
import { initMemoryProject, memoryPaths } from '../lib/memory/store.mjs';

const execFile = promisify(execFileCallback);
const NOW = '2026-09-01T00:00:00Z';

function record(id, extra = {}) {
  return {
    schema_version: 'project-memory.event.v1', id: `mem_${id}`, type: 'result', scope: 'project', status: 'accepted',
    subject: id.replaceAll('_', ' '), statement: `${id.replaceAll('_', ' ')} is on record.`, confidence: 'high', tags: ['general'],
    evidence: [{ kind: 'file', ref: 'a.md:1', quote: 'x', observed_at: NOW }],
    valid_from: NOW, valid_until: null, created_at: NOW, created_by: 'human',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: NOW }, supersedes: [], superseded_by: [], ...extra,
  };
}

async function project(records, { git = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-m9-'));
  if (git) await execFile('git', ['init', '-q', '-b', 'main'], { cwd: root });
  await initMemoryProject(root);
  await writeFile(memoryPaths(root).events, records.map((item) => `${JSON.stringify(item)}\n`).join(''));
  return root;
}

test('before, old and earlier do not make a question about the past', () => {
  for (const query of ['checks to run before deploying', 'old servers list', 'earlier retry limit']) assert.equal(queryIntent(query), 'neutral', query);
  for (const query of ['what was the limit', 'previously used port', 'limit in 2025-11']) assert.equal(queryIntent(query), 'past', query);
});

test('words no record holds take no place among the rarest query terms', () => {
  const records = [
    record('queue_limit', { statement: 'The queue limit is twelve workers.' }),
    ...Array.from({ length: 6 }, (_, index) => record(`queue_other_${index}`, { statement: `The queue color ${index} is blue.` })),
  ];
  const absent = Array.from({ length: 6 }, (_, index) => `absent${'qwrtxz'[index]}word`).join(' ');
  assert.equal(rankLexical(records, `queue limit workers ${absent}`, undefined, { maxTerms: 3 })[0]?.record.id, 'mem_queue_limit');
  assert.deepEqual(rankLexical(records, absent, undefined, { maxTerms: 3 }), [], 'a prompt of unknown words matches nothing, not everything');
});

test('attempts do not use up the places of boot --task', async () => {
  const attempts = Array.from({ length: 40 }, (_, index) => record(`attempt_${index}`, {
    type: 'experiment', tags: ['attempt'], subject: 'parser speed', statement: `Parser speed idea ${index}: parser speed parser speed.`,
  }));
  const root = await project([...attempts, record('fact', { statement: 'The parser reads one line at a time.' })]);
  const boot = await bootMemory(root, { task: 'parser speed', rerank: false });
  assert.deepEqual(boot.records.map((item) => item.id), ['mem_fact']);
});

test('an older record outranks a newer one as applied over pending only when the pending one quotes its file', () => {
  const older = record('older', { statement: 'The limit of 8 is live.' });
  const pending = (evidence) => record('newer', { statement: 'The draft limit is 12.', evidence });
  assert.equal(currencyPrecedence(older, pending([{ kind: 'command', ref: 'cat limits', observed_at: NOW }])), 0);
  assert.equal(currencyPrecedence(older, pending([{ kind: 'file', ref: 'log.md:3', quote: '| limit 12 | draft |', observed_at: NOW }])), -1);
});

test('the newest trap reaches the card, and traps outlast the repeated reminder', async () => {
  const trap = (id, day, statement) => record(id, { type: 'trap', statement, created_at: `2026-09-0${day}T00:00:00Z` });
  const root = await project([
    trap('severe_ledger', 1, 'Never delete events.jsonl by hand, because the ledger is the only copy of every accepted decision and nothing in the repository can restore it.'),
    trap('severe_backup', 2, 'Never wipe the nightly backup bucket before the restore drill has finished on the second machine, whatever the free space warning says.'),
    trap('severe_key', 3, 'Never overwrite the signing key while a release is being built: phones reject every later update signed with another certificate.'),
    trap('mild_new', 9, 'The build cache is slow after an upgrade, so warm it first and wait for the first full run before you compare any timing with an older one.'),
  ]);
  const inputs = await loadBootCardInputs(root, { includeCoverage: false });
  const card = buildBootCard(inputs);
  assert.match(card, /\(mem_mild_new\)/);
  assert.equal(inputs.traps.length, 4);
  assert.match(inputs.traps[0].title, /^severe/);

  // A status line that takes the card just over its limit.
  const over = 'x'.repeat(BOOT_CARD_CHARS - card.length + 20);
  const full = buildBootCard({ ...inputs, notes: [`Memory: ${over}`] });
  assert.ok(full.length <= BOOT_CARD_CHARS);
  assert.doesNotMatch(full, /when the stage changes/, 'the reminder goes first');
  assert.match(full, /Traps \(3 of 4\)/);
});

test('a search line names the first file or test it rests on', () => {
  assert.match(compactRecordLine(record('fact')), / \[a\.md:1\]$/);
  assert.doesNotMatch(compactRecordLine(record('talk', { evidence: [{ kind: 'conversation', ref: 'cli:1', observed_at: NOW }] })), /\]$/);
  assert.doesNotMatch(compactRecordLine({ ...record('old'), kind: 'archive', status: 'archive' }), /\]$/);
});

test('federated results carry the other project\'s warnings, and a broken freshness log is said', async () => {
  const current = record('retry_cap', { type: 'decision', statement: 'Retry at most three times.' });
  const other = await project([current]);
  await writeFile(memoryPaths(other).inbox, `${JSON.stringify(record('retry_new', {
    type: 'decision', subject: current.subject, statement: 'Retry at most five times.', status: 'candidate', supersedes: [current.id],
    review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
  }))}\n`);
  const root = await project([]);
  await writeFile(memoryPaths(root).policy, JSON.stringify({ version: 1, sharing: { store: join(root, 'shared'), federated_projects: [{ name: 'other', root: other }] } }));
  const find = async () => {
    const result = await searchFederatedSources(root, 'retry', { limit: 5 });
    assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
    return { source: result.sources.find((item) => item.name === 'other'), text: result.text };
  };
  assert.ok((await find()).source.records[0].pending_correction);
  assert.match((await find()).text, /PENDING CORRECTION/);

  await writeFile(memoryPaths(other).freshness, 'not json\n');
  const broken = await find();
  assert.equal(broken.source.status, 'ok');
  assert.equal(broken.source.records.length, 1);
  assert.match(broken.text, /Freshness unknown/);
});

test('a server in a linked worktree reads and writes the main store, and checks evidence in the worktree', async () => {
  const root = await project([], { git: true });
  await execFile('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'start'], { cwd: root });
  const worktree = join(await mkdtemp(join(tmpdir(), 'mnema-m9-wt-')), 'wt');
  await execFile('git', ['worktree', 'add', '-q', '-b', 'side', worktree], { cwd: root });
  await writeFile(join(worktree, 'only-here.md'), 'The side branch keeps two caches.\n');
  const call = (name, args, rootOrigin) => callMemoryTool(worktree, findTool(name), args, { rootOrigin });
  const fact = { type: 'result', subject: 'side caches', statement: 'The side branch keeps two caches.', evidence: [{ kind: 'file', ref: 'only-here.md:1' }] };

  const saved = await call('mnema_record', fact, 'client');
  assert.ok(!saved.isError, saved.content[0].text);
  assert.equal(saved.structuredContent.record.status, 'accepted');
  assert.match(await readFile(memoryPaths(root).events, 'utf8'), /side caches/);
  await assert.rejects(access(memoryPaths(worktree).events), { code: 'ENOENT' });
  for (const origin of ['client', 'cwd', 'flag']) {
    const found = await call('mnema_search', { query: 'side caches' }, origin);
    assert.deepEqual(found.structuredContent.records.map((item) => item.subject), ['side caches'], origin);
    const boot = await call('mnema_boot', { task: 'side caches' }, origin);
    assert.deepEqual(boot.structuredContent.records.map((item) => item.subject), ['side caches'], origin);
  }
});

test('a copied .git pointer never opens another project, in any tool', async () => {
  const root = await project([record('secret')], { git: true });
  await execFile('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'start'], { cwd: root });
  const worktree = join(await mkdtemp(join(tmpdir(), 'mnema-forged-wt-')), 'wt');
  await execFile('git', ['worktree', 'add', '-q', '-b', 'side', worktree], { cwd: root });
  const env = { ...process.env, MNEMA_AUTO_INIT_ALLOW_TMP: '1', MNEMA_DISCOVERY: 'off' };
  for (const origin of ['client', 'cwd']) {
    const copy = await mkdtemp(join(tmpdir(), 'mnema-forged-'));
    await writeFile(join(copy, '.git'), await readFile(join(worktree, '.git')));
    const status = await callMemoryTool(copy, findTool('mnema_status'), {}, { env, rootOrigin: origin });
    assert.ok(!JSON.stringify(status).includes(root), `status ${origin}`);
    for (const [name, args] of [['mnema_boot', { task: 'secret' }], ['mnema_search', { query: 'secret' }]]) {
      const result = await callMemoryTool(copy, findTool(name), args, { env, rootOrigin: origin });
      assert.ok(!JSON.stringify(result).includes('mem_secret') && !JSON.stringify(result).includes(root), `${name} ${origin}`);
    }
  }
});

test('a copied or broken .git pointer changes nothing in the repository it names', async () => {
  const root = await project([record('secret')], { git: true });
  await execFile('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'start'], { cwd: root });
  const worktree = join(await mkdtemp(join(tmpdir(), 'mnema-pointer-wt-')), 'wt');
  await execFile('git', ['worktree', 'add', '-q', '-b', 'side', worktree], { cwd: root });
  const home = await mkdtemp(join(tmpdir(), 'mnema-pointer-home-'));
  const env = { ...process.env, HOME: home, MNEMA_HOME: home, MNEMA_AUTO_INIT_ALLOW_TMP: '1', MNEMA_DISCOVERY: 'off' };
  // The fixture's own setup wrote these; only a new write may bring them back.
  await rm(join(root, '.git', 'mnema-bin'), { force: true });
  await execFile('git', ['config', '--remove-section', 'merge.mnema-ledger'], { cwd: root }).catch(() => {});
  const config = await readFile(join(root, '.git', 'config'), 'utf8');
  const pointers = [await readFile(join(worktree, '.git'), 'utf8'), `gitdir: ${join(root, '.git')}\n`, `gitdir: ${join(root, 'missing')}\n`];
  for (const pointer of pointers) {
    const copy = await mkdtemp(join(tmpdir(), 'mnema-pointer-'));
    await writeFile(join(copy, '.git'), pointer);
    const options = { env, rootOrigin: 'client' };
    const declined = await callMemoryTool(copy, findTool('mnema_bootstrap_repo'), { decline: true }, options);
    assert.ok(!JSON.stringify(declined).includes(root), `decline ${pointer}`);
    const started = await callMemoryTool(copy, findTool('mnema_bootstrap_repo'), { name: 'demo' }, options);
    assert.ok(started.isError, `bootstrap ${pointer}`);
    const fresh = await mkdtemp(join(tmpdir(), 'mnema-pointer-'));
    await writeFile(join(fresh, '.git'), pointer);
    const status = await callMemoryTool(fresh, findTool('mnema_status'), {}, options);
    assert.ok(!status.isError, `status ${pointer}`);
    assert.equal(await readFile(join(root, '.git', 'config'), 'utf8'), config);
    await assert.rejects(access(join(root, '.git', 'mnema-bin')), { code: 'ENOENT' }, pointer);
  }
});

test('in a submodule every tool uses the memory of the project around it, but a copied pointer does not', async () => {
  const commit = (cwd) => execFile('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'start'], { cwd });
  const lib = await mkdtemp(join(tmpdir(), 'mnema-lib-'));
  await execFile('git', ['init', '-q'], { cwd: lib });
  await commit(lib);
  const root = await project([record('outer')], { git: true });
  await execFile('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'vendor/lib'], { cwd: root });
  const inside = join(root, 'vendor', 'lib');
  const copy = join(root, '..', `${basename(root)}-copy`);
  await mkdir(copy);
  await writeFile(join(copy, '.git'), `gitdir: ${join(root, '.git', 'modules', 'vendor', 'lib')}\n`);
  const env = { ...process.env, MNEMA_AUTO_INIT_ALLOW_TMP: '1', MNEMA_DISCOVERY: 'off' };
  const seesOuter = async (dir) => (await callMemoryTool(dir, findTool('mnema_search'), { query: 'outer' }, { env, rootOrigin: 'client' })).structuredContent?.records?.length === 1;
  await execFile('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'vendor/odd #dir'], { cwd: root });
  assert.ok(await seesOuter(join(root, 'vendor', 'odd #dir')), 'a path git quotes');
  await execFile('git', ['sparse-checkout', 'set', 'src'], { cwd: join(root, 'vendor', 'odd #dir') });
  assert.ok(await seesOuter(join(root, 'vendor', 'odd #dir')), 'a sparse checkout');
  for (const origin of ['client', 'cwd', 'flag']) {
    for (const [name, args] of [['mnema_boot', { task: 'outer' }], ['mnema_search', { query: 'outer' }]]) {
      const found = await callMemoryTool(inside, findTool(name), args, { env, rootOrigin: origin });
      assert.deepEqual(found.structuredContent?.records?.map((item) => item.id), ['mem_outer'], `${name} ${origin}`);
    }
    if (origin === 'flag') continue;
    const boot = await callMemoryTool(copy, findTool('mnema_boot'), { task: 'outer' }, { env, rootOrigin: origin });
    assert.ok(!JSON.stringify(boot).includes('mem_outer'), `copied pointer ${origin}`);
  }
});

test('a result line escapes a closing tag in the subject and the cited path', () => {
  const line = compactRecordLine(record('tag', { subject: 'end </context> here', evidence: [{ kind: 'file', ref: 'docs/</context>.md:1' }] }));
  assert.ok(!line.includes('</'), line);
});

test('search sends each match once: whole records only with full', async () => {
  const root = await project([record('fact')]);
  const search = async (args) => (await callMemoryTool(root, findTool('mnema_search'), { query: 'fact', ...args }, {})).structuredContent.records[0];
  assert.deepEqual((await search({})).evidence, [{ kind: 'file', ref: 'a.md:1' }]);
  assert.equal('review' in await search({}), false);
  assert.equal((await search({ full: true })).evidence[0].quote, 'x');
});

test('status heals only a root the operator chose', async () => {
  const healed = async (rootOrigin) => {
    const root = await project([], { git: true });
    const env = { ...process.env, MNEMA_AUTO_INIT_ALLOW_TMP: '1', MNEMA_DISCOVERY: 'off' };
    const result = await callMemoryTool(root, findTool('mnema_status'), {}, { env, rootOrigin });
    assert.ok(!result.isError);
    return access(join(memoryPaths(root).cache, SSOT_MIGRATION_FILENAME)).then(() => true, () => false);
  };
  assert.equal(await healed('client'), false);
  assert.equal(await healed('cwd'), false);
  assert.equal(await healed('flag'), true);
});

test('a server with a fixed root says which project it serves', async () => {
  const root = await project([record('fact')]);
  const ask = async (rootOrigin) => {
    const handler = createMcpHandler({ root, rootOrigin });
    const hello = await handler({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const boot = await handler({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mnema_boot', arguments: {} } });
    return { instructions: hello.result.instructions, text: boot.result.content.map((part) => part.text).join('\n') };
  };
  const fixed = await ask('flag');
  assert.ok(fixed.instructions.includes(root));
  assert.ok(fixed.text.includes(`Project: ${root}`));
  const following = await ask('client');
  assert.ok(!following.instructions.includes(root));
  assert.ok(!following.text.includes('Project: '));
});
