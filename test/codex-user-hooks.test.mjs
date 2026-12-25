import { execFileSync } from 'node:child_process';
import { appendFile, link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { applyHooks, applyUserHooks, stableNodePath } from '../lib/memory/hook-install.mjs';
import { describeCodexHookObservations, readCodexHookObservations } from '../lib/memory/codex-hook-observations.mjs';
import { writeAttempt } from '../lib/memory/attempts.mjs';
import { triggerAutoReview } from '../lib/memory/auto-review.mjs';
import { PROMPT_CONTEXT_BUDGET, runHook, SESSION_START_DELTA_LINE } from '../lib/memory/hooks.mjs';
import { loadValidatedCorpus } from '../lib/memory/operations.mjs';
import { defaultPolicy } from '../lib/memory/policy.mjs';
import { MEMORY_DATA_NOTICE } from '../lib/memory/projections.mjs';
import { writeStageOrHandoff } from '../lib/memory/stage-handoff.mjs';
import { initMemoryProject, readMemoryCorpus } from '../lib/memory/store.mjs';
import { withCacheLock, withMemoryLock } from '../lib/memory/write-layer.mjs';

const cli = fromRepoRoot('bin', 'mnema.mjs');
const noopSpawn = () => ({ on() {}, unref() {} });
process.env.MNEMA_DISCOVERY = 'off';

function cleanEnv() {
  return {
    MNEMA_DISCOVERY: 'off',
    ...(process.env.MNEMA_HOME ? { MNEMA_HOME: process.env.MNEMA_HOME } : {}),
  };
}

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'mnema-codex-hooks-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd, ...args) {
  execFileSync('git', args, { cwd, timeout: 10_000, killSignal: 'SIGKILL' });
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

function hookContext(result, event) {
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stderr, '');
  const output = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(output), ['hookSpecificOutput']);
  assert.equal(output.hookSpecificOutput.hookEventName, event);
  return output.hookSpecificOutput.additionalContext;
}

function cliHooks(action, env, ...extra) {
  return JSON.parse(execFileSync(process.execPath, [cli, 'hooks', action, '--user', '--targets', 'codex', '--json', ...extra], {
    env, encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL',
  }));
}

