// Phase 21: the memory-first agent protocol. Agents take project context from
// memory; docs are for humans. Covers the global rule in the generated
// instruction files, the instruction patch (detection, propose, apply with
// its hash guard), explicit docs-request detection, the docs-access hooks
// (warn once per doc, block, the edit-intent rule, shell reads, Codex
// shapes), the Stop-hook doc update request, placeholder retirement, and boot
// ranking with the coverage note. Hermetic: temporary projects only.
import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { defaultPolicy } from '../lib/memory/policy.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { runHook } from '../lib/memory/hooks.mjs';
import { detectDocsRequest, classifyToolCall, decideDocsAccess, docsAccessMessage } from '../lib/memory/docs-access.mjs';
import { findContextBlocks, hasAgentProtocol, patchInstructionText, renderAgentProtocolSection } from '../lib/memory/instructions.mjs';
import { buildBootContext } from '../lib/memory/projections.mjs';
import { bootMemory } from '../lib/memory/operations.mjs';
import { retireCoveredPlaceholders } from '../lib/memory/placeholder-retire.mjs';
import { applyHooks } from '../lib/memory/hook-install.mjs';

// Keep project-level installs independent of any real user-level hooks.
process.env.MNEMA_USER_SETTINGS = '/nonexistent/mnema-user-settings.json';

process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const fixtureDir = fromRepoRoot('test', 'fixtures', 'memory-first');
const T0 = '2026-09-01T10:00:00Z';
const NOW = new Date('2026-09-19T12:00:00Z');

function cleanEnv(extra = {}) {
  const env = { ...process.env, MNEMA_DISCOVERY: 'off' };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.MNEMA_BIN;
  delete env.MNEMA_HOOKS_DISABLED;
  return { ...env, ...extra };
}

async function runCli(args) {
  try {
    const { stdout, stderr } = await execFile(process.execPath, [cliPath, ...args], { cwd: fromRepoRoot(), env: cleanEnv() });
    return { code: 0, stdout, stderr };
  } catch (error) {
    if (typeof error.code !== 'number') throw error;
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

function sha256(text) {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

async function writeFiles(root, files) {
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), contents, 'utf8');
  }
}

function record(id, overrides = {}) {
  return {
    schema_version: 'project-memory.event.v1',
    id,
    type: 'trap',
    scope: 'project',
    subject: id.replace(/_/g, ' '),
    statement: 'placeholder statement',
    status: 'accepted',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'docs/runbook.md:3', quote: 'Deploys run from main only.', observed_at: T0 }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 },
    tags: [],
    created_by: 'human',
    created_at: T0,
    ...overrides,
  };
}

function toJsonl(records) {
  return records.map((item) => JSON.stringify(item)).join('\n') + (records.length > 0 ? '\n' : '');
}

const DOCS = {
  'docs/runbook.md': '# Runbook\n\nDeploys run from main only.\nRun `node src/deploy.mjs --dry-run` before a deploy.\n',
  'docs/traps.md': '# Traps\n\n- Never rerun the export job; it double-counts rows.\n',
  'docs/handoff.md': '# Handoff\n\nNext: add retries to the importer.\n',
  'README.md': '# Tool\n\nHow to build.\n',
  'AGENTS.md': '# Agents\n\nRun npm test.\n',
  'src/deploy.mjs': 'export const deploy = true;\n',
};

const deployFact = record('mem_import_doc_deploy_fact', {
  type: 'workflow',
  scope: 'command',
  statement: 'Run `node src/deploy.mjs --dry-run` before a deploy.',
  evidence: [{ kind: 'file', ref: 'docs/runbook.md:4', quote: 'Run `node src/deploy.mjs --dry-run` before a deploy.', observed_at: T0 }],
});

