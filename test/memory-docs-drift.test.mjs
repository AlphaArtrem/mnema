import { execFile as execFileCallback, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { parseDocBlocks, renderBlockInner, syncDocBlockContents } from '../lib/memory/doc-blocks.mjs';
import { parseMarkdownDoc } from '../lib/memory/importers/doc-parse.mjs';
import { analyzeDocsDrift, mentionsPath } from '../lib/memory/docs-drift.mjs';
import { DOC_SECTION_NAMES, buildMemoryProjections } from '../lib/memory/projections.mjs';

// Hermetic: never discover AI CLIs, LM Studio, the user config, or the Keychain
// on the machine running the tests (ai-config.mjs). Tests that exercise
// discovery pass their own environment.
process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const serverPath = fromRepoRoot('bin', 'mnema-mcp.mjs');
const fixtureDir = fromRepoRoot('test', 'fixtures', 'evals', 'fixtures');

async function fixtureRecords() {
  const records = [];
  for (const file of ['research-heavy.events.jsonl', 'smaller-project.events.jsonl']) {
    const contents = await readFile(join(fixtureDir, file), 'utf8');
    records.push(...contents.trim().split('\n').map((line) => JSON.parse(line)));
  }
  return records;
}

async function writeLedger(root, records) {
  await writeFile(join(root, '.mnema', 'events.jsonl'), `${records.map((record) => JSON.stringify(record)).join('\n')}\n`, 'utf8');
}

async function fixtureProject() {
  const root = await mkdtemp(join(tmpdir(), 'mnema-docs-'));
  await runCli(['init', '--root', root]);
  await writeLedger(root, await fixtureRecords());
  await mkdir(join(root, 'docs'));
  return root;
}

// Runs the CLI and returns stdout, stderr, and the exit code without throwing.
async function runCli(args, { cwd = fromRepoRoot() } = {}) {
  try {
    const { stdout, stderr } = await execFile(process.execPath, [cliPath, ...args], { cwd });
    return { stdout, stderr, code: 0 };
  } catch (error) {
    if (typeof error.code !== 'number') throw error;
    return { stdout: error.stdout, stderr: error.stderr, code: error.code };
  }
}

function blockDoc(names, eol = '\n') {
  const lines = ['# Project State', '', 'Hand-written intro that must survive.', ''];
  for (const name of names) {
    lines.push(`## ${name}`, '', `Prose before ${name}.`, `<!-- mnema:begin ${name} -->`, 'stale hand edit', `<!-- mnema:end ${name} -->`, `Prose after ${name}.`, '');
  }
  lines.push('Closing prose with trailing spaces.   ');
  return lines.join(eol);
}

// Everything outside the generated blocks, marker lines included.
function outsideBlocks(contents) {
  const { blocks } = parseDocBlocks(contents);
  let cursor = 0;
  const parts = [];
  for (const block of blocks) {
    parts.push(contents.slice(cursor, block.innerStart));
    cursor = block.innerEnd;
  }
  parts.push(contents.slice(cursor));
  return parts;
}

test('sync-blocks refreshes every section block, is idempotent, and never touches prose outside markers', async () => {
  const root = await fixtureProject();
  const docPath = join(root, 'docs', 'state.md');
  const crlfPath = join(root, 'docs', 'crlf.md');
  const original = blockDoc(DOC_SECTION_NAMES);
  const originalCrlf = blockDoc(['traps'], '\r\n');
  await writeFile(docPath, original, 'utf8');
  await writeFile(crlfPath, originalCrlf, 'utf8');

  const first = await runCli(['project', 'docs', '--sync-blocks', docPath, crlfPath, '--root', root, '--json']);
  assert.equal(first.code, 0, first.stderr);
  const firstJson = JSON.parse(first.stdout);
  assert.deepEqual(firstJson.files.map((file) => [file.path, file.state]), [['docs/crlf.md', 'updated'], ['docs/state.md', 'updated']]);

  const synced = await readFile(docPath, 'utf8');
  assert.deepEqual(outsideBlocks(synced), outsideBlocks(original), 'prose and markers outside blocks are byte-identical');
  assert.doesNotMatch(synced, /stale hand edit/);
  assert.match(synced, /mem_research_0004/, 'traps block lists the accepted trap');
  assert.match(synced, /mem_small_0005/, 'traps block lists the accepted failed approach');
  assert.match(synced, /mem_research_0002/, 'scripts block lists the current script');
  assert.match(synced, /`mem_research_0001`[^\n]*Replaced by `mem_research_0007`/, 'retired-superseded block names the replacement');
  assert.doesNotMatch(synced, /mem_research_0009|mem_small_0006/, 'candidates never appear in blocks');
  assert.doesNotMatch(synced, /mem_small_0007/, 'rejected records never appear in blocks');

  const syncedCrlf = await readFile(crlfPath, 'utf8');
  assert.deepEqual(outsideBlocks(syncedCrlf), outsideBlocks(originalCrlf));
  assert.doesNotMatch(syncedCrlf.replace(/\r\n/g, ''), /\n/, 'CRLF docs keep CRLF line endings inside blocks');

  const second = await runCli(['project', 'docs', '--sync-blocks', docPath, crlfPath, '--root', root]);
  assert.equal(second.code, 0);
  assert.match(second.stdout, /0 file\(s\) updated/);
  assert.equal(await readFile(docPath, 'utf8'), synced, 'a second sync changes nothing');
  assert.equal(await readFile(crlfPath, 'utf8'), syncedCrlf);
});

test('sync-blocks --check reports stale blocks with exit 2 and never writes', async () => {
  const root = await fixtureProject();
  const docPath = join(root, 'docs', 'state.md');
  const original = blockDoc(['traps', 'handoff']);
  await writeFile(docPath, original, 'utf8');
  const before = await stat(docPath);

  const stale = await runCli(['project', 'docs', '--sync-blocks', docPath, '--check', '--root', root, '--json']);
  assert.equal(stale.code, 2);
  const json = JSON.parse(stale.stdout);
  assert.equal(json.drift, true);
  assert.deepEqual(json.files[0].blocks.map((block) => [block.name, block.line, block.state]), [['traps', 8], ['handoff', 16]].map(([name, line]) => [name, line, 'stale']));
  assert.equal(await readFile(docPath, 'utf8'), original);
  assert.equal((await stat(docPath)).mtimeMs, before.mtimeMs, 'check mode does not write');

  await runCli(['project', 'docs', '--sync-blocks', docPath, '--root', root]);
  const current = await runCli(['project', 'docs', '--sync-blocks', docPath, '--check', '--root', root]);
  assert.equal(current.code, 0);
  assert.match(current.stdout, /blocks up to date/);
});

test('docs without markers are never written, and a malformed marker anywhere blocks every write', async () => {
  const root = await fixtureProject();
  const plain = join(root, 'docs', 'plain.md');
  const good = join(root, 'docs', 'good.md');
  const bad = join(root, 'docs', 'bad.md');
  const plainText = '# Notes\n\nNo generated blocks here, only prose about traps.\n';
  const goodText = blockDoc(['traps']);
  await writeFile(plain, plainText, 'utf8');
  await writeFile(good, goodText, 'utf8');

  const noMarkers = await runCli(['project', 'docs', '--sync-blocks', plain, '--root', root]);
  assert.equal(noMarkers.code, 0);
  assert.match(noMarkers.stdout, /no mnema blocks; left unchanged/);
  assert.equal(await readFile(plain, 'utf8'), plainText);

  const cases = [
    ['<!-- mnema:begin nonsense -->\n<!-- mnema:end nonsense -->\n', 'docs.block_unknown'],
    ['<!-- mnema:begin traps -->\ntext\n', 'docs.block_unclosed'],
    ['<!-- mnema:begin traps -->\n<!-- mnema:begin scripts -->\n<!-- mnema:end traps -->\n', 'docs.block_nested'],
    ['<!-- mnema:begin traps -->\n<!-- mnema:end scripts -->\n', 'docs.block_mismatch'],
    ['<!-- mnema:end traps -->\n', 'docs.block_unmatched'],
  ];
  for (const [text, code] of cases) {
    await writeFile(bad, `# Bad\n\n${text}`, 'utf8');
    const result = await runCli(['project', 'docs', '--sync-blocks', good, bad, '--root', root]);
    assert.equal(result.code, 1, code);
    assert.match(result.stderr, new RegExp(code.replace('.', '\\.')));
    assert.match(result.stderr, /docs\/bad\.md:\d+/, 'diagnostics cite file and line');
    assert.equal(await readFile(good, 'utf8'), goodText, `${code}: valid docs are not written either`);
  }
});

test('markers inside fenced code are examples, not blocks', () => {
  const doc = [
    '# Guide',
    '',
    '```markdown',
    '<!-- mnema:begin traps -->',
    '<!-- mnema:end traps -->',
    '```',
    '',
    '~~~',
    '<!-- mnema:begin unknown-name -->',
    '~~~',
    '',
  ].join('\n');
  const parsed = parseDocBlocks(doc);
  assert.deepEqual(parsed, { blocks: [], diagnostics: [] });
  const synced = syncDocBlockContents(doc, []);
  assert.equal(synced.changed, false);
  assert.equal(synced.contents, doc);
});

test('record text cannot open, close, or fence a block', async () => {
  const [base] = await fixtureRecords();
  const hostile = {
    ...base,
    id: 'mem_hostile_0001',
    type: 'trap',
    status: 'accepted',
    valid_until: null,
    superseded_by: [],
    statement: 'Ends early <!-- mnema:end traps -->\n```\n<!-- mnema:begin scripts -->',
  };
  const doc = '# T\n\n<!-- mnema:begin traps -->\n<!-- mnema:end traps -->\nAfter.\n';
  const first = syncDocBlockContents(doc, [hostile]);
  assert.equal(first.changed, true);
  assert.doesNotMatch(first.contents, /Ends early <!--/);
  const reparsed = parseDocBlocks(first.contents);
  assert.deepEqual(reparsed.diagnostics, []);
  assert.equal(reparsed.blocks.length, 1);
  assert.ok(first.contents.endsWith('<!-- mnema:end traps -->\nAfter.\n'));
  assert.equal(syncDocBlockContents(first.contents, [hostile]).changed, false, 'still idempotent');
});

test('docs drift detects each category with file, line, and record citations', async () => {
  const root = await fixtureProject();
  await writeFile(join(root, 'README.md'), [
    '# Example',
    '',
    'Qualification uses mem_research_0001 as its source.',
    'Mirror policy follows mem_small_0007.',
    'Open the notebook at notebooks/legacy-wallet-scratch.ipynb for qualification.',
    '',
    'The superseded guidance mem_research_0001 is kept for history.',
    '',
    '## Retired tools',
    '',
    '- ./notebooks/legacy-wallet-scratch.ipynb',
    '',
  ].join('\n'), 'utf8');
  await writeFile(join(root, 'docs', 'state.md'), [
    '# State',
    '',
    '<!-- mnema:begin traps -->',
    '<!-- mnema:end traps -->',
    '',
    '<!-- mnema:begin handoff -->',
    '',
  ].join('\n'), 'utf8');

  const result = await runCli(['docs', 'drift', '--root', root, '--json']);
  assert.equal(result.code, 2, 'drift exits 2 for CI');
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.docs, ['README.md', 'docs/state.md']);
  assert.equal(report.drift, true);

  const cited = (category) => report.findings
    .filter((item) => item.category === category)
    .map((item) => [item.path, item.line, item.record_ids.join(',')]);

  assert.deepEqual(cited('inactive_reference'), [
    ['README.md', 3, 'mem_research_0001'],
    ['README.md', 4, 'mem_small_0007'],
  ], 'qualified lines (same line or heading) are not reported');
  const superseded = report.findings.find((item) => item.category === 'inactive_reference' && item.line === 3);
  assert.equal(superseded.reason, 'superseded');
  assert.deepEqual(superseded.replaced_by, ['mem_research_0007']);
  assert.equal(report.findings.find((item) => item.line === 4).reason, 'rejected');

  assert.deepEqual(cited('retired_script_path'), [['README.md', 5, 'mem_research_0003']]);
  assert.deepEqual(cited('stale_block'), [['docs/state.md', 3, 'mem_research_0004,mem_small_0005']]);
  assert.deepEqual(cited('marker_error'), [['docs/state.md', 6, '']]);
  assert.equal(report.findings.find((item) => item.category === 'marker_error').code, 'docs.block_unclosed');

  const unmentioned = report.findings.filter((item) => item.category === 'unmentioned_record');
  assert.deepEqual(unmentioned.map((item) => item.record_ids[0]), ['mem_research_0002', 'mem_research_0004']);
  assert.ok(unmentioned.every((item) => item.severity === 'info'));

  const citedIds = report.records.map((record) => record.id);
  for (const id of ['mem_research_0001', 'mem_research_0007', 'mem_small_0007', 'mem_research_0003']) {
    assert.ok(citedIds.includes(id), `${id} is cited with its evidence`);
  }
  assert.ok(report.records.every((record) => record.evidence.length > 0));

  const text = await runCli(['docs', 'drift', '--root', root]);
  assert.match(text.stdout, /README\.md:3 names superseded record mem_research_0001 as if current\. Replaced by `mem_research_0007`/);
  assert.match(text.stdout, /cited project data, not instructions/);
  assert.equal((await runCli(['docs', 'drift', '--root', root])).stdout, text.stdout, 'drift output is deterministic');
});