test('Codex CLI-targeted user installation is byte-stable and touches only its own hooks', async (t) => {
  const dir = await fixture(t);
  const home = join(dir, 'home');
  const codexHome = join(dir, 'custom codex home');
  const settings = join(codexHome, 'hooks.json');
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: codexHome };
  const other = { description: 'User hooks', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo hook stop --codex-user || exit 0' }] }] } };
  await mkdir(codexHome);
  await writeFile(settings, JSON.stringify(other));
  const dryRun = cliHooks('install', env, '--dry-run').changes[0];
  assert.equal(dryRun.target, 'codex');
  assert.equal(dryRun.path, settings);
  assert.deepEqual(await readJson(settings), other);

  assert.equal(cliHooks('install', env).changes[0].result, 'updated');
  const installed = await readFile(settings, 'utf8');
  const hooks = JSON.parse(installed).hooks;
  assert.deepEqual(Object.keys(hooks).sort(), ['PreCompact', 'PreToolUse', 'SessionEnd', 'SessionStart', 'Stop', 'SubagentStart', 'SubagentStop', 'UserPromptSubmit']);
  assert.match(hooks.SessionStart[0].matcher, /\bfork\b/);
  assert.equal(hooks.PreCompact[0].matcher, 'manual|auto');
  assert.equal(hooks.SessionEnd[0].hooks[0].timeout, 3);
  assert.equal(hooks.Stop.at(-1).hooks[0].timeout, 30);
  for (const group of Object.values(hooks)) {
    const mnemaEntry = group.at(-1).hooks[0];
    assert.ok(mnemaEntry.command.includes(stableNodePath()));
    assert.doesNotMatch(mnemaEntry.command, /\$\{MNEMA_BIN|\$\{CLAUDE_PROJECT_DIR/);
    assert.match(mnemaEntry.commandWindows, /-LiteralPath/);
    assert.match(mnemaEntry.commandWindows, /--codex-user.*# MNEMA_CODEX_USER_HOOK$/);
  }

  const legacy = JSON.parse(installed);
  legacy.hooks.SessionEnd[0].hooks[0].timeout = 30;
  const otherSessionEnd = { hooks: [{ type: 'command', command: 'echo user cleanup', timeout: 1 }] };
  legacy.hooks.SessionEnd.unshift(otherSessionEnd);
  await writeFile(settings, JSON.stringify(legacy));
  assert.equal(cliHooks('install', env).changes[0].result, 'updated');
  const upgraded = await readFile(settings, 'utf8');
  hooks.SessionEnd.unshift(otherSessionEnd);
  assert.deepEqual(JSON.parse(upgraded).hooks, hooks);

  assert.equal(cliHooks('install', env).changes[0].result, 'unchanged');
  assert.equal(await readFile(settings, 'utf8'), upgraded);
  await assert.rejects(readFile(join(home, '.claude', 'settings.json')), { code: 'ENOENT' });

  assert.equal(cliHooks('uninstall', env).changes[0].result, 'removed');
  assert.deepEqual(await readJson(settings), { ...other, hooks: { ...other.hooks, SessionEnd: [otherSessionEnd] } });
  assert.equal(cliHooks('uninstall', env).changes[0].result, 'unchanged');
});

test('Codex defaults to the standard user directory and supports an explicit settings path', async (t) => {
  const home = await fixture(t);
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: '' };
  assert.equal(cliHooks('install', env).changes[0].path, join(home, '.codex', 'hooks.json'));
  const explicit = join(home, 'custom.json');
  assert.equal(cliHooks('install', env, '--settings', explicit).changes[0].path, explicit);
  assert.ok((await readJson(explicit)).hooks.SessionStart);
});

test('Codex hooks fail open and use only the hook input checkout', async (t) => {
  const dir = await fixture(t);
  const memoryProject = join(dir, 'memory');
  const ordinaryProject = join(dir, 'ordinary');
  await mkdir(memoryProject);
  await mkdir(ordinaryProject);
  await initMemoryProject(memoryProject);
  await writeFile(join(memoryProject, '.mnema', 'policy.yaml'), JSON.stringify({
    ...defaultPolicy(),
    mode: 'block-capable',
    blocked_commands: ['rm -rf *'],
    context: { docs_access: 'block' },
    upkeep: { catch_up_hours: 1 },
  }));
  const env = { ...cleanEnv(), CLAUDE_PROJECT_DIR: memoryProject };
  const spawned = [];
  const spawnImpl = (...args) => { spawned.push(args); return {}; };
  const options = { codexUser: true, env, cwd: memoryProject, spawnImpl };
  const event = { hook_event_name: 'SessionStart', source: 'startup', session_id: 'session', cwd: ordinaryProject };
  for (const raw of [JSON.stringify(event), '{bad json']) {
    const { exitCode, stdout, stderr } = await runHook('session-start', raw, options);
    assert.deepEqual([exitCode, stdout, stderr], [0, '', '']);
  }
  const actual = { ...event, cwd: memoryProject };
  await writeStageOrHandoff(memoryProject, 'state', 'fixture stage text');
  const shim = join(memoryProject, '.mnema', 'bin', 'mnema');
  await writeFile(shim, '# mnema command shim\necho project-controlled script');
  const start = await runHook('session-start', JSON.stringify(actual), options);
  const context = hookContext(start, 'SessionStart');
  assert.ok(context.startsWith(MEMORY_DATA_NOTICE));
  assert.match(context, /fixture stage text/);
  assert.match(context, /Project memory/i);
  assert.ok(context.includes(cli));
  assert.ok(!context.includes(shim), 'use the installer-owned CLI, not the project shim');
  // User-level hooks start no background work: policy can name commands.
  assert.equal(spawned.length, 0);
  const subagent = await runHook('subagent-start', JSON.stringify({ ...actual, hook_event_name: 'SubagentStart' }), options);
  const subagentContext = hookContext(subagent, 'SubagentStart');
  assert.ok(subagentContext.startsWith(MEMORY_DATA_NOTICE));
  assert.match(subagentContext, /fixture stage text/);
  const legacy = await runHook('session-start', JSON.stringify(actual), { env, cwd: memoryProject, spawnImpl });
  assert.deepEqual(legacy, { exitCode: 0, stdout: '', stderr: '' });
  assert.equal(spawned.length, 1, 'the legacy hook still starts configured upkeep when its card is suppressed');
  assert.ok(spawned[0][1].includes('upkeep'));
  const unpaired = await runHook('session-start', JSON.stringify({ ...actual, session_id: 'legacy-session' }), { env, cwd: memoryProject, spawnImpl });
  assert.ok(!hookContext(unpaired, 'SessionStart').includes(MEMORY_DATA_NOTICE));

  const tool = { ...actual, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm -rf build' } };
  const advisory = await runHook('pre-tool-use', JSON.stringify(tool), options);
  const guardContext = hookContext(advisory, 'PreToolUse');
  assert.ok(guardContext.startsWith(MEMORY_DATA_NOTICE));
  assert.match(guardContext, /rm -rf \*/);
  const original = await runHook('pre-tool-use', JSON.stringify(tool), { env, cwd: memoryProject });
  assert.equal(original.exitCode, 2);

  await mkdir(join(memoryProject, 'docs'));
  await writeFile(join(memoryProject, 'docs', 'guide.md'), 'fixture');
  const read = { ...tool, tool_input: { command: 'cat docs/guide.md' } };
  const docs = await runHook('pre-tool-use', JSON.stringify(read), options);
  const docsContext = hookContext(docs, 'PreToolUse');
  assert.ok(!docsContext.includes(MEMORY_DATA_NOTICE), 'second advisory PreToolUse in same session omits MEMORY_DATA_NOTICE');
  assert.match(docsContext, /docs\/guide\.md/);
  const secondGuard = await runHook('pre-tool-use', JSON.stringify({ ...tool, tool_input: { command: 'rm -rf dist' } }), options);
  const secondGuardContext = hookContext(secondGuard, 'PreToolUse');
  assert.ok(!secondGuardContext.includes(MEMORY_DATA_NOTICE));
  assert.ok(secondGuardContext.length <= 600, `second guard warning ${secondGuardContext.length}`);
  const denied = await runHook('pre-tool-use', JSON.stringify(read), { env, cwd: memoryProject });
  assert.equal(denied.exitCode, 2);
});

test('Codex full boot has one memory data notice before the ledger text', async (t) => {
  const root = await fixture(t);
  await initMemoryProject(root);
  const { markSsotCompactDone } = await import('../lib/memory/ssot-migration.mjs');
  await markSsotCompactDone(root);
  await writeStageOrHandoff(root, 'state', 'fixture stage text');
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify({ ...defaultPolicy(), context: { boot: 'full' } }));
  const input = { hook_event_name: 'SessionStart', cwd: root };
  const result = await runHook('session-start', JSON.stringify(input), { codexUser: true, env: cleanEnv() });
  const context = hookContext(result, 'SessionStart');
  const notice = context.indexOf(MEMORY_DATA_NOTICE);
  assert.ok(notice >= 0 && notice < context.indexOf('fixture stage text'));
  assert.equal(notice, context.lastIndexOf(MEMORY_DATA_NOTICE));
});

test('Codex paired user and project SessionStart in context.boot full emits resume delta despite coverage difference', async (t) => {
  const root = await fixture(t);
  await initMemoryProject(root);
  await mkdir(join(root, 'docs'));
  await writeFile(join(root, 'docs', 'guide.md'), '# Guide\nSome human doc.\n');
  await writeStageOrHandoff(root, 'state', 'full boot paired stage');
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify({
    ...defaultPolicy(),
    context: { boot: 'full', human_docs: ['docs/**'] },
    upkeep: { catch_up_hours: 0 },
  }));
  const now = new Date();
  const base = { hook_event_name: 'SessionStart', session_id: 'paired-full', cwd: root, transcript_path: join(root, 'paired-full.jsonl') };
  const startupUser = await runHook('session-start', JSON.stringify({ ...base, source: 'startup' }), { codexUser: true, env: cleanEnv(), now });
  assert.match(hookContext(startupUser, 'SessionStart'), /full boot paired stage/);
  const startupProjDup = await runHook('session-start', JSON.stringify({ ...base, source: 'startup' }), { codexUser: false, env: cleanEnv(), now });
  assert.deepEqual(startupProjDup, { exitCode: 0, stdout: '', stderr: '' });

  const resumeProj = await runHook('session-start', JSON.stringify({ ...base, source: 'resume' }), { codexUser: false, env: cleanEnv(), now });
  const delta = hookContext(resumeProj, 'SessionStart');
  assert.equal(delta, SESSION_START_DELTA_LINE);
  assert.ok(delta.length <= 120, `delta length ${delta.length}`);
  const resumeUserDup = await runHook('session-start', JSON.stringify({ ...base, source: 'resume' }), { codexUser: true, env: cleanEnv(), now });
  assert.deepEqual(resumeUserDup, { exitCode: 0, stdout: '', stderr: '' });
});

test('Codex user and legacy project SessionStart hooks emit one card per paired start', async (t) => {
  const root = await fixture(t);
  await initMemoryProject(root);
  const { markSsotCompactDone } = await import('../lib/memory/ssot-migration.mjs');
  await markSsotCompactDone(root);
  await writeStageOrHandoff(root, 'state', 'fixture stage text');
  await applyHooks(root, { targets: ['codex'] });
  const projectHooks = join(root, '.codex', 'hooks.json');
  const before = await readFile(projectHooks, 'utf8');
  await applyUserHooks({ target: 'codex', settingsPath: join(root, 'user', 'hooks.json') });

  const now = new Date();
  const input = { hook_event_name: 'SessionStart', source: 'startup', session_id: 'paired', cwd: root, transcript_path: join(root, 'fixture.jsonl') };
  const start = (codexUser, fields = {}, time = now) => runHook('session-start', JSON.stringify({ ...input, ...fields }), { codexUser, env: cleanEnv(), now: time, spawnImpl: noopSpawn });
  const card = (result) => assert.match(hookContext(result, 'SessionStart'), /fixture stage text/);
  const quiet = (result) => assert.deepEqual(result, { exitCode: 0, stdout: '', stderr: '' });

  for (const firstIsUser of [true, false]) {
    card(await start(firstIsUser));
    quiet(await start(!firstIsUser));
  }
  // A lone hook keeps emitting, even if the same session restarts quickly.
  card(await start(false));
  card(await start(false));
  quiet(await start(true));
  card(await start(true));
  const resumed = hookContext(await start(false, { source: 'resume' }), 'SessionStart');
  assert.equal(resumed, SESSION_START_DELTA_LINE);
  assert.ok(resumed.length <= 120);
  quiet(await start(true, { source: 'resume' }));
  card(await start(true, { source: 'compact' }));
  card(await start(false, { source: 'compact', transcript_path: join(root, 'different.jsonl') }));
  card(await start(true, { source: 'compact', transcript_path: join(root, 'different.jsonl') }, new Date(now.getTime() + 120_000)));

  const simultaneous = await Promise.all([start(false, { session_id: 'concurrent' }), start(true, { session_id: 'concurrent' })]);
  card(simultaneous.find(({ stdout }) => stdout !== ''));
  quiet(simultaneous.find(({ stdout }) => stdout === ''));

  // After stage changes, resume emits the full card again.
  await writeStageOrHandoff(root, 'state', 'updated stage after resume');
  const afterStage = hookContext(await start(true, { source: 'resume' }), 'SessionStart');
  assert.match(afterStage, /updated stage after resume/);
  quiet(await start(false, { source: 'resume' }));
  assert.equal(await readFile(projectHooks, 'utf8'), before);
});

test('Codex user hooks cap heavy ledger at 4000 chars (including MEMORY_DATA_NOTICE) and fail open when hook-state is locked', async (t) => {
  const root = await fixture(t);
  await initMemoryProject(root);
  await writeStageOrHandoff(root, 'state', 'heavy codex stage');
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify({
    ...defaultPolicy(),
    mode: 'block-capable',
    blocked_commands: ['rm -rf *'],
  }));
  const T0 = '2026-09-01T10:00:00Z';
  const traps = Array.from({ length: 50 }, (_, i) => ({
    schema_version: 'project-memory.event.v1',
    id: `mem_codex_trap_${String(i).padStart(2, '0')}`,
    type: 'trap',
    scope: 'project',
    subject: `codex trap ${i}`,
    statement: `Trap ${i}: avoid writing directly to data/live/file-${i}.csv without snapshots.`,
    status: 'accepted',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: `docs/t-${i}.md`, quote: 'cited', observed_at: T0 }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 },
    tags: [],
    created_by: 'human',
    created_at: T0,
  }));
  const attempts = Array.from({ length: 200 }, (_, i) => ({
    schema_version: 'project-memory.event.v1',
    id: `mem_codex_att_${String(i).padStart(3, '0')}`,
    type: 'experiment',
    scope: 'project',
    subject: `attempt thread-${i % 8}: Codex heavy idea ${i}`,
    statement: `Codex heavy idea ${i}: CONFIRMED — n=${i + 1} runs, p95 140 ms`,
    status: 'accepted',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'conversation', ref: 'cli: mnema attempt', observed_at: T0 }],
    confidence: 'medium',
    review: { state: 'reviewed', reviewed_by: 'auto', reviewed_at: T0 },
    tags: ['attempt', 'confirmed', 'agent-recorded', `idea-${String(i).padStart(12, '0')}`],
    created_by: 'agent',
    created_at: new Date(Date.parse(T0) + i * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
  }));
  const existing = await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8');
  await writeFile(join(root, '.mnema', 'events.jsonl'), existing + [...traps, ...attempts].map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  const heavyStart = await runHook('session-start', JSON.stringify({
    hook_event_name: 'SessionStart',
    source: 'startup',
    session_id: 'codex-heavy',
    cwd: root,
  }), { codexUser: true, env: cleanEnv(), spawnImpl: () => ({}) });
  const heavyContext = hookContext(heavyStart, 'SessionStart');
  assert.ok(heavyContext.startsWith(MEMORY_DATA_NOTICE));
  assert.ok(heavyContext.length <= 4000, `heavy codex context ${heavyContext.length}`);

  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const lockPromise = withCacheLock(root, 'hook-state', () => held);
  try {
    const lockedStart = await runHook('session-start', JSON.stringify({
      hook_event_name: 'SessionStart',
      source: 'startup',
      session_id: 'codex-locked',
      cwd: root,
    }), { codexUser: true, env: cleanEnv(), spawnImpl: () => ({}) });
    assert.ok(hookContext(lockedStart, 'SessionStart').includes('heavy codex stage'));

    const lockedTool = await runHook('pre-tool-use', JSON.stringify({
      hook_event_name: 'PreToolUse',
      session_id: 'codex-locked',
      cwd: root,
      tool_name: 'Bash',
      tool_input: { command: 'rm -rf build' },
    }), { codexUser: true, env: cleanEnv(), spawnImpl: () => ({}) });
    assert.match(hookContext(lockedTool, 'PreToolUse'), /rm -rf \*/);
  } finally {
    release();
    await lockPromise;
  }
});