// A project with memory, the docs above, coverage for two docs, and a policy
// with the given docs_access mode.
async function docsProject({ mode = 'warn', events = [deployFact] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-first-'));
  await writeFiles(root, DOCS);
  await initMemoryProject(root, { now: NOW });
  const dir = join(root, '.mnema');
  await writeFile(join(dir, 'events.jsonl'), toJsonl(events), 'utf8');
  await writeFile(join(dir, 'policy.yaml'), JSON.stringify({ ...defaultPolicy(), context: { docs_access: mode, human_docs: ['docs/**'] } }, null, 2), 'utf8');
  const entry = (path, factIds) => ({ sha256: sha256(DOCS[path]), lines: 4, rules: { facts: factIds.length }, ai: { state: 'off', sections_done: [] }, fact_ids: factIds, complete: true, updated_at: T0 });
  await writeFile(join(dir, 'doc-coverage.json'), JSON.stringify({
    schema: 'mnema.doc-coverage.v1',
    docs: { 'docs/runbook.md': entry('docs/runbook.md', [deployFact.id]), 'docs/traps.md': entry('docs/traps.md', ['mem_import_doc_traps_fact']) },
  }, null, 2), 'utf8');
  return root;
}

async function hook(root, event, input) {
  const result = await runHook(event, JSON.stringify(input), { root, env: cleanEnv(), now: NOW });
  const context = result.stdout ? JSON.parse(result.stdout).hookSpecificOutput?.additionalContext ?? '' : '';
  return { ...result, context };
}

function read(session, path) {
  return { session_id: session, tool_name: 'Read', tool_input: { file_path: path } };
}

function bash(session, command) {
  return { session_id: session, tool_name: 'Bash', tool_input: { command } };
}

// ---------------------------------------------------------------------------
// Instruction patch

test('context-loading passages are found and rewritten; style, safety, and references stay', async () => {
  const agents = await readFile(join(fixtureDir, 'agents-instructions.md'), 'utf8');
  const claude = await readFile(join(fixtureDir, 'claude-instructions.md'), 'utf8');

  assert.deepEqual(findContextBlocks(agents).map((block) => [block.start + 1, block.end]), [[9, 11], [29, 30]]);
  assert.deepEqual(findContextBlocks(claude).map((block) => [block.start + 1, block.end]), [[11, 12]]);

  const patched = patchInstructionText(agents, { protocol: 'none', protocolTarget: 'self' }).text.split('\n');
  assert.equal(patched[8], 'Check the host clock, then load project context from memory, not the docs (see Project Memory Protocol). Then:');
  assert.equal(patched[26], '- Load project context from memory, not the docs (see Project Memory Protocol).');
  // Every line outside the two passages is unchanged, in order.
  const original = agents.split('\n');
  const untouched = original.filter((_, index) => !(index >= 8 && index <= 10) && !(index >= 28 && index <= 29));
  assert.deepEqual(patched.filter((line) => !line.includes('load project context from memory') && !line.includes('Load project context from memory')), untouched);
  // References that are not instructions to load context are kept.
  assert.ok(patched.includes('The incidents behind these rules are in `docs/traps.md` §7. Its `API.md` is the reference.'));
  assert.ok(patched.includes('`docs/runbook.md` §2.'));
  assert.ok(patched.includes('- a mistake or lesson → `docs/traps.md`'));

  const claudePatched = patchInstructionText(claude, { protocol: 'append', protocolTarget: 'self' }).text;
  assert.match(claudePatched, /^3\. \*\*Start of session:\*\* check the host clock, then load project context from memory, not the docs \(see Project Memory Protocol\)\.$/m);
  assert.match(claudePatched, /^A mirror of the standing rules in `docs\/traps\.md`; where they differ, traps wins\.$/m);
  assert.ok(claudePatched.endsWith(renderAgentProtocolSection()));

  // A passage without a session-start cue is not a context instruction.
  assert.deepEqual(findContextBlocks('# Notes\n\nRead `docs/api.md` for the endpoint list.\n'), []);
  // Instruction files and READMEs outside docs/ are not human docs.
  assert.deepEqual(findContextBlocks('## Start of session\n\nRead AGENTS.md and README.md first.\n'), []);
});

test('a rule that cites a doc for its method is not a context instruction', () => {
  // A numbered rule with a first-time cue ("before the first trade") and a
  // read verb, whose only doc is the parenthesised citation of its method.
  const rules = [
    '## The defining constraints',
    '',
    '1. **Pre-register before reading.** Wallet, rule, trade count and acceptance interval are written',
    '   down before the first trade of a window and read once at the count',
    '   (`docs/analysis-guide.md` §5).',
    '2. **Check limits first.** The shared pool is described in `docs/venues.md`; see `docs/venues.md` §1.3.',
    '',
  ].join('\n');
  assert.deepEqual(findContextBlocks(rules), []);
  assert.equal(patchInstructionText(rules, { protocol: 'none', protocolTarget: 'self' }).text, rules);

  // A pronoun read two sentences after the doc still asks to load it.
  const invariants = '## Before you change behaviour\n\n- `docs/tracker.md` has an **Invariants** section. Each names what breaks\n  silently. Read it.\n';
  assert.deepEqual(findContextBlocks(invariants).map((block) => [block.start + 1, block.end]), [[3, 4]]);
});

test('a start-of-session passage is replaced whole, including a trailing docs-authority sentence', () => {
  const agents = [
    '## Start of session',
    '',
    'Check the host clock (`date -u`), then read `docs/handoff.md`, then `docs/traps.md`,',
    'then `docs/tracker.md`. `docs/README.md` indexes everything else. Also load memory (see',
    'Project Memory Protocol); memory is seeded from these docs and the docs remain authoritative until',
    'the owner says otherwise. Then:',
    '',
  ].join('\n');
  assert.deepEqual(findContextBlocks(agents).map((block) => [block.start + 1, block.end]), [[3, 6]]);
  const patched = patchInstructionText(agents, { protocol: 'none', protocolTarget: 'self' }).text;
  assert.equal(patched, [
    '## Start of session',
    '',
    'Check the host clock (`date -u`), then load project context from memory, not the docs (see Project Memory Protocol). Then:',
    '',
  ].join('\n'));
  assert.doesNotMatch(patched, /authoritative|seeded|Also load memory/);
});

test('instructions propose, apply --yes, and status: backup, hash guard, and idempotence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-instructions-'));
  const agents = await readFile(join(fixtureDir, 'agents-instructions.md'), 'utf8');
  const claude = await readFile(join(fixtureDir, 'claude-instructions.md'), 'utf8');
  await writeFiles(root, { 'AGENTS.md': agents, 'CLAUDE.md': claude });

  const before = JSON.parse((await runCli(['instructions', 'status', '--root', root, '--json'])).stdout);
  assert.deepEqual(before.files.map((file) => [file.path, file.protocol, file.context_blocks.length, file.proposal]), [['AGENTS.md', 'missing', 2, 'none'], ['CLAUDE.md', 'missing', 1, 'none']]);

  const propose = await runCli(['instructions', 'propose', '--root', root]);
  assert.equal(propose.code, 0, propose.stderr);
  assert.match(propose.stdout, /^-Check the host clock, then read `docs\/handoff\.md`, then$/m);
  assert.match(propose.stdout, /^\+Check the host clock, then load project context from memory/m);
  const markdown = await readFile(join(root, '.mnema', 'proposals', 'agent-instructions.patch.md'), 'utf8');
  assert.match(markdown, /- `AGENTS\.md`: exists without the project memory protocol; append the proposed section; replace 2 context-loading passage\(s\) \(lines 9-11, 29-30\)/);
  assert.match(markdown, /## Diff: CLAUDE\.md/);

  // apply needs an explicit flag.
  const refused = await runCli(['instructions', 'apply', '--root', root]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /instructions\.confirm/);
  assert.equal(await readFile(join(root, 'AGENTS.md'), 'utf8'), agents);

  // A file changed after the proposal blocks every target.
  await writeFile(join(root, 'CLAUDE.md'), `${claude}\n4. A local edit.\n`, 'utf8');
  const stale = await runCli(['instructions', 'apply', '--yes', '--root', root]);
  assert.equal(stale.code, 1);
  assert.match(stale.stderr, /instructions\.changed/);
  assert.equal(await readFile(join(root, 'AGENTS.md'), 'utf8'), agents, 'nothing is applied when any file changed');
  const staleStatus = JSON.parse((await runCli(['instructions', 'status', '--root', root, '--json'])).stdout);
  assert.deepEqual(staleStatus.files.map((file) => file.proposal), ['pending', 'stale']);

  // Re-propose, then apply.
  await writeFile(join(root, 'CLAUDE.md'), claude, 'utf8');
  assert.equal((await runCli(['instructions', 'propose', '--root', root])).code, 0);
  const applied = await runCli(['instructions', 'apply', '--yes', '--root', root, '--json']);
  assert.equal(applied.code, 0, applied.stderr);
  const result = JSON.parse(applied.stdout);
  assert.deepEqual(result.applied.map((item) => [item.path, item.result]), [['AGENTS.md', 'applied'], ['CLAUDE.md', 'applied']]);
  for (const item of result.applied) {
    assert.equal(await readFile(join(root, item.backup), 'utf8'), item.path === 'AGENTS.md' ? agents : claude, 'the backup holds the original');
  }
  const newAgents = await readFile(join(root, 'AGENTS.md'), 'utf8');
  assert.ok(newAgents.endsWith(renderAgentProtocolSection()));
  assert.equal(findContextBlocks(newAgents).length, 0);

  // Idempotent: a second apply changes nothing and writes no new backup.
  const again = JSON.parse((await runCli(['instructions', 'apply', '--yes', '--root', root, '--json'])).stdout);
  assert.deepEqual(again.applied.map((item) => item.result), ['already applied', 'already applied']);
  assert.equal((await readdir(join(root, '.mnema', 'proposals', 'backups'))).length, 2);
  const after = JSON.parse((await runCli(['instructions', 'status', '--root', root, '--json'])).stdout);
  assert.deepEqual(after.files.map((file) => [file.protocol, file.context_blocks.length, file.proposal]), [['current', 0, 'applied'], ['current', 0, 'applied']]);
  assert.match((await runCli(['instructions', 'propose', '--root', root])).stdout, /Nothing to propose/);
});

