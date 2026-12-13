import { execFile as execFileCallback, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { withAiOff } from './helpers/policy.mjs';
import { fromRepoRoot } from './helpers/paths.mjs';
import { escapeHtml, evidenceFilePath } from '../lib/memory/report.mjs';

// Hermetic: never discover AI CLIs, LM Studio, the user config, or the Keychain
// on the machine running the tests (ai-config.mjs). Tests that exercise
// discovery pass their own environment.
process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const serverPath = fromRepoRoot('bin', 'mnema-mcp.mjs');
const fixtureDir = fromRepoRoot('test', 'fixtures', 'evals', 'fixtures');
const AS_OF = '2026-12-01T00:00:00Z';

async function fixtureRecords(files = ['research-heavy.events.jsonl', 'smaller-project.events.jsonl']) {
  const records = [];
  for (const file of files) {
    const contents = await readFile(join(fixtureDir, file), 'utf8');
    records.push(...contents.trim().split('\n').map((line) => JSON.parse(line)));
  }
  return records;
}

function jsonl(records) {
  return records.length > 0 ? `${records.map((record) => JSON.stringify(record)).join('\n')}\n` : '';
}

async function runCli(args, { cwd = fromRepoRoot() } = {}) {
  try {
    const { stdout, stderr } = await execFile(process.execPath, [cliPath, ...args], { cwd });
    return { stdout, stderr, code: 0 };
  } catch (error) {
    if (typeof error.code !== 'number') throw error;
    return { stdout: error.stdout, stderr: error.stderr, code: error.code };
  }
}

async function project({ records, inbox = [], policy } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-report-'));
  const init = await runCli(['init', '--root', root]);
  assert.equal(init.code, 0, init.stderr);
  await writeFile(join(root, '.mnema', 'events.jsonl'), jsonl(records ?? await fixtureRecords()), 'utf8');
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), jsonl(inbox), 'utf8');
  if (policy) await writeFile(join(root, '.mnema', 'policy.yaml'), `${JSON.stringify(withAiOff(policy), null, 2)}\n`, 'utf8');
  return root;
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
    valid_from: '2026-09-01T00:00:00Z',
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'docs/present.md', observed_at: '2026-09-01T00:00:00Z' }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: '2026-09-01T00:00:00Z' },
    tags: [],
    created_by: 'human',
    created_at: '2026-09-01T00:00:00Z',
    ...overrides,
  };
}