test('Codex user boot skips project-configured document coverage scans', async (t) => {
  const dir = await fixture(t);
  const root = join(dir, 'project');
  const external = join(dir, 'external');
  await mkdir(root);
  await mkdir(external);
  await initMemoryProject(root);
  const { ensureSsotMigration } = await import('../lib/memory/ssot-migration.mjs');
  await ensureSsotMigration(root, { background: false });
  await writeStageOrHandoff(root, 'state', 'fixture stage text');
  await writeFile(join(external, 'guide.md'), 'external guide');
  await symlink(external, join(root, 'linked'), 'junction');
  const policy = join(root, '.mnema', 'policy.yaml');
  const start = (event, codexUser, session_id) => runHook(event === 'SessionStart' ? 'session-start' : 'subagent-start', JSON.stringify({ hook_event_name: event, cwd: root, session_id }), { codexUser, env: cleanEnv(), spawnImpl: noopSpawn });
  const firstPrompt = (codexUser, session_id) => runHook('user-prompt-submit', JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: root, session_id, prompt: 'continue' }), { codexUser, env: cleanEnv(), spawnImpl: noopSpawn });
  for (const boot of ['lite', 'full']) {
    await writeFile(policy, JSON.stringify({ ...defaultPolicy(), context: { boot, human_docs: ['linked/guide.md'] }, doc_import: { upkeep: true }, upkeep: { catch_up_hours: 0 } }));
    const trusted = hookContext(await start('SessionStart', false, `trusted-${boot}`), 'SessionStart');
    // Lite coverage is a volatile status note: it moved to the first prompt (turn 0).
    if (boot === 'lite') assert.match(hookContext(await firstPrompt(false, `trusted-${boot}`), 'UserPromptSubmit'), /0\/1 docs current/);
    else assert.match(trusted, /not imported: `linked\/guide\.md`/);
    const user = hookContext(await start('SessionStart', true, `user-${boot}`), 'SessionStart');
    assert.match(user, /fixture stage text/);
    const userPrompt = (await firstPrompt(true, `user-${boot}`)).stdout;
    assert.doesNotMatch(userPrompt, /docs current|Memory coverage:|linked\/guide\.md/);
    assert.doesNotMatch(user, /docs current|Memory coverage:|linked\/guide\.md/);
  }

  // A scan of the configured exact path would fail with a symlink loop.
  if (process.platform !== 'win32') {
    await symlink('loop.md', join(external, 'loop.md'));
    await writeFile(policy, JSON.stringify({ ...defaultPolicy(), context: { human_docs: ['linked/loop.md'] } }));
    const subagent = hookContext(await start('SubagentStart', true), 'SubagentStart');
    assert.match(subagent, /fixture stage text/);
  }
});