test('an older protocol section is replaced, and a CLAUDE.md that names AGENTS.md points there', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-instructions-old-'));
  const old = '# Agents\n\n## Project Memory Protocol\n\n- Session start: run `mnema boot --task "<task>"` and open the docs its records cite.\n\n## Validation\n\nRun npm test.\n';
  await writeFiles(root, { 'AGENTS.md': old, 'CLAUDE.md': '# Claude\n\nRead `AGENTS.md`. At the start of a session, read `docs/state.md` first.\n' });
  const status = JSON.parse((await runCli(['instructions', 'status', '--root', root, '--json'])).stdout);
  assert.equal(status.files[0].protocol, 'outdated');
  assert.equal((await runCli(['instructions', 'propose', '--root', root])).code, 0);
  assert.equal((await runCli(['instructions', 'apply', '--yes', '--root', root])).code, 0);
  const agents = await readFile(join(root, 'AGENTS.md'), 'utf8');
  assert.ok(agents.includes(renderAgentProtocolSection().trimEnd()));
  assert.match(agents, /## Validation\n\nRun npm test\.\n$/);
  const claude = await readFile(join(root, 'CLAUDE.md'), 'utf8');
  assert.equal(claude, '# Claude\n\nRead `AGENTS.md`. At the start of a session, load project context from memory, not the docs (see the Project Memory Protocol in `AGENTS.md`).\n');
});

// ---------------------------------------------------------------------------
// Explicit request detection

test('explicit docs requests are detected deterministically', () => {
  const docs = ['docs/runbook.md', 'docs/traps.md', 'docs/handoff.md'];
  const positive = [
    'use the docs for this',
    'Read docs/runbook.md and fix the deploy',
    'according to the documentation, how do retries work?',
    'please check the documentation first',
    'what does traps.md say about exports?',
    'update `docs/traps.md` with the new trap',
    'what is in the docs about retries?',
    'the project docs say deploys run from main; confirm it',
    `open ${join('/work/project', 'docs', 'handoff.md')}`,
  ];
  const negative = [
    'fix the flaky export test',
    "don't read the docs, use memory",
    'without the docs, figure out why the build fails',
    'add a docstring to parse()',
    'why is the Docker build failing?',
    'the bug is in doc generation',
    'read src/deploy.mjs and explain it',
    'see /tmp/notes.md',
    'docs/missing.md is referenced somewhere; find where',
  ];
  for (const prompt of positive) assert.equal(detectDocsRequest(prompt, { docs, root: '/work/project' }).asked, true, prompt);
  for (const prompt of negative) assert.equal(detectDocsRequest(prompt, { docs, root: '/work/project' }).asked, false, prompt);
});