async function reportJson(root, extra = []) {
  const result = await runCli(['report', '--root', root, '--as-of', AS_OF, '--json', ...extra]);
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('report covers every section from the fixture ledger and is deterministic', async () => {
  const policy = {
    version: 1,
    mode: 'block-capable',
    record_outcomes: { trap: 'block' },
    human_only_commands: ['node scripts/export-live-wallets.mjs'],
    blocked_commands: ['rm -rf data'],
    domains: [{ name: 'live-data', outcome: 'block', reason: 'Live data must not be touched by analysis.', paths: ['data/live/**'] }],
    maintenance: { docs: ['docs'], candidate_age_days: 60, open_question_age_days: 10, compact_after_days: 30 },
  };
  const openQuestion = record({
    id: 'mem_test_question',
    type: 'open_question',
    subject: 'refresh cadence',
    statement: 'Decide how often the snapshot refreshes.',
    valid_from: '2026-11-01T00:00:00Z',
    created_at: '2026-11-01T00:00:00Z',
  });
  const recentCandidate = record({
    id: 'mem_test_recent',
    type: 'trap',
    status: 'candidate',
    subject: 'recent candidate',
    review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
    created_by: 'agent',
    created_at: '2026-11-20T00:00:00Z',
    valid_from: '2026-11-20T00:00:00Z',
  });
  const root = await project({ records: [...await fixtureRecords(), openQuestion], inbox: [recentCandidate], policy });
  await mkdir(join(root, 'docs'));
  await writeFile(join(root, 'docs', 'notes.md'), '# Notes\n\nRun notebooks/legacy-wallet-scratch.ipynb for qualification.\nThe source is mem_research_0001.\n', 'utf8');
  await mkdir(join(root, 'scripts'));
  await writeFile(join(root, 'scripts', 'analyze-wallets.mjs'), '// present\n', 'utf8');

  const report = await reportJson(root);
  assert.equal(report.format, 'mnema.report.v1');
  assert.equal(report.generated_at, AS_OF);
  assert.deepEqual(report.thresholds, { candidate_age_days: 60, open_question_age_days: 10, compact_after_days: 30 });

  // Growth
  assert.equal(report.growth.ledger_records, 17);
  assert.equal(report.growth.inbox_records, 1);
  assert.deepEqual(report.growth.by_month.map((row) => [row.month, row.added, row.cumulative]), [['2026-08', 3, 3], ['2026-09', 13, 16], ['2026-11', 2, 18]]);
  assert.equal(report.growth.by_status.accepted, 12);

  // Stale facts
  assert.deepEqual(report.stale.conflicts.map((item) => item.record_ids), [['mem_small_0003', 'mem_small_0004']]);

  // Candidates with age, oldest first; aging uses the configured threshold.
  assert.deepEqual(report.candidates.map((item) => [item.id, item.location, item.age_days, item.aging]), [
    ['mem_small_0006', 'ledger', 86, true],
    ['mem_research_0009', 'ledger', 78, true],
    ['mem_test_recent', 'inbox', 11, false],
  ]);

  // High-risk guards: policy lists and domains, plus records that guard with block or needs_human.
  assert.equal(report.guards.mode, 'block-capable');
  assert.deepEqual(report.guards.blocked_commands, [{ pattern: 'rm -rf data', effective_outcome: 'block' }]);
  assert.deepEqual(report.guards.human_only_commands.map((item) => item.pattern), ['node scripts/export-live-wallets.mjs']);
  assert.deepEqual(report.guards.domains.map((item) => [item.name, item.effective_outcome]), [['live-data', 'block']]);
  assert.deepEqual(report.guards.records.map((item) => [item.id, item.rule, item.outcome]).sort(), [
    ['mem_research_0004', 'trap', 'block'],
    ['mem_research_0005', 'operator_action', 'needs_human'],
  ]);

  // Retired or inactive records still referenced in the configured docs.
  assert.deepEqual(report.retired_references.docs_checked, ['docs/notes.md']);
  assert.deepEqual(report.retired_references.docs.map((item) => [item.path, item.line, item.category, item.referenced_ids]), [
    ['docs/notes.md', 4, 'inactive_reference', ['mem_research_0001']],
    ['docs/notes.md', 3, 'retired_script_path', ['mem_research_0003']],
  ]);

  // Open questions aging.
  assert.deepEqual(report.open_questions.map((item) => [item.id, item.age_days, item.aging]), [['mem_test_question', 30, true]]);

  // Evidence gaps: a present file is not reported missing; conversation-only low-confidence is weak.
  const gaps = Object.fromEntries(report.evidence_gaps.map((item) => [item.id, item]));
  assert.equal(gaps.mem_research_0002, undefined, 'the script cites two entries and its file exists');
  assert.deepEqual(gaps.mem_research_0005.missing_files, ['docs/operations/live-export.md']);
  assert.deepEqual(gaps.mem_small_0004.issues, ['conversation_only', 'low_confidence', 'single_evidence']);

  // Compaction candidates with the configured window.
  assert.equal(report.compaction.eligible_records, 2);

  // Action items and status.
  assert.equal(report.status, 'problems');
  assert.deepEqual(report.action_items.map((item) => [item.severity, item.code, item.count]), [
    ['problem', 'conflicts', 1],
    ['problem', 'docs_drift', 2],
    ['info', 'aging_candidates', 2],
    ['info', 'aging_open_questions', 1],
    ['info', 'missing_evidence_files', 7],
    ['info', 'weak_evidence', 1],
    ['info', 'compactable_records', 2],
  ]);

  // Deterministic: the same inputs give byte-identical JSON and text.
  const again = await runCli(['report', '--root', root, '--as-of', AS_OF, '--json']);
  assert.deepEqual(JSON.parse(again.stdout), report);
  const text1 = await runCli(['report', '--root', root, '--as-of', AS_OF]);
  const text2 = await runCli(['report', '--root', root, '--as-of', AS_OF]);
  assert.equal(text1.stdout, text2.stdout);
  for (const heading of ['Action Items', 'Memory Growth', 'Stale Facts', 'Unresolved Candidates', 'High-Risk Guards', 'Retired Or Inactive Records Still Referenced', 'Open Questions Aging', 'Evidence Gaps', 'Compaction']) {
    assert.match(text1.stdout, new RegExp(`^## ${heading}$`, 'm'));
  }
});

test('report lists current records that name retired scripts, except their own supersession targets', async () => {
  const retired = record({ id: 'mem_test_old', type: 'script', status: 'retired', subject: 'old export', statement: 'scripts/old-export.sh exports rows.' });
  // A current script or workflow naming the path counts as its replacement
  // (the docs-drift rule), so the referencing record here is a decision.
  const current = record({ id: 'mem_test_uses', type: 'decision', subject: 'nightly', statement: 'Nightly job runs scripts/old-export.sh then uploads.' });
  const replacing = record({
    id: 'mem_test_new', type: 'supersession', subject: 'old export', statement: 'Replaces mem_test_prior with the new export.', supersedes: ['mem_test_prior'],
  });
  const prior = record({
    id: 'mem_test_prior', status: 'superseded', subject: 'old export', superseded_by: ['mem_test_new'], valid_until: '2026-10-01T00:00:00Z',
  });
  const root = await project({ records: [retired, current, prior, replacing] });
  const report = await reportJson(root);
  assert.deepEqual(report.retired_references.records, [{
    record_id: 'mem_test_uses', category: 'retired_script_path', referenced_ids: ['mem_test_old'], script_path: 'scripts/old-export.sh', reason: null,
  }]);
  assert.ok(report.action_items.some((item) => item.code === 'memory_references'));
});

test('HTML report escapes hostile record text and loads no external assets', async () => {
  const hostile = '<script>alert("x")</script><img src=x onerror=alert(1)> & \'quoted\'';
  const records = [
    record({ id: 'mem_test_hostile', type: 'operator_action', subject: hostile, statement: `${hostile} scripts/run.sh`, evidence: [{ kind: 'file', ref: 'docs/<b>bad</b>.md', observed_at: '2026-09-01T00:00:00Z' }] }),
  ];
  const inbox = [record({
    id: 'mem_test_hostile_candidate',
    status: 'candidate',
    subject: '</td></tr></table><iframe src="https://example.invalid">',
    review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
    created_by: 'agent',
  })];
  const root = await project({ records, inbox });

  const result = await runCli(['report', '--html', '--root', root, '--as-of', AS_OF]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /report\.html/);
  const html = await readFile(join(root, '.mnema', 'projections', 'report.html'), 'utf8');

  assert.doesNotMatch(html, /<script|<img|<iframe/i, 'no hostile markup survives');
  assert.match(html, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;/);
  assert.match(html, /&lt;\/td&gt;&lt;\/tr&gt;&lt;\/table&gt;&lt;iframe/);
  assert.match(html, /docs\/&lt;b&gt;bad&lt;\/b&gt;\.md/);
  assert.match(html, /&#39;quoted&#39;/);
  assert.doesNotMatch(html, /<[a-z][^>]*\s(?:src|href)=|@import|url\(|<link|<script/i, 'self-contained: no external assets');
  assert.match(html, /prefers-color-scheme: dark/);
  assert.match(html, /^<!doctype html>/);

  // Same report, same HTML.
  await runCli(['report', '--html', '--root', root, '--as-of', AS_OF]);
  assert.equal(await readFile(join(root, '.mnema', 'projections', 'report.html'), 'utf8'), html);

  // Markdown keeps hostile text on one line.
  const multiline = await project({ records: [record({ id: 'mem_test_lines', subject: 'line one\n## Injected heading' })] });
  const text = await runCli(['report', '--root', multiline, '--as-of', AS_OF]);
  assert.doesNotMatch(text.stdout, /^## Injected heading/m);
  assert.equal(escapeHtml('<a href="x">&\''), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
});

test('evidence file refs are checked only when they are safe project paths', () => {
  assert.equal(evidenceFilePath('docs/a.md'), 'docs/a.md');
  assert.equal(evidenceFilePath('./docs/a.md#section'), 'docs/a.md');
  assert.equal(evidenceFilePath('docs/a.md:12-20'), 'docs/a.md');
  assert.equal(evidenceFilePath('../outside.md'), null);
  assert.equal(evidenceFilePath('/etc/passwd'), null);
  assert.equal(evidenceFilePath('https://example.invalid/a.md'), null);
});

test('maintain rebuilds projections and exits 0, 2, or 1 by result', async () => {
  // The fixture cites files this temporary project does not have, so a
  // freshness baseline would flag those records as possibly stale (covered in
  // memory-freshness.test.mjs); this test keeps freshness off.
  const clean = await project({
    records: await fixtureRecords(['research-heavy.events.jsonl']),
    policy: { version: 1, freshness: { enabled: false } },
  });

  const before = await runCli(['maintain', '--check', '--root', clean, '--as-of', AS_OF, '--json']);
  assert.equal(before.code, 2, 'missing projections are a problem in check mode');
  const beforeJson = JSON.parse(before.stdout);
  assert.equal(beforeJson.action_items[0].code, 'projections_stale');
  assert.deepEqual(await readdir(join(clean, '.mnema', 'projections')), [], 'check mode writes nothing');

  const run = await runCli(['maintain', '--root', clean, '--as-of', AS_OF, '--json']);
  assert.equal(run.code, 0, run.stderr);
  const runJson = JSON.parse(run.stdout);
  assert.deepEqual(runJson.steps.map((step) => step.name), ['validate', 'freshness', 'index', 'projections', 'docs drift', 'report']);
  assert.equal(runJson.steps[1].status, 'skipped');
  assert.equal(runJson.problems, 0);
  assert.equal(runJson.report.generated_at, AS_OF);
  const written = await readdir(join(clean, '.mnema', 'projections'));
  assert.ok(written.includes('report.html') && written.includes('boot-context.md'));

  const after = await runCli(['maintain', '--check', '--root', clean, '--as-of', AS_OF]);
  assert.equal(after.code, 0, after.stdout);
  assert.match(after.stdout, /projections: current/);

  // Conflicting accepted records are a problem.
  const conflicting = await project();
  const conflict = await runCli(['maintain', '--root', conflicting, '--as-of', AS_OF]);
  assert.equal(conflict.code, 2);
  assert.match(conflict.stdout, /problem: 1 accepted current records disagree/);

  // Docs drift in configured docs is a problem.
  const drifting = await project({
    records: await fixtureRecords(['research-heavy.events.jsonl']),
    policy: { version: 1, maintenance: { docs: ['README.md'] } },
  });
  await writeFile(join(drifting, 'README.md'), '# Readme\n\nUse mem_research_0001 for qualification.\n', 'utf8');
  const drift = await runCli(['maintain', '--root', drifting, '--as-of', AS_OF, '--json']);
  assert.equal(drift.code, 2);
  assert.ok(JSON.parse(drift.stdout).action_items.some((item) => item.code === 'docs_drift'));

  // Invalid memory is an error.
  const broken = await project();
  await writeFile(join(broken, '.mnema', 'events.jsonl'), '{not json\n', 'utf8');
  const invalid = await runCli(['maintain', '--root', broken]);
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /ledger\.malformed_jsonl/);

  const badTime = await runCli(['report', '--root', clean, '--as-of', 'yesterday']);
  assert.equal(badTime.code, 1);
  assert.match(badTime.stderr, /input\.invalid as_of/);
});

test('policy maintenance section is validated strictly', async () => {
  const root = await project({ policy: { version: 1, maintenance: { docs: [], candidate_age_days: 0, typo: true } } });
  const result = await runCli(['validate', '--root', root]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /policy\.unknown_field [^\n]*maintenance\.typo/);
  assert.match(result.stderr, /policy\.type [^\n]*maintenance\.docs/);
  assert.match(result.stderr, /policy\.range [^\n]*maintenance\.candidate_age_days/);

  const missingDoc = await project({ policy: { version: 1, maintenance: { docs: ['docs/missing.md'] } } });
  const report = await runCli(['report', '--root', missingDoc]);
  assert.equal(report.code, 1, 'a configured doc that does not exist is an error');
});

// Minimal MCP stdio client for the parity check.
async function callReportTool(root, argsList) {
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
    await request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'report-test', version: '0' } });
    const tools = (await request(2, 'tools/list')).result.tools;
    const results = [];
    for (const [index, args] of argsList.entries()) {
      results.push((await request(index + 3, 'tools/call', { name: 'mnema_report', arguments: args })).result);
    }
    return { tools, results };
  } finally {
    child.stdin.end();
    await new Promise((resolveClose) => child.once('close', resolveClose));
  }
}

test('MCP mnema_report matches the CLI and is read-only', async () => {
  const root = await project();
  const cliJson = await reportJson(root);
  const cliText = await runCli(['report', '--root', root, '--as-of', AS_OF]);

  const { tools, results: [mcp, badTime, extra] } = await callReportTool(root, [
    { as_of: AS_OF },
    { as_of: 'soon' },
    { as_of: AS_OF, html: true },
  ]);
  const tool = tools.find((item) => item.name === 'mnema_report');
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.deepEqual(tools.map((item) => item.name).filter((name) => /export|import|compact|maintain/.test(name)), [], 'transfer and compaction stay CLI-only');

  assert.equal(mcp.isError, undefined);
  assert.deepEqual(mcp.structuredContent, cliJson);
  assert.equal(mcp.content[0].text, cliText.stdout);
  assert.equal(badTime.isError, true);
  assert.equal(extra.isError, true);
  assert.match(extra.content[0].text, /input\.unknown_field/);
  assert.deepEqual(await readdir(join(root, '.mnema', 'projections')), [], 'MCP never writes the HTML report');
});