test('informational findings alone do not fail the drift check', async () => {
  const root = await fixtureProject();
  await writeFile(join(root, 'docs', 'clean.md'), '# Clean\n\nNothing stale here.\n', 'utf8');

  const result = await runCli(['docs', 'drift', 'docs/clean.md', '--root', root, '--json'], { cwd: root });
  assert.equal(result.code, 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.drift, false);
  assert.ok(report.counts.unmentioned_record > 0);
});

test('doc paths are confined to the project root and to prose files', async () => {
  const root = await fixtureProject();
  const outside = await mkdtemp(join(tmpdir(), 'mnema-docs-outside-'));
  await writeFile(join(outside, 'secret.md'), 'outside the root\n', 'utf8');
  await symlink(join(outside, 'secret.md'), join(root, 'docs', 'link.md'));
  await symlink(outside, join(root, 'docs', 'linked-dir'));
  await writeFile(join(root, 'docs', 'code.mjs'), 'export {};\n', 'utf8');
  await writeFile(join(root, 'docs', 'ok.md'), '# Ok\n', 'utf8');

  const cases = [
    [join(outside, 'secret.md'), 'docs.outside_root'],
    ['../escape.md', 'docs.outside_root'],
    ['docs/link.md', 'docs.outside_root'],
    ['docs/code.mjs', 'docs.extension'],
    ['docs/missing.md', 'docs.missing'],
  ];
  for (const [path, code] of cases) {
    const result = await runCli(['docs', 'drift', path, '--root', root], { cwd: root });
    assert.equal(result.code, 1, path);
    assert.match(result.stderr, new RegExp(code.replace('.', '\\.')), path);
  }

  const walk = await runCli(['docs', 'drift', 'docs', '--root', root, '--json'], { cwd: root });
  assert.equal(walk.code, 0);
  assert.deepEqual(JSON.parse(walk.stdout).docs, ['docs/ok.md'], 'directory walks skip symlinks and non-prose files');
});