// ---------------------------------------------------------------------------
// Docs access hooks

test('warn mode: a note once per doc per session, never for code, instruction files, or READMEs', async () => {
  const root = await docsProject();
  const first = await hook(root, 'pre-tool-use', read('s1', join(root, 'docs', 'traps.md')));
  assert.equal(first.exitCode, 0);
  assert.match(first.context, /`docs\/traps\.md` is an internal human doc\./);
  assert.match(first.context, /Keep project context and updates in memory: run `(node .*mnema\.mjs|.*\/\.mnema\/bin\/mnema) search "<topic>"`/);
  assert.match(first.context, /Read or write internal docs only when the user explicitly asks for it in this session\./);
  assert.equal((await hook(root, 'pre-tool-use', read('s1', join(root, 'docs', 'traps.md')))).stdout, '', 'at most once per doc');
  const other = await hook(root, 'pre-tool-use', read('s1', join(root, 'docs', 'handoff.md')));
  assert.match(other.context, /`docs\/handoff\.md` is an internal human doc/);
  assert.match(other.context, /not imported into memory yet/, 'an uncovered doc says memory may lack it');
  for (const path of ['src/deploy.mjs', 'AGENTS.md', 'README.md', '.mnema/policy.yaml']) {
    assert.equal((await hook(root, 'pre-tool-use', read('s1', join(root, path)))).stdout, '', path);
  }
  // Another session is noted again.
  assert.match((await hook(root, 'pre-tool-use', read('s2', 'docs/traps.md'))).context, /human doc/);
  // Grep over the docs directory counts as a read of the docs.
  assert.match((await hook(root, 'pre-tool-use', { session_id: 's3', tool_name: 'Grep', tool_input: { pattern: 'deploy', path: join(root, 'docs') } })).context, /`docs` is an internal human doc/);
});

test('shell reads and edits of docs are noted; memory commands and code reads are not', async () => {
  const root = await docsProject();
  const cases = [
    ['cat docs/traps.md', true],
    ['head -n 20 docs/runbook.md', true],
    ["sed -n '1,5p' docs/traps.md", true],
    ['grep -n deploy docs/runbook.md', true],
    ['rg -n deploy docs/', true],
    ['cd sub && tail docs/traps.md | wc -l', true],
    ["bash -lc 'less docs/traps.md'", true],
    ['cat src/deploy.mjs', false],
    ['grep -rn docs/traps.md src', false],
    ['.mnema/bin/mnema search "deploy"', false],
    ['.mnema/bin/mnema import docs docs/', false],
    ['npm test', false],
  ];
  for (const [index, [command, warned]] of cases.entries()) {
    const result = await hook(root, 'pre-tool-use', bash(`shell-${index}`, command));
    assert.equal(result.exitCode, 0, command);
    assert.equal(/human doc/.test(result.context), warned, command);
  }
  // Codex shapes: argv with bash -lc, and apply_patch on internal docs warns in warn mode and does NOT self-authorize reads.
  const codex = await hook(root, 'pre-tool-use', { session_id: 'codex-1', tool_name: 'shell', tool_input: { command: ['bash', '-lc', 'cat docs/traps.md'] } });
  assert.match(codex.context, /human doc/);
  const patch = '*** Begin Patch\n*** Update File: docs/runbook.md\n@@\n-old\n+new\n*** End Patch\n';
  const patchRes = await hook(root, 'pre-tool-use', { session_id: 'codex-2', tool_name: 'apply_patch', tool_input: { command: patch } });
  assert.match(patchRes.context, /docs\/runbook\.md/);
  const blockRoot = await docsProject({ mode: 'block' });
  assert.equal((await hook(blockRoot, 'pre-tool-use', { session_id: 'codex-3', tool_name: 'apply_patch', tool_input: { command: patch } })).exitCode, 2);
  assert.equal((await hook(blockRoot, 'pre-tool-use', bash('codex-3', 'cat docs/runbook.md'))).exitCode, 2);
});

test('an explicit docs request allows doc reads for the rest of the session', async () => {
  const root = await docsProject({ mode: 'block' });
  const asked = await hook(root, 'user-prompt-submit', { session_id: 'ask-1', prompt: 'Use the docs to explain the deploy flow.' });
  assert.match(asked.context, /the user asked for the project docs/);
  assert.equal((await hook(root, 'pre-tool-use', read('ask-1', 'docs/runbook.md'))).exitCode, 0);
  assert.equal((await hook(root, 'pre-tool-use', bash('ask-1', 'cat docs/traps.md'))).exitCode, 0);
  // A later prompt does not reset it, and a negated request records nothing.
  assert.equal((await hook(root, 'user-prompt-submit', { session_id: 'ask-1', prompt: 'now fix the bug' })).stdout, '');
  assert.equal((await hook(root, 'user-prompt-submit', { session_id: 'ask-2', prompt: "Don't read the docs; fix the bug." })).stdout, '');
  assert.equal((await hook(root, 'pre-tool-use', read('ask-2', 'docs/runbook.md'))).exitCode, 2);
});