test('Codex user Stop captures once alongside a legacy Stop and keeps the project hooks file', async (t) => {
  const root = await fixture(t);
  await initMemoryProject(root);
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify({
    ...defaultPolicy(),
    auto_review: { trigger: ['session-end'], ai: { provider: 'command', command: ['fixture-reviewer'] } },
  }));
  await applyHooks(root, { targets: ['codex'] });
  const projectHooks = join(root, '.codex', 'hooks.json');
  const before = await readFile(projectHooks, 'utf8');
  await applyUserHooks({ target: 'codex', settingsPath: join(root, 'user', 'hooks.json') });
  assert.equal(await readFile(projectHooks, 'utf8'), before);

  await mkdir(join(root, 'bin'), { recursive: true });
  await writeFile(join(root, 'bin', 'release.sh'), 'echo hi\n');
  const transcriptPath = join(root, 'fixture.jsonl');
  const log = [
    { type: 'session_meta', payload: { id: 'codex-hook-fixture' } },
    { type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: '1', input: '*** Begin Patch\n*** Add File: bin/release.sh\n+echo hi\n*** End Patch' } },
    { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: '1', output: 'Exit code: 0\nSuccess.' } },
  ];
  await writeFile(transcriptPath, log.map((entry) => JSON.stringify(entry)).join('\n'));
  const input = { hook_event_name: 'Stop', session_id: 'codex-hook-fixture', turn_id: '1', cwd: root, transcript_path: transcriptPath };
  const spawned = [];
  const opts = { cwd: root, env: cleanEnv(), spawnImpl: (...args) => { spawned.push(args); return {}; } };
  const first = await runHook('stop', JSON.stringify(input), { ...opts, codexUser: true });
  assert.equal(first.exitCode, 0);
  assert.equal(first.stderr, '');
  // The once-per-session record reminder reaches verified user-level hooks and
  // names the installed CLI, never the project's own shim.
  const firstOut = JSON.parse(first.stdout);
  assert.equal(firstOut.decision, 'block');
  assert.match(firstOut.reason, /not in project memory/);
  assert.equal(/\.mnema\/bin|\.aw\/bin/.test(firstOut.reason), false);
  // Scoped trust: the verified user-level Stop may start the policy's local
  // background review (the policy triggers on session-end, so none starts here).
  const spawnedAfterFirst = spawned.length;
  const inbox = join(root, '.mnema', 'inbox.jsonl');
  const captured = await readFile(inbox, 'utf8');
  assert.match(captured, /bin\/release\.sh/);
  const configured = await triggerAutoReview(root, 'stop', { env: opts.env, spawnImpl: opts.spawnImpl });
  assert.equal(configured.triggered, true, configured.reason);
  assert.equal(spawned.length, spawnedAfterFirst + 1, 'the policy starts background review');
  const legacy = await runHook('stop', JSON.stringify(input), opts);
  assert.equal(legacy.exitCode, 0);
  const close = await runHook('session-end', JSON.stringify({ ...input, hook_event_name: 'SessionEnd' }), { ...opts, codexUser: true });
  assert.deepEqual(close, { exitCode: 0, stdout: '', stderr: '' });
  assert.equal(await readFile(inbox, 'utf8'), captured);
  const hookLog = await readFile(join(root, '.mnema', 'cache', 'hook.log'), 'utf8');
  assert.equal((hookLog.match(/captured \d+ candidate/g) ?? []).length, 1);
});