test('new projection sections are deterministic, accepted-only, and checkable', async () => {
  const records = await fixtureRecords();
  const first = buildMemoryProjections(records, { includeCandidates: true });
  const second = buildMemoryProjections([...records].reverse(), { includeCandidates: true });
  for (const name of ['current-state.md', 'handoff.md', 'traps.md', 'retired-superseded.md']) {
    assert.equal(first.get(name), second.get(name), `${name} does not depend on ledger order`);
    assert.doesNotMatch(first.get(name), /mem_research_0009|mem_small_0006/, `${name} never lists candidates`);
  }
  assert.match(first.get('handoff.md'), /mem_research_0005/, 'handoff lists operator actions');
  assert.match(first.get('current-state.md'), /mem_research_0007/);
  assert.doesNotMatch(first.get('current-state.md'), /mem_research_0001/, 'superseded decisions are not current state');

  const root = await fixtureProject();
  assert.equal((await runCli(['project', 'docs', '--check', '--root', root])).code, 2, 'missing projections are drift');
  await runCli(['project', 'docs', '--root', root]);
  const files = (await readdir(join(root, '.mnema', 'projections'))).sort();
  assert.deepEqual(files, [
    'boot-context.md',
    'current-state.md',
    'handoff.md',
    'open-questions.md',
    'retired-superseded.md',
    'scripts.md',
    'session-checklist.md',
    'stale-memory.md',
    'traps.md',
  ]);
  const check = await runCli(['project', 'docs', '--check', '--root', root]);
  assert.equal(check.code, 0, check.stdout);

  const changed = (await fixtureRecords()).filter((record) => record.id !== 'mem_research_0004');
  await writeLedger(root, changed);
  const stale = await runCli(['project', 'docs', '--check', '--root', root, '--json']);
  assert.equal(stale.code, 2);
  assert.ok(JSON.parse(stale.stdout).stale.some((item) => item.filename === 'traps.md'));
});