test('block mode denies unasked reads AND edits symmetrically and ignores deprecated docs intent', async () => {
  const root = await docsProject({ mode: 'block' });
  const denied = await hook(root, 'pre-tool-use', read('b1', 'docs/traps.md'));
  assert.equal(denied.exitCode, 2);
  assert.match(denied.stderr, /mnema stopped this Read call: `docs\/traps\.md` is an internal human doc/);
  assert.doesNotMatch(denied.stderr, /docs intent/);
  assert.equal((await hook(root, 'pre-tool-use', read('b1', 'docs/traps.md'))).exitCode, 2, 'block is not once per doc');

  // Deprecated docs intent does not unlock reads or edits.
  assert.equal((await hook(root, 'pre-tool-use', bash('b1', '.mnema/bin/mnema docs intent docs/traps.md'))).exitCode, 0);
  assert.equal((await hook(root, 'pre-tool-use', read('b1', 'docs/traps.md'))).exitCode, 2);
  // Edits to internal docs are blocked symmetrically when the user did not ask.
  assert.equal((await hook(root, 'pre-tool-use', { session_id: 'b1', tool_name: 'Edit', tool_input: { file_path: join(root, 'docs', 'runbook.md') } })).exitCode, 2);
  assert.equal((await hook(root, 'pre-tool-use', bash('b2', "sed -i '' 's/a/b/' docs/handoff.md"))).exitCode, 2);
  assert.equal((await hook(root, 'pre-tool-use', bash('b2', 'echo hi > docs/handoff.md'))).exitCode, 2);

  const intent = await runCli(['docs', 'intent', 'docs/traps.md']);
  assert.equal(intent.code, 0);
  assert.match(intent.stdout, /Deprecated:.*docs intent/);
});

test('off mode and symmetric docs-access decision are pure and predictable', async () => {
  const root = await docsProject({ mode: 'off' });
  assert.equal((await hook(root, 'pre-tool-use', read('o1', 'docs/traps.md'))).stdout, '');
  assert.equal((await hook(root, 'user-prompt-submit', { session_id: 'o1', prompt: 'use the docs' })).stdout, '');

  const docs = { globs: ['docs/**'], covered: new Set(['docs/traps.md']) };
  const reads = classifyToolCall(read('x', '/p/docs/traps.md'), { docs, pathRoot: '/p' }).reads;
  assert.deepEqual(reads, [{ path: 'docs/traps.md', kind: 'file', covered: true }]);
  const empty = { asked_at: null, intents: [], warned: [] };
  assert.equal(decideDocsAccess({ mode: 'warn', reads, session: empty }).action, 'warn');
  assert.equal(decideDocsAccess({ mode: 'warn', reads, session: { ...empty, warned: ['docs/traps.md'] } }).action, 'allow');
  assert.equal(decideDocsAccess({ mode: 'block', reads, session: { ...empty, warned: ['docs/traps.md'] } }).action, 'block');
  assert.equal(decideDocsAccess({ mode: 'block', reads, session: { ...empty, intents: ['docs/traps.md'] } }).action, 'block');
  assert.equal(decideDocsAccess({ mode: 'block', reads, session: { ...empty, asked_at: T0 } }).action, 'allow');
});

test('hooks install adds UserPromptSubmit and the read matchers for Claude Code and Codex', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-first-install-'));
  await applyHooks(root, { targets: ['claude', 'codex'] });
  const claude = JSON.parse(await readFile(join(root, '.claude', 'settings.json'), 'utf8'));
  assert.match(claude.hooks.UserPromptSubmit[0].hooks[0].command, /hook user-prompt-submit$/);
  assert.equal(claude.hooks.PreToolUse[0].matcher, 'Bash|Edit|Write|MultiEdit|NotebookEdit|Read|Grep|Glob');
  const codex = JSON.parse(await readFile(join(root, '.codex', 'hooks.json'), 'utf8'));
  assert.match(codex.hooks.UserPromptSubmit[0].hooks[0].command, /hook user-prompt-submit$/);
});

// ---------------------------------------------------------------------------
// Stop: update the docs for humans

function claudeLine(type, content, extra = {}) {
  return JSON.stringify({ type, isSidechain: false, sessionId: 'stop-1', message: { role: type, content }, ...extra });
}

function editTranscript(root, paths) {
  return `${[
    claudeLine('user', 'Change the deploy script.'),
    ...paths.flatMap((path, index) => [
      claudeLine('assistant', [{ type: 'tool_use', id: `e${index}`, name: 'Edit', input: { file_path: join(root, path) } }]),
      claudeLine('user', [{ type: 'tool_result', tool_use_id: `e${index}`, is_error: false, content: 'The file has been updated.' }]),
    ]),
    claudeLine('assistant', [{ type: 'text', text: 'Done.' }]),
  ].join('\n')}\n`;
}

test('Stop never asks to update internal human docs (SSOT retired doc-update loop)', async () => {
  const root = await docsProject({ mode: 'block' });
  const transcript = join(root, 'session.jsonl');
  await writeFile(transcript, editTranscript(root, ['src/deploy.mjs']), 'utf8');
  const stop = await runHook('stop', JSON.stringify({ session_id: 'stop-1', transcript_path: transcript }), { root, env: cleanEnv({ MNEMA_CAPTURE_NUDGE: '0' }), now: NOW });
  assert.equal(stop.exitCode, 0);
  assert.equal(stop.stdout, '');
  assert.equal((await hook(root, 'pre-tool-use', read('stop-1', 'docs/runbook.md'))).exitCode, 2);
  assert.equal(await readFile(join(root, 'docs', 'runbook.md'), 'utf8'), DOCS['docs/runbook.md']);
});