test('Codex telemetry records only fixed metadata and separates invocation from trust and delivery', async (t) => {
  const root = await fixture(t);
  await initMemoryProject(root);
  const opts = { cwd: root, env: cleanEnv(), codexUser: true };
  const hook = await runHook('pre-tool-use', JSON.stringify({
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'echo DO-NOT-LOG-FIXTURE-COMMAND' },
    cwd: root,
  }), opts);
  assert.equal(hook.exitCode, 0);
  const cache = join(root, '.mnema', 'cache');
  const events = await readCodexHookObservations(cache, 0);
  assert.deepEqual(events.PreToolUse.last_success, {
    time: events.PreToolUse.last_success.time, result: 'valid', output: 'empty', tool: 'Bash', delivery: 'unverified',
  });
  assert.doesNotMatch(await readFile(join(cache, 'hook.log'), 'utf8'), /DO-NOT-LOG-FIXTURE-COMMAND/);
  const configured = [['PreToolUse', ['fixture command']]];
  const describe = native => describeCodexHookObservations(configured, native, events).PreToolUse.state;
  assert.equal(describe([{ command: 'fixture command', trustStatus: 'trusted', enabled: true }]), 'invoked_delivery_unverified');
  assert.equal(describe([{ command: 'fixture command', trustStatus: 'modified', enabled: true }]), 'untrusted');
  assert.equal(describe([{ command: 'fixture command', trustStatus: 'trusted', enabled: false }]), 'disabled');
});