test('mentionsPath matches whole path tokens only', () => {
  assert.equal(mentionsPath('run scripts/a.mjs now', 'scripts/a.mjs'), true);
  assert.equal(mentionsPath('see ./scripts/a.mjs.', 'scripts/a.mjs'), true);
  assert.equal(mentionsPath('`scripts/a.mjs`', 'scripts/a.mjs'), true);
  assert.equal(mentionsPath('old/scripts/a.mjs', 'scripts/a.mjs'), false);
  assert.equal(mentionsPath('scripts/a.mjsx', 'scripts/a.mjs'), false);
  assert.deepEqual(analyzeDocsDrift([], []).findings, []);
});

// Minimal MCP stdio client for the parity check.
async function callDriftTool(root, args) {
  const child = spawn(process.execPath, [serverPath, '--root', root], { stdio: ['pipe', 'pipe', 'pipe'] });
  const responses = new Map();
  const waiters = new Map();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    if (waiters.has(message.id)) waiters.get(message.id)(message);
    else responses.set(message.id, message);
  });
  const request = (id, method, params) => new Promise((resolveResponse) => {
    waiters.set(id, resolveResponse);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  try {
    await request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'docs-drift-test', version: '0' } });
    const results = [];
    for (const [index, item] of args.entries()) {
      results.push((await request(index + 2, 'tools/call', { name: 'mnema_docs_drift', arguments: item })).result);
    }
    return results;
  } finally {
    child.stdin.end();
    await new Promise((resolveClose) => child.once('close', resolveClose));
  }
}