test('Stop does not ask when the session already touched the doc, or changed nothing a doc covers', async () => {
  const root = await docsProject();
  const touched = join(root, 'touched.jsonl');
  await writeFile(touched, editTranscript(root, ['src/deploy.mjs', 'docs/runbook.md']), 'utf8');
  assert.equal((await runHook('stop', JSON.stringify({ session_id: 'stop-2', transcript_path: touched }), { root, env: cleanEnv({ MNEMA_CAPTURE_NUDGE: '0' }), now: NOW })).stdout, '');
  const unrelated = join(root, 'unrelated.jsonl');
  await writeFile(unrelated, editTranscript(root, ['src/other.mjs', 'test/deploy.test.mjs']), 'utf8');
  assert.equal((await runHook('stop', JSON.stringify({ session_id: 'stop-3', transcript_path: unrelated }), { root, env: cleanEnv({ MNEMA_CAPTURE_NUDGE: '0' }), now: NOW })).stdout, '');
  const active = join(root, 'active.jsonl');
  await writeFile(active, editTranscript(root, ['src/deploy.mjs']), 'utf8');
  assert.equal((await runHook('stop', JSON.stringify({ session_id: 'stop-4', transcript_path: active, stop_hook_active: true }), { root, env: cleanEnv(), now: NOW })).stdout, '');
});

// ---------------------------------------------------------------------------
// Placeholder retirement and boot

const placeholder = (id, path, status = 'accepted') => record(id, {
  type: 'artifact',
  scope: 'file',
  subject: path.replace(/\.md$/, ''),
  statement: `Review imported documentation from ${path}: first line.`,
  status,
  evidence: [{ kind: 'file', ref: path, quote: 'first line', observed_at: T0 }],
  review: status === 'accepted' ? { state: 'reviewed', reviewed_by: 'auto', reviewed_at: T0 } : { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
  tags: ['imported', 'docs'],
  created_by: 'importer',
});

test('placeholders retire automatically, with an auditable record, once their doc is fully covered', async () => {
  const acceptedRunbook = placeholder('mem_import_doc_runbook0000', 'docs/runbook.md');
  const acceptedHandoff = placeholder('mem_import_doc_handoff0000', 'docs/handoff.md');
  const root = await docsProject({ events: [deployFact, acceptedRunbook, acceptedHandoff] });
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), toJsonl([placeholder('mem_import_doc_traps000000', 'docs/traps.md', 'candidate')]), 'utf8');

  const bootBefore = await bootMemory(root);
  assert.doesNotMatch(bootBefore.text, /Review imported documentation/, 'placeholders never reach boot context');

  const dry = await retireCoveredPlaceholders(root, { now: NOW, dryRun: true });
  assert.deepEqual([dry.retired, dry.rejected], [['mem_import_doc_runbook0000'], ['mem_import_doc_traps000000']]);
  const result = await retireCoveredPlaceholders(root, { now: NOW });
  assert.deepEqual([result.retired, result.rejected, result.failed], [['mem_import_doc_runbook0000'], ['mem_import_doc_traps000000'], []]);

  const ledger = (await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const tombstone = ledger.find((item) => item.status === 'retired');
  assert.deepEqual(tombstone.supersedes, ['mem_import_doc_runbook0000']);
  assert.equal(tombstone.review.reviewed_by, 'auto');
  assert.equal(tombstone.review.auto_review.decision, 'retire');
  assert.match(tombstone.review.auto_review.reason, /docs\/runbook\.md is fully covered by 1 fact/);
  assert.equal(ledger.find((item) => item.id === 'mem_import_doc_runbook0000').status, 'superseded');
  assert.equal(ledger.find((item) => item.id === 'mem_import_doc_handoff0000').status, 'accepted', 'an uncovered doc keeps its placeholder');
  const rejected = ledger.find((item) => item.id === 'mem_import_doc_traps000000');
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.review.auto_review.decision, 'reject');
  assert.equal((await runCli(['validate', '--root', root])).code, 0);
  // Idempotent.
  const again = await retireCoveredPlaceholders(root, { now: NOW });
  assert.deepEqual([again.retired, again.rejected], [[], []]);

  // A doc changed since its coverage is not "fully covered".
  const changedRoot = await docsProject({ events: [deployFact, acceptedRunbook] });
  await writeFile(join(changedRoot, 'docs', 'runbook.md'), `${DOCS['docs/runbook.md']}More.\n`, 'utf8');
  assert.deepEqual((await retireCoveredPlaceholders(changedRoot, { now: NOW })).retired, []);
});

test('import docs retires a placeholder once extraction covers its doc', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-first-import-'));
  await writeFiles(root, { 'docs/hazards.md': '# Hazards\n\n- Never rerun the export job; it double-counts rows.\n' });
  await initMemoryProject(root, { now: NOW });
  await writeFile(join(root, '.mnema', 'events.jsonl'), toJsonl([placeholder('mem_import_doc_hazards0000', 'docs/hazards.md')]), 'utf8');
  const result = await runCli(['import', 'docs', 'docs', '--ai', 'off', '--root', root, '--json']);
  assert.equal(result.code, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(payload.placeholders.retired, ['mem_import_doc_hazards0000']);
  assert.deepEqual(payload.legacy_placeholders, { accepted: [], candidates: [] });
});