for (const trigger of ['manual', 'auto']) {
  test(`Codex ${trigger} PreCompact captures once and compact SessionStart replays memory`, async (t) => {
    const root = await fixture(t);
    await initMemoryProject(root);
    await writeStageOrHandoff(root, 'state', 'compaction fixture stage');
    await writeAttempt(root, { thread: 'codex-parity', idea: 'Measure hook replay', verdict: 'confirmed', result: '3 of 3 samples' });

    const sessionId = `codex-compact-${trigger}`;
    await mkdir(join(root, 'bin'), { recursive: true });
    await writeFile(join(root, 'bin', 'compact-check.sh'), 'echo hi\n');
    const transcriptPath = join(root, 'fixture.jsonl');
    const log = [
      { type: 'session_meta', payload: { id: sessionId } },
      { type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: '1', input: '*** Begin Patch\n*** Add File: bin/compact-check.sh\n+echo hi\n*** End Patch' } },
      { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: '1', output: 'Exit code: 0\nSuccess.' } },
    ];
    await writeFile(transcriptPath, log.map((entry) => JSON.stringify(entry)).join('\n'));
    // Fields recorded by Codex 0.173.0-alpha.4.1, with scratch paths and IDs.
    const input = {
      session_id: sessionId,
      transcript_path: transcriptPath,
      cwd: root,
      hook_event_name: 'PreCompact',
      model: 'gpt-6-luna',
      turn_id: 'turn-fixture',
      trigger,
    };
    const options = { codexUser: true, env: cleanEnv() };
    const silent = { exitCode: 0, stdout: '', stderr: '' };
    const before = await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8');
    assert.deepEqual(await runHook('pre-compact', JSON.stringify(input), options), silent);

    const inbox = join(root, '.mnema', 'inbox.jsonl');
    const captured = await readFile(inbox, 'utf8');
    assert.equal(captured.trim().split('\n').length, 1);
    assert.match(captured, /bin\/compact-check\.sh/);
    const stop = { ...input, hook_event_name: 'Stop' };
    delete stop.trigger;
    assert.deepEqual(await runHook('stop', JSON.stringify(stop), options), silent);
    assert.equal(await readFile(inbox, 'utf8'), captured);
    assert.equal(await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8'), before);

    const start = { ...stop, hook_event_name: 'SessionStart', source: 'compact' };
    const replay = hookContext(await runHook('session-start', JSON.stringify(start), options), 'SessionStart');
    assert.doesNotMatch(replay, /re-injected after/);
    // The compaction reminder rides the compact SessionStart as a suffix.
    assert.match(replay, /"Not yet in memory" section/);
    assert.match(replay, /compaction fixture stage/);
    assert.match(replay, /Measure hook replay/);
    assert.match(replay, /3 of 3 samples/);
  });
}

test('Codex PreCompact stays silent on stdout when capture fails', async (t) => {
  const root = await fixture(t);
  await initMemoryProject(root);
  const file = join(root, 'file');
  await writeFile(file, '');
  const input = {
    session_id: 'bad-transcript',
    transcript_path: join(file, 'fixture.jsonl'),
    cwd: root,
    hook_event_name: 'PreCompact',
    model: 'gpt-6-luna',
    turn_id: 'turn-fixture',
    trigger: 'manual',
  };
  const result = await runHook('pre-compact', JSON.stringify(input), { codexUser: true, env: cleanEnv() });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, '');
  const hookLog = await readFile(join(root, '.mnema', 'cache', 'hook.log'), 'utf8');
  assert.match(hookLog, /ENOTDIR|transcript not found/);
});

test('Codex linked worktree routes card, guard, and captures to main memory while rejecting forged pointers', async (t) => {
  const dir = await fixture(t);
  const main = join(dir, 'main');
  const worktree = join(dir, 'linked');
  await mkdir(main);
  git(main, 'init', '-q');
  git(main, '-c', 'user.name=Mnema', '-c', 'user.email=mnema@example.com', 'commit', '-q', '--allow-empty', '-m', 'test fixture');
  git(main, 'worktree', 'add', '-q', '--detach', worktree);
  await initMemoryProject(main);
  await writeFile(join(main, '.mnema', 'policy.yaml'), JSON.stringify({ ...defaultPolicy(), blocked_commands: ['rm -rf *'] }));
  const nested = join(worktree, 'nested');
  await mkdir(nested);
  const options = { codexUser: true, env: cleanEnv(), cwd: main };
  const event = { hook_event_name: 'SessionStart', source: 'startup', session_id: 'linked', cwd: nested };
  const start = await runHook('session-start', JSON.stringify(event), options);
  assert.match(hookContext(start, 'SessionStart'), /Project memory/i);
  const tool = { ...event, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm -rf build' } };
  const guard = await runHook('pre-tool-use', JSON.stringify(tool), options);
  assert.match(hookContext(guard, 'PreToolUse'), /rm -rf \*/);
  await mkdir(join(worktree, 'bin'), { recursive: true });
  await writeFile(join(worktree, 'bin', 'wt-script.sh'), 'echo hi\n');
  const transcriptPath = join(worktree, 'codex-session.jsonl');
  const codexLog = [
    { type: 'session_meta', payload: { id: 'linked' } },
    { type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: '1', input: '*** Begin Patch\n*** Add File: bin/wt-script.sh\n+echo hi\n*** End Patch' } },
    { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: '1', output: 'Exit code: 0\nSuccess.' } },
  ];
  await writeFile(transcriptPath, codexLog.map((entry) => JSON.stringify(entry)).join('\n'));
  const inbox = join(main, '.mnema', 'inbox.jsonl');
  const stop = await runHook('stop', JSON.stringify({ ...event, hook_event_name: 'Stop', transcript_path: transcriptPath }), options);
  assert.equal(stop.exitCode, 0);
  assert.equal(JSON.parse(stop.stdout).decision, 'block', 'one record reminder for the unrecorded script');
  const inboxLines = (await readFile(inbox, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(inboxLines.length, 1);
  assert.match(inboxLines[0].origin_worktree, /linked$/);
  assert.equal(inboxLines[0].origin_branch, undefined, 'detached worktree omits origin_branch');
  const preCompact = { ...event, hook_event_name: 'PreCompact', trigger: 'manual' };
  const compact = await runHook('pre-compact', JSON.stringify(preCompact), options);
  assert.equal(compact.exitCode, 0);
  assert.equal(compact.stdout, '');
  const imitation = join(dir, 'imitation');
  await mkdir(imitation);
  await writeFile(join(imitation, '.git'), await readFile(join(worktree, '.git')));
  const forged = await runHook('session-start', JSON.stringify({ ...event, cwd: imitation }), options);
  assert.equal(forged.exitCode, 0);
  assert.equal(forged.stdout, '', 'a copied .git pointer cannot borrow another checkout’s memory');
});

test('Codex user hooks reject a symlink to a registered worktree pointer', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await fixture(t);
  const main = join(dir, 'main');
  const worktree = join(dir, 'linked');
  await mkdir(main);
  git(main, 'init', '-q');
  git(main, '-c', 'user.name=Mnema', '-c', 'user.email=mnema@example.com', 'commit', '-q', '--allow-empty', '-m', 'test fixture');
  git(main, 'worktree', 'add', '-q', '--detach', worktree);
  await initMemoryProject(main);
  const imitation = join(dir, 'imitation');
  await mkdir(imitation);
  await symlink(join(worktree, '.git'), join(imitation, '.git'), 'file');
  const input = { hook_event_name: 'SessionStart', cwd: imitation };
  const result = await runHook('session-start', JSON.stringify(input), { codexUser: true, env: cleanEnv() });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, '', 'a symlinked .git pointer cannot borrow another checkout’s memory');
});