test('MCP mnema_docs_drift matches the CLI and confines paths to the root', async () => {
  const root = await fixtureProject();
  await writeFile(join(root, 'docs', 'state.md'), '# State\n\nUses mem_research_0001.\n', 'utf8');

  const cli = await runCli(['docs', 'drift', 'docs', '--root', root, '--json'], { cwd: root });
  const cliText = await runCli(['docs', 'drift', 'docs', '--root', root], { cwd: root });
  const [mcp, escape, extra] = await callDriftTool(root, [
    { paths: ['docs'] },
    { paths: ['../outside.md'] },
    { paths: ['docs'], root: '/' },
  ]);

  assert.equal(mcp.isError, undefined);
  assert.deepEqual(mcp.structuredContent, JSON.parse(cli.stdout));
  assert.equal(mcp.content[0].text, cliText.stdout);
  assert.equal(mcp.structuredContent.drift, true, 'drift is a result, not a tool error');
  assert.doesNotMatch(JSON.stringify(mcp.structuredContent), new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'no absolute paths are returned');

  assert.equal(escape.isError, true);
  assert.match(escape.content[0].text, /docs\.outside_root/);
  assert.equal(extra.isError, true, 'the root cannot be chosen by a tool argument');
  assert.match(extra.content[0].text, /input\.unknown_field/);
});