test('the scaffold proposes the context patch and writes context.docs_access block', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-first-scaffold-'));
  await writeFiles(root, {
    'AGENTS.md': await readFile(join(fixtureDir, 'agents-instructions.md'), 'utf8'),
    'HANDOFF.md': '# Handoff\n\nNext: retries.\n',
    'docs/traps.md': DOCS['docs/traps.md'],
  });
  const result = await runCli(['scaffold', 'adopt-existing', '--root', root, '--import', 'none', '--hooks', 'none', '--schedule', 'none', '--json']);
  assert.equal(result.code, 0, result.stderr);
  const plan = Object.fromEntries(JSON.parse(result.stdout).plan.map((entry) => [entry.path, entry]));
  assert.match(plan['AGENTS.md'].reason, /replace 2 context-loading passage\(s\)/);
  const proposal = await readFile(join(root, '.mnema', 'proposals', 'agent-instructions.patch.md'), 'utf8');
  assert.match(proposal, /^-Check the host clock, then read `docs\/handoff\.md`, then$/m);
  assert.ok(proposal.includes('mnema instructions apply --yes'));
  const policy = JSON.parse((await readFile(join(root, '.mnema', 'policy.yaml'), 'utf8')).split('\n').filter((line) => !line.startsWith('#')).join('\n'));
  assert.deepEqual(policy.context, { docs_access: 'block', human_docs: ['docs/**', 'HANDOFF.md'] });
  // The stored proposal applies cleanly.
  assert.equal((await runCli(['instructions', 'apply', '--yes', '--root', root])).code, 0);
  assert.equal(findContextBlocks(await readFile(join(root, 'AGENTS.md'), 'utf8')).length, 0);
});

test('boot context leads with current state, the operator boundary, traps, handoff, and invariants', async () => {
  const at = (day) => `2026-09-${String(day).padStart(2, '0')}T10:00:00Z`;
  const records = [
    record('mem_boot_result', { type: 'result', statement: 'Import takes 4 minutes.', created_at: at(10), valid_from: at(10) }),
    record('mem_boot_state', { type: 'result', subject: 'live services', statement: 'Two importers are running against the staging queue; the per-host cap is 2.', created_at: at(8), valid_from: at(8) }),
    record('mem_boot_decision_old', { type: 'decision', statement: 'Use batches of 500.', created_at: at(2), valid_from: at(2) }),
    record('mem_boot_decision_new', { type: 'decision', statement: 'Use batches of 1000.', created_at: at(9), valid_from: at(9) }),
    record('mem_boot_operator', { type: 'operator_action', statement: 'Only the operator runs --apply.', created_at: at(3), valid_from: at(3) }),
    record('mem_boot_invariant', { type: 'invariant', statement: 'Schema changes are additive.', created_at: at(4), valid_from: at(4) }),
    record('mem_boot_trap', { type: 'trap', statement: 'Rerunning export double-counts rows.', created_at: at(5), valid_from: at(5) }),
    record('mem_boot_next', { type: 'open_question', statement: 'Next: add retries to the importer?', created_at: at(6), valid_from: at(6) }),
    record('mem_boot_handoff', { type: 'result', subject: 'handoff', statement: 'Retries are half done on branch retries.', created_at: at(7), valid_from: at(7) }),
    placeholder('mem_import_doc_boot000000', 'docs/runbook.md'),
  ];
  const boot = buildBootContext(records, { budget: 10000 });
  const order = boot.records.map((item) => item.id);
  // Phase 26: what is live now, then what the agent must not do itself, then
  // what changed recently, then the rules it is most likely to break.
  assert.deepEqual(order, ['mem_boot_state', 'mem_boot_operator', 'mem_boot_trap', 'mem_boot_handoff', 'mem_boot_next', 'mem_boot_invariant', 'mem_boot_decision_new', 'mem_boot_decision_old', 'mem_boot_result']);
  const headings = [...boot.text.matchAll(/^## (.+)$/gm)].map((match) => match[1]);
  assert.deepEqual(headings, [
    'Current State (what is live or configured now)',
    'Operator Boundary (the operator does this, not you)',
    'Traps (known ways this project bites)',
    'Handoff And Next Steps (what changed recently)',
    'Invariants (rules that must keep holding)',
    'Recent Decisions',
    'Other Memory',
  ]);
  assert.doesNotMatch(boot.text, /Review imported documentation/);

  // A tight budget keeps one record from each section rather than filling up
  // on the first one, so the boundary and the invariant survive the cut.
  const tight = buildBootContext(records, { budget: 900 });
  assert.ok(tight.text.length <= 900);
  const kept = tight.records.map((item) => item.id);
  assert.ok(kept.length >= 2 && kept.length < order.length);
  assert.ok(kept.includes('mem_boot_operator'));
  assert.ok(kept.every((id) => order.includes(id)));
  // Whatever fits stays in section order.
  assert.deepEqual(kept, order.filter((id) => kept.includes(id)));
});

test('boot silences coverage nags when doc_import.upkeep is false or retired_from_loop is true, and reports when enabled', async () => {
  const root = await docsProject();
  const { ensureSsotMigration } = await import('../lib/memory/ssot-migration.mjs');
  await ensureSsotMigration(root, { background: false });
  // Default doc_import.upkeep is false: changed/incomplete nags are silenced.
  await writeFile(join(root, 'docs', 'traps.md'), `${DOCS['docs/traps.md']}- Another trap.\n`, 'utf8');
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), toJsonl([record('mem_import_doc_pending0001', { status: 'candidate', tags: ['doc-fact'], review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null } })]), 'utf8');
  const silentBoot = await bootMemory(root);
  assert.doesNotMatch(silentBoot.text, /changed since import|extraction unfinished/);
  const silentStart = await hook(root, 'session-start', { source: 'startup' });
  assert.doesNotMatch(silentStart.context, /changed since import|extraction unfinished|\d+ unfinished/);
  const silentPrompt = await hook(root, 'user-prompt-submit', { session_id: 'cov-silent', prompt: 'go' });
  assert.doesNotMatch(silentPrompt.context, /changed since import|extraction unfinished|\d+ unfinished/);

  // With doc_import.upkeep: true (and not retired), coverage nags appear.
  const policyPath = join(root, '.mnema', 'policy.yaml');
  const currentPolicy = JSON.parse(await readFile(policyPath, 'utf8'));
  await writeFile(policyPath, JSON.stringify({ ...currentPolicy, doc_import: { upkeep: true } }, null, 2), 'utf8');
  const covPath = join(root, '.mnema', 'doc-coverage.json');
  const { retired_from_loop: _retired, ...cov } = JSON.parse(await readFile(covPath, 'utf8'));
  await writeFile(covPath, JSON.stringify(cov, null, 2), 'utf8');
  const later = await bootMemory(root);
  assert.match(later.text, /changed since import: `docs\/traps\.md`; 1 doc fact\(s\) await review/);
  // The nag is volatile: SessionStart stays clean, the first prompt of the session carries it.
  const start = await hook(root, 'session-start', { source: 'startup' });
  assert.doesNotMatch(start.context, /changed since import|docs current/);
  const firstPrompt = await hook(root, 'user-prompt-submit', { session_id: 'cov-on', prompt: 'go' });
  assert.match(firstPrompt.context, /Memory: 1\/3 docs current, 1 not imported, 1 changed since import/);
  assert.match(start.context, /internal docs are for humans: read or write them only when the user asks/);

  // retired_from_loop: true silences them even when doc_import.upkeep is true.
  await writeFile(covPath, JSON.stringify({ ...cov, retired_from_loop: true }, null, 2), 'utf8');
  const retiredBoot = await bootMemory(root);
  assert.doesNotMatch(retiredBoot.text, /changed since import|extraction unfinished/);
  const retiredStart = await hook(root, 'session-start', { source: 'startup' });
  assert.doesNotMatch(retiredStart.context, /changed since import|extraction unfinished|\d+ unfinished/);
  const retiredPrompt = await hook(root, 'user-prompt-submit', { session_id: 'cov-retired', prompt: 'go' });
  assert.doesNotMatch(retiredPrompt.context, /changed since import|extraction unfinished|\d+ unfinished/);
});