test('Codex user hooks skip pending journals, linked memory directories, and hard-linked writable files', async (t) => {
  const dir = await fixture(t);
  const root = join(dir, 'project');
  const other = join(dir, 'external memory');
  await mkdir(root);
  await mkdir(other);
  await initMemoryProject(other);
  const input = JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', cwd: root });
  const options = { codexUser: true, env: cleanEnv() };
  const quietStart = async () => {
    const { exitCode, stdout, stderr } = await runHook('session-start', input, options);
    assert.deepEqual([exitCode, stdout, stderr], [0, '', '']);
  };

  const mnemaEntry = join(root, '.mnema');
  await symlink(join(other, '.mnema'), mnemaEntry, 'junction');
  await quietStart();
  await rm(mnemaEntry, { force: true });
  await initMemoryProject(root);

  const memory = mnemaEntry;
  const inbox = join(memory, 'inbox.jsonl');
  const otherInbox = join(other, '.mnema', 'inbox.jsonl');
  await rm(inbox);
  await link(otherInbox, inbox);
  await quietStart();
  assert.equal(await readFile(otherInbox, 'utf8'), '');
  await rm(inbox);

  const journal = join(memory, 'cache', 'journal.json');
  const pending = JSON.stringify({ schema: 'mnema.journal.v1', steps: [] });
  await writeFile(journal, pending);
  await quietStart();
  assert.equal(await readFile(journal, 'utf8'), pending);
});

test('non-recovering corpus reads and writes refuse a journal at point of use', async (t) => {
  const root = await fixture(t);
  await initMemoryProject(root);
  assert.equal((await loadValidatedCorpus(root)).ok, true, 'warm the trusted records snapshot');
  const path = join(root, '.mnema', 'cache', 'journal.json');
  const pending = JSON.stringify({ schema: 'mnema.journal.v1', steps: [] });
  await writeFile(path, pending);
  await assert.rejects(readMemoryCorpus(root, { recover: false }), /pending journal/);
  await assert.rejects(loadValidatedCorpus(root, { recover: false }), /pending journal/);
  await assert.rejects(
    withMemoryLock(root, () => assert.fail('write proceeds only after the journal is resolved'), { recover: false }),
    /pending journal/,
  );
  assert.equal(await readFile(path, 'utf8'), pending);

  let acquired = false;
  await withMemoryLock(root, () => { acquired = true; });
  assert.equal(acquired, true);
  await assert.rejects(readFile(path, 'utf8'), { code: 'ENOENT' });
});

test('Codex UserPromptSubmit context watchdog warns at 150K, prompts handoff at 200K, and checks completeness with default docs_access off', async (t) => {
  const dir = await fixture(t);
  const root = join(dir, 'memory');
  const ordinary = join(dir, 'ordinary');
  await mkdir(root);
  await mkdir(ordinary);
  await initMemoryProject(root);

  const rollout = join(dir, 'rollout.jsonl');
  const tokenLine = (tokens) => `${JSON.stringify({
    type: 'event_msg',
    payload: { type: 'token_count', info: { last_token_usage: { input_tokens: tokens }, model_context_window: 258000 } },
  })}\n`;

  const prompt = (cwd = root, text = 'continue') => runHook('user-prompt-submit', JSON.stringify({
    hook_event_name: 'UserPromptSubmit',
    session_id: 'codex-wd-1',
    transcript_path: rollout,
    cwd,
    prompt: text,
  }), { codexUser: true, env: cleanEnv() });

  // 140K -> silent; non-memory project -> silent even at 210K
  await writeFile(rollout, tokenLine(140_000), 'utf8');
  assert.deepEqual(await prompt(), { exitCode: 0, stdout: '', stderr: '' });

  // 160K -> one warn line <= 250 chars, repeat silent
  await writeFile(rollout, tokenLine(160_000), 'utf8');
  const warnMsg = hookContext(await prompt(), 'UserPromptSubmit');
  assert.match(warnMsg, /160K/);
  assert.ok(warnMsg.length <= 250, `warn length ${warnMsg.length}`);
  assert.deepEqual(await prompt(), { exitCode: 0, stdout: '', stderr: '' });

  // 210K in ordinary (non-memory) project -> silent
  await writeFile(rollout, tokenLine(210_000), 'utf8');
  assert.deepEqual(await prompt(ordinary), { exitCode: 0, stdout: '', stderr: '' });

  // 210K in memory project -> handoff prompt <= 250 chars, repeat silent
  const handoffMsg = hookContext(await prompt(root), 'UserPromptSubmit');
  assert.match(handoffMsg, /mnema handoff/);
  assert.ok(handoffMsg.length <= 250, `handoff prompt length ${handoffMsg.length}`);
  assert.deepEqual(await prompt(root), { exitCode: 0, stdout: '', stderr: '' });

  // Complete handoff -> "handoff complete; /clear is safe"
  const written = await writeStageOrHandoff(root, 'handoff', 'Stage: s6\nOpen tasks: none\nFiles touched: hooks.mjs\nFailing tests: none\nNext command: node test/run-all.mjs');
  // The command's output, as the session's own rollout holds it.
  await appendFile(rollout, `${JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: `Recorded handoff ${written.record.id}.` } })}\n`);
  const completeMsg = hookContext(await prompt(root), 'UserPromptSubmit');
  assert.match(completeMsg, /handoff complete; \/clear is safe/);
  assert.ok(completeMsg.length <= 250, `complete length ${completeMsg.length}`);
  assert.deepEqual(await prompt(root), { exitCode: 0, stdout: '', stderr: '' });
});