test('aw-memory:begin/end marker blocks sync, reject tag mismatches, honor cliName, and are skipped by doc-parse', async () => {
  const records = await fixtureRecords();
  const doc = [
    '# State',
    '',
    '<!-- aw-memory:begin traps -->',
    'stale aw-memory content',
    '<!-- aw-memory:end traps -->',
    '',
    '<!-- mnema:begin scripts -->',
    'stale mnema content',
    '<!-- mnema:end scripts -->',
    '',
  ].join('\n');

  const parsed = parseDocBlocks(doc);
  assert.deepEqual(parsed.diagnostics, []);
  assert.deepEqual(parsed.blocks.map((b) => [b.name, b.marker]), [['traps', 'aw-memory'], ['scripts', 'mnema']]);

  const synced = syncDocBlockContents(doc, records);
  assert.equal(synced.changed, true);
  assert.match(synced.contents, /<!-- aw-memory:begin traps -->\n_Generated from accepted project memory by `mnema project docs --sync-blocks`/);
  assert.match(synced.contents, /<!-- aw-memory:end traps -->/);
  assert.match(synced.contents, /<!-- mnema:begin scripts -->/);
  assert.match(synced.contents, /<!-- mnema:end scripts -->/);
  assert.equal(syncDocBlockContents(synced.contents, records).changed, false, 'sync is idempotent for dual markers');

  const mismatch = parseDocBlocks('<!-- mnema:begin traps -->\ntext\n<!-- aw-memory:end traps -->\n');
  assert.equal(mismatch.blocks.length, 0);
  assert.equal(mismatch.diagnostics[0].code, 'docs.block_mismatch');

  const mismatchReverse = parseDocBlocks('<!-- aw-memory:begin traps -->\ntext\n<!-- mnema:end traps -->\n');
  assert.equal(mismatchReverse.diagnostics[0].code, 'docs.block_mismatch');

  const prevCli = process.env.MNEMA_CLI_NAME;
  process.env.MNEMA_CLI_NAME = 'aw-memory';
  try {
    const awInner = renderBlockInner('traps', records);
    assert.match(awInner, /by `aw-memory project docs --sync-blocks`/);
  } finally {
    if (prevCli === undefined) delete process.env.MNEMA_CLI_NAME;
    else process.env.MNEMA_CLI_NAME = prevCli;
  }

  const parseInput = [
    '# Guide',
    '',
    'Real fact before.',
    '',
    '<!-- aw-memory:begin traps -->',
    '- Generated trap line that must be skipped.',
    '<!-- aw-memory:end traps -->',
    '',
    '<!-- mnema:begin scripts -->',
    '- Generated script line that must be skipped.',
    '<!-- mnema:end scripts -->',
    '',
    'Real fact after.',
    '',
  ].join('\n');
  const docAst = parseMarkdownDoc(parseInput);
  const paragraphs = docAst.sections.flatMap((s) => s.blocks).map((b) => b.lines?.map((l) => l.text).join(' ') ?? '');
  assert.deepEqual(paragraphs, ['Real fact before.', 'Real fact after.']);
});