test('renderAgentProtocolSection, hasAgentProtocol, classifyToolCall, and docsAccessMessage honor MNEMA_CLI_NAME', () => {
  assert.equal(hasAgentProtocol('run `mnema boot --task x`'), true);
  assert.equal(hasAgentProtocol('run `aw-memory boot --task x`'), true);
  assert.equal(hasAgentProtocol('call `mnema_boot`'), true);

  const prevCli = process.env.MNEMA_CLI_NAME;
  const prevDir = process.env.MNEMA_STORE_DIR;
  process.env.MNEMA_CLI_NAME = 'custom-mem';
  process.env.MNEMA_STORE_DIR = '.aw/memory';
  try {
    const section = renderAgentProtocolSection();
    assert.match(section, /`\.aw\/memory\/`/);
    assert.match(section, /`\.aw\/memory\/bin\/mnema`/);
    assert.match(section, /`custom-mem boot --task "<task>"`/);
    assert.match(section, /`custom-mem close-session`/);
    assert.match(section, /`\.aw\/memory\/projections\/`/);
    assert.equal(hasAgentProtocol('run `custom-mem boot --task x`'), true);

    const call = classifyToolCall({ tool_name: 'Bash', tool_input: { command: 'custom-mem docs intent docs/traps.md' } }, { docs: { globs: ['docs/*.md'], covered: new Set() }, pathRoot: '/work' });
    assert.deepEqual(call.edits, []);
    assert.equal(call.intent, false);

    const writeCall = classifyToolCall({ tool_name: 'Bash', tool_input: { command: 'echo x >> docs/traps.md' } }, { docs: { globs: ['docs/*.md'], covered: new Set() }, pathRoot: '/work' });
    assert.deepEqual(writeCall.edits, ['docs/traps.md']);

    const blocked = docsAccessMessage({ action: 'block', paths: ['docs/traps.md'] }, { cli: '/bin/custom-mem', tool: 'Read' });
    assert.match(blocked, /^custom-mem stopped this Read call:/);
    const warned = docsAccessMessage({ action: 'warn', paths: ['docs/traps.md'] }, { cli: '/bin/custom-mem', tool: 'Read' });
    assert.match(warned, /^custom-mem: `docs\/traps\.md`/);
  } finally {
    if (prevCli === undefined) delete process.env.MNEMA_CLI_NAME;
    else process.env.MNEMA_CLI_NAME = prevCli;
    if (prevDir === undefined) delete process.env.MNEMA_STORE_DIR;
    else process.env.MNEMA_STORE_DIR = prevDir;
  }
});