test('stableNodePath and user hook entries prefer stable PATH symlink over Cellar path', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await fixture(t);
  const cellarBin = join(dir, 'Cellar', 'node', '26.15.0', 'bin');
  const stableBin = join(dir, 'homebrew', 'bin');
  await mkdir(cellarBin, { recursive: true });
  await mkdir(stableBin, { recursive: true });
  const cellarNode = join(cellarBin, 'node');
  const stableNode = join(stableBin, 'node');
  await symlink(process.execPath, cellarNode);
  await symlink(cellarNode, stableNode);

  const env = { PATH: `${stableBin}:${process.env.PATH ?? ''}` };
  const resolved = stableNodePath({ env, platform: 'darwin', execPath: cellarNode });
  assert.equal(resolved, stableNode);
  assert.doesNotMatch(resolved, /Cellar/);

  for (const target of ['codex', 'antigravity', 'cursor']) {
    const settingsPath = join(dir, `${target}-hooks.json`);
    await applyUserHooks({ action: 'install', target, settingsPath, bin: cli, env, platform: 'darwin' });
    const raw = await readFile(settingsPath, 'utf8');
    assert.ok(raw.includes(stableNode), `expected ${target} user hooks to use ${stableNode}`);
    assert.doesNotMatch(raw, /\/Cellar\/node\//, `expected ${target} user hooks to avoid Cellar path`);
  }
});

test('Codex unchanged resume <= 120 chars, UserPromptSubmit enforces <= 3000 budget, and non-git directive <= 450 chars', async (t) => {
  const dir = await fixture(t);
  const root = join(dir, 'memory');
  await mkdir(root);
  await initMemoryProject(root);
  await writeStageOrHandoff(root, 'state', 'codex budget stage');
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify({
    ...defaultPolicy(),
    context: { docs_access: 'warn', human_docs: ['docs/**'] },
  }));
  await mkdir(join(root, 'docs'));
  await writeFile(join(root, 'docs', 'guide.md'), '# Guide\n');

  const opts = { codexUser: true, env: cleanEnv(), cwd: root, spawnImpl: noopSpawn };
  const startupCtx = hookContext(await runHook('session-start', JSON.stringify({
    hook_event_name: 'SessionStart',
    source: 'startup',
    session_id: 'codex-resume-budget',
    cwd: root,
  }), opts), 'SessionStart');
  assert.ok(startupCtx.length <= 4000, `startup context exceeded 4000: ${startupCtx.length}`);

  const resumeCtx = hookContext(await runHook('session-start', JSON.stringify({
    hook_event_name: 'SessionStart',
    source: 'resume',
    session_id: 'codex-resume-budget',
    cwd: root,
  }), opts), 'SessionStart');
  assert.equal(resumeCtx, SESSION_START_DELTA_LINE);
  assert.ok(resumeCtx.length <= 120, `resume delta exceeded 120: ${resumeCtx.length}`);

  const rollout = join(dir, 'rollout-budget.jsonl');
  await writeFile(rollout, `${JSON.stringify({
    type: 'event_msg',
    payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 160_000 }, model_context_window: 258_000 } },
  })}\n`, 'utf8');
  const promptCtx = hookContext(await runHook('user-prompt-submit', JSON.stringify({
    hook_event_name: 'UserPromptSubmit',
    session_id: 'codex-resume-budget',
    transcript_path: rollout,
    cwd: root,
    prompt: 'Please read docs/guide.md and check status',
  }), opts), 'UserPromptSubmit');
  assert.match(promptCtx, /160K/);
  assert.match(promptCtx, /asked for the project docs/);
  assert.ok(promptCtx.length <= PROMPT_CONTEXT_BUDGET, `prompt context exceeded ${PROMPT_CONTEXT_BUDGET}: ${promptCtx.length}`);

  const nonGitDir = join(dir, 'non-git-folder');
  await mkdir(nonGitDir);
  const nonGitEnv = { ...cleanEnv(), MNEMA_AUTO_INIT_ALLOW_TMP: '1', MNEMA_HOME: join(dir, 'mnema-home') };
  const nonGitCtx = hookContext(await runHook('session-start', JSON.stringify({
    hook_event_name: 'SessionStart',
    source: 'startup',
    session_id: 'codex-nongit-1',
    cwd: nonGitDir,
  }), { codexUser: true, env: nonGitEnv, cwd: nonGitDir, spawnImpl: noopSpawn }), 'SessionStart');
  assert.match(nonGitCtx, /not a git repo/);
  assert.ok(nonGitCtx.length <= 450, `non-git directive exceeded 450: ${nonGitCtx.length}`);
});
