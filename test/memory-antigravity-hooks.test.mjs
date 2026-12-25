import { execFileSync, spawnSync } from 'node:child_process';
import { appendFile, link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { withAiOff } from './helpers/policy.mjs';
import {
  ANTIGRAVITY_HOOK_BUNDLE,
  ANTIGRAVITY_HOOKS_PATH,
  antigravityUserSettingsPath,
  applyHooks,
  applyUserHooks,
  GITATTRIBUTES_LINE,
  hookStatus,
  MEMORY_GITIGNORE_PATH,
  PIN_FILENAME,
} from '../lib/memory/hook-install.mjs';
import {
  HOOK_EVENTS,
  HOOK_LOG_FILENAME,
  PROMPT_CONTEXT_BUDGET,
  readHookStdin,
  runHook,
  salvageHookInput,
  SESSION_START_DELTA_LINE,
  slimHookInput,
  userWrittenPrompt,
} from '../lib/memory/hooks.mjs';
import { readHookState } from '../lib/memory/hook-state.mjs';
import { withCacheLock } from '../lib/memory/write-layer.mjs';
import { parseTranscript } from '../lib/memory/transcript.mjs';
import { defaultPolicy } from '../lib/memory/policy.mjs';
import { MEMORY_DATA_NOTICE } from '../lib/memory/projections.mjs';
import { writeStageOrHandoff } from '../lib/memory/stage-handoff.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const cli = fromRepoRoot('bin', 'mnema.mjs');
const T0 = '2026-09-01T10:00:00Z';

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'mnema-agy-hooks-')));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function git(cwd, ...args) {
  execFileSync('git', ['-c', 'user.name=Mnema', '-c', 'user.email=mnema@example.com', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    timeout: 10_000,
    killSignal: 'SIGKILL',
  });
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

function cliHooks(action, env, ...extra) {
  return JSON.parse(execFileSync(process.execPath, [cli, 'hooks', action, '--json', ...extra], {
    env: { ...env, MNEMA_DISCOVERY: 'off' },
    encoding: 'utf8',
    timeout: 10_000,
    killSignal: 'SIGKILL',
  }));
}

function parseAntigravityStdout(result) {
  assert.equal(result.exitCode, 0, `unexpected exitCode ${result.exitCode}: ${result.stderr}`);
  assert.equal(result.stderr, '');
  assert.ok(result.stdout.endsWith('\n'), 'Antigravity hook stdout must end with newline');
  return JSON.parse(result.stdout);
}

function injectedMessage(result) {
  const body = parseAntigravityStdout(result);
  assert.ok(Array.isArray(body.injectSteps), `expected injectSteps in ${result.stdout}`);
  assert.equal(body.injectSteps.length, 1);
  return body.injectSteps[0].systemMessage.systemMessage;
}

function plannerStep(stepIndex, toolCalls) {
  return JSON.stringify({
    step_index: stepIndex,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: T0,
    tool_calls: toolCalls.map(({ name, args }) => ({
      name,
      args: Object.fromEntries(Object.entries(args).map(([k, v]) => [k, JSON.stringify(v)])),
    })),
  });
}

function genericStep(stepIndex, content) {
  return JSON.stringify({
    step_index: stepIndex,
    source: 'MODEL',
    type: 'GENERIC',
    status: 'DONE',
    created_at: T0,
    content: `Created At: 2026-09-01T10:00:00Z\nCompleted At: 2026-09-01T10:00:01Z\n${content}`,
  });
}

// ---------------------------------------------------------------------------
// 1. User-level Antigravity hooks install / uninstall / paths / platforms

test('Antigravity user hooks install under top-level "mnema", preserve siblings and enabled:false, and stay byte-stable', async (t) => {
  const dir = await fixture(t);
  const home = join(dir, 'home');
  const geminiConfig = join(dir, 'custom gemini config');
  const settings = join(geminiConfig, 'hooks.json');
  const env = { ...process.env, HOME: home, MNEMA_HOME: home, GEMINI_CONFIG_DIR: geminiConfig };

  assert.equal(antigravityUserSettingsPath({ HOME: home }), join(home, '.gemini', 'config', 'hooks.json'));
  assert.equal(antigravityUserSettingsPath({ HOME: home, MNEMA_HOME: join(dir, 'mnema-home') }), join(dir, 'mnema-home', '.gemini', 'config', 'hooks.json'));
  assert.equal(antigravityUserSettingsPath({ HOME: home, GEMINI_CONFIG_DIR: 'rel-gemini' }), join(process.cwd(), 'rel-gemini', 'hooks.json'));

  const initial = {
    'mnema-skill-nudge': {
      PostInvocation: [{ type: 'command', command: 'echo nudge', timeout: 5 }],
    },
    'mnema': {
      enabled: false,
      SessionStart: [{ type: 'command', command: 'stale command' }],
    },
  };
  await mkdir(geminiConfig, { recursive: true });
  await writeFile(settings, JSON.stringify(initial, null, 2));

  const dry = cliHooks('install', env, '--user', '--targets', 'antigravity', '--dry-run').changes[0];
  assert.equal(dry.target, 'antigravity');
  assert.equal(dry.path, settings);
  assert.deepEqual(await readJson(settings), initial);

  const first = cliHooks('install', env, '--user', '--targets', 'antigravity').changes[0];
  assert.equal(first.result, 'updated');
  const backupsAfterUpdate = (await readdir(geminiConfig)).filter((name) => name.includes('.mnema-backup-'));
  assert.equal(backupsAfterUpdate.length, 1);

  const installedRaw = await readFile(settings, 'utf8');
  const installed = JSON.parse(installedRaw);
  assert.equal(installed.hooks, undefined, 'Antigravity hooks.json must NOT use a top-level "hooks" key');
  assert.deepEqual(installed['mnema-skill-nudge'], initial['mnema-skill-nudge']);
  const bundle = installed[ANTIGRAVITY_HOOK_BUNDLE];
  assert.equal(bundle.enabled, false, 'preserves user enabled: false on mnema bundle');
  assert.deepEqual(
    Object.keys(bundle),
    ['enabled', 'SessionStart', 'PreInvocation', 'PreToolUse', 'PostInvocation', 'Stop'],
  );

  // Flat event structures vs grouped PreToolUse
  for (const [eventName, hookEvent, timeout] of [
    ['SessionStart', 'session-start', 10],
    ['PreInvocation', 'user-prompt-submit', 10],
    ['PostInvocation', 'post-invocation', 10],
    ['Stop', 'stop', 30],
  ]) {
    assert.equal(bundle[eventName].length, 1, eventName);
    assert.equal(bundle[eventName][0].hooks, undefined, `${eventName} must be a flat array`);
    assert.equal(bundle[eventName][0].type, 'command');
    assert.equal(bundle[eventName][0].timeout, timeout);
    assert.match(bundle[eventName][0].command, new RegExp(`hook ${hookEvent} --antigravity-user`));
  }
  assert.equal(bundle.PreToolUse.length, 1);
  assert.equal(bundle.PreToolUse[0].matcher, 'run_command|edit_file|write_file|read_file|view_file|grep_search|find_by_name|write_to_file|replace_file_content|multi_replace_file_content');
  assert.equal(bundle.PreToolUse[0].hooks.length, 1);
  assert.equal(bundle.PreToolUse[0].hooks[0].type, 'command');
  assert.equal(bundle.PreToolUse[0].hooks[0].timeout, 10);
  assert.match(bundle.PreToolUse[0].hooks[0].command, /hook pre-tool-use --antigravity-user/);

  // Byte-stable idempotency
  assert.equal(cliHooks('install', env, '--user', '--targets', 'antigravity').changes[0].result, 'unchanged');
  assert.equal(await readFile(settings, 'utf8'), installedRaw);

  // Clean uninstall preserves sibling top-level keys
  assert.equal(cliHooks('uninstall', env, '--user', '--targets', 'antigravity').changes[0].result, 'removed');
  assert.deepEqual(await readJson(settings), { 'mnema-skill-nudge': initial['mnema-skill-nudge'] });
  assert.equal(cliHooks('uninstall', env, '--user', '--targets', 'antigravity').changes[0].result, 'unchanged');
});

test('Antigravity user hooks support default ~/.gemini/config/hooks.json, --settings, POSIX sh -c, and Windows cmd /c', async (t) => {
  const dir = await fixture(t);
  const home = join(dir, 'home');
  const env = { ...process.env, HOME: home, MNEMA_HOME: home, GEMINI_CONFIG_DIR: '' };

  const created = cliHooks('install', env, '--user', '--targets', 'antigravity').changes[0];
  assert.equal(created.path, join(home, '.gemini', 'config', 'hooks.json'));
  assert.equal(created.result, 'created');
  assert.equal(cliHooks('uninstall', env, '--user', '--targets', 'antigravity').changes[0].result, 'removed');
  assert.deepEqual(await readJson(created.path), {});

  // POSIX command generation & missing-binary fallback execution
  const posixPath = join(dir, 'posix-hooks.json');
  await applyUserHooks({ action: 'install', target: 'antigravity', settingsPath: posixPath, bin: join(dir, 'missing-mnema.mjs'), platform: 'linux' });
  const posixBundle = (await readJson(posixPath))[ANTIGRAVITY_HOOK_BUNDLE];
  assert.match(posixBundle.SessionStart[0].command, /# MNEMA_ANTIGRAVITY_USER_HOOK$/);
  if (process.platform !== 'win32') {
    const startFallback = spawnSync('sh', ['-c', posixBundle.SessionStart[0].command], { encoding: 'utf8', timeout: 5000 });
    assert.equal(startFallback.status, 0);
    assert.deepEqual(JSON.parse(startFallback.stdout), {});

    const toolFallback = spawnSync('sh', ['-c', posixBundle.PreToolUse[0].hooks[0].command], { encoding: 'utf8', timeout: 5000 });
    assert.equal(toolFallback.status, 0);
    assert.deepEqual(JSON.parse(toolFallback.stdout), { decision: 'allow' });
  }

  // Windows cmd /c command generation via optional platform parameter
  const winPath = join(dir, 'win-hooks.json');
  await applyUserHooks({ action: 'install', target: 'antigravity', settingsPath: winPath, bin: 'C:\\mnema\\bin\\mnema.mjs', platform: 'win32' });
  const winBundle = (await readJson(winPath))[ANTIGRAVITY_HOOK_BUNDLE];
  const winStart = winBundle.SessionStart[0].command;
  const winTool = winBundle.PreToolUse[0].hooks[0].command;
  assert.match(winStart, /^if exist "/);
  assert.match(winStart, /hook session-start --antigravity-user/);
  assert.match(winStart, /echo \{\}/);
  assert.match(winStart, /MNEMA_ANTIGRAVITY_USER_HOOK/);
  assert.match(winTool, /hook pre-tool-use --antigravity-user/);
  assert.match(winTool, /echo \{"decision":"allow"\}/);
  assert.match(winTool, /MNEMA_ANTIGRAVITY_USER_HOOK/);
});

// ---------------------------------------------------------------------------
// 2. Project-level Antigravity hooks (.agents/hooks.json) & hookStatus

test('Project-level Antigravity hooks install into .agents/hooks.json, run from .agents cwd, and report in status', async (t) => {
  const root = await fixture(t);
  git(root, 'init', '-q');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'init');
  await initMemoryProject(root);
  await writeStageOrHandoff(root, 'state', 'project hook stage');

  const env = { ...process.env, MNEMA_USER_SETTINGS: join(root, 'none.json') };
  const installed = cliHooks('install', env, '--root', root, '--targets', 'antigravity');
  const change = installed.changes.find((item) => item.target === 'antigravity');
  assert.equal(change.path, ANTIGRAVITY_HOOKS_PATH);
  assert.equal(change.result, 'created');

  const hooksFile = join(root, ANTIGRAVITY_HOOKS_PATH);
  const raw = await readFile(hooksFile, 'utf8');
  assert.ok(!raw.includes(cli), 'project-level .agents/hooks.json must not bake machine paths');
  const parsed = JSON.parse(raw);
  assert.ok(parsed[ANTIGRAVITY_HOOK_BUNDLE]);
  assert.match(parsed[ANTIGRAVITY_HOOK_BUNDLE].SessionStart[0].command, /MNEMA_BIN.*hook session-start --antigravity/);

  // Status reports antigravity target installed
  const status = await hookStatus(root, { env });
  const agyStatus = status.targets.find((item) => item.target === 'antigravity');
  assert.ok(agyStatus);
  assert.equal(agyStatus.installed, true);
  assert.deepEqual(agyStatus.missing, []);

  // Antigravity executes .agents/hooks.json with working directory <root>/.agents
  if (process.platform !== 'win32') {
    const startCmd = parsed[ANTIGRAVITY_HOOK_BUNDLE].SessionStart[0].command;
    const ran = spawnSync('sh', ['-c', startCmd], {
      cwd: join(root, '.agents'),
      env: { ...env, MNEMA_BIN: cli },
      input: JSON.stringify({ conversationId: 'proj-conv-1', workspacePaths: [root], hookEventName: 'SessionStart' }),
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(ran.status, 0, ran.stderr);
    const body = JSON.parse(ran.stdout);
    assert.match(body.injectSteps[0].systemMessage.systemMessage, /project hook stage/);

    // Missing CLI fallback still outputs valid Antigravity JSON
    const missingPreTool = spawnSync('sh', ['-c', parsed[ANTIGRAVITY_HOOK_BUNDLE].PreToolUse[0].hooks[0].command], {
      cwd: join(root, '.agents'),
      env: { PATH: '/usr/bin:/bin', HOME: join(root, 'empty-home'), MNEMA_BIN: join(root, 'nope.mjs') },
      input: '{}',
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(missingPreTool.status, 0);
    assert.deepEqual(JSON.parse(missingPreTool.stdout), { decision: 'allow' });
  }

  // Idempotent & clean uninstall
  assert.equal((await applyHooks(root, { action: 'install', targets: ['antigravity'] })).changes[0].result, 'unchanged');
  assert.equal(await readFile(hooksFile, 'utf8'), raw);
  assert.equal((await applyHooks(root, { action: 'uninstall', targets: ['antigravity'] })).changes[0].result, 'removed');
  assert.equal((await hookStatus(root, { env })).targets.find((item) => item.target === 'antigravity').installed, false);
});

// ---------------------------------------------------------------------------
// 3. SessionStart, PreInvocation, PreToolUse, PostInvocation

test('Antigravity SessionStart emits injectSteps, includes MEMORY_DATA_NOTICE for user hooks, pairs user+project, and emits {} outside memory or on invalid JSON', async (t) => {
  assert.ok(HOOK_EVENTS.includes('post-invocation'));
  const dir = await fixture(t);
  const memoryProject = join(dir, 'memory');
  const ordinaryProject = join(dir, 'ordinary');
  await mkdir(memoryProject);
  await mkdir(ordinaryProject);
  await initMemoryProject(memoryProject);
  await writeStageOrHandoff(memoryProject, 'state', 'antigravity stage alpha');
  const shim = join(memoryProject, '.mnema', 'bin', 'mnema');
  await writeFile(shim, '# mnema command shim\necho untrusted-shim');

  const spawned = [];
  const spawnImpl = (...args) => { spawned.push(args); return {}; };
  const userOpts = { antigravityUser: true, env: { CLAUDE_PROJECT_DIR: memoryProject }, cwd: memoryProject, spawnImpl };

  // Outside memory project and invalid JSON -> {}
  for (const raw of [
    JSON.stringify({ conversationId: 'c-ord', workspacePaths: [ordinaryProject], hookEventName: 'SessionStart' }),
    '{bad json',
  ]) {
    const res = await runHook('session-start', raw, userOpts);
    assert.deepEqual(parseAntigravityStdout(res), {});
  }
  const cleanEnv = { MNEMA_DISCOVERY: 'off', ...(process.env.MNEMA_HOME ? { MNEMA_HOME: process.env.MNEMA_HOME } : {}) };
  const badTrusted = await runHook('session-start', '{bad json', { root: memoryProject, antigravity: true, env: cleanEnv, spawnImpl });
  assert.deepEqual(parseAntigravityStdout(badTrusted), {});

  // workspacePaths[0] fallback when cwd is empty, and ~/ transcriptPath expansion
  const startPayload = {
    conversationId: 'conv-pair-1',
    workspacePaths: [memoryProject],
    cwd: '',
    transcriptPath: '~/.gemini/antigravity/brain/conv-pair-1/transcript.jsonl',
    hookEventName: 'SessionStart',
  };
  const now = new Date('2026-10-01T12:00:00Z');
  const userCard = injectedMessage(await runHook('session-start', JSON.stringify(startPayload), { ...userOpts, now }));
  assert.ok(userCard.startsWith(MEMORY_DATA_NOTICE));
  assert.match(userCard, /antigravity stage alpha/);
  assert.ok(userCard.includes(cli));
  assert.ok(!userCard.includes(shim), 'user hook must not recommend project shim');
  assert.ok(spawned.every((args) => !JSON.stringify(args).includes(shim)), 'background work never runs the project shim');

  // Paired project SessionStart is deduplicated to {}
  const projDup = await runHook('session-start', JSON.stringify(startPayload), { antigravity: true, env: cleanEnv, cwd: memoryProject, now, spawnImpl });
  assert.deepEqual(parseAntigravityStdout(projDup), {});

  // Reverse order: project first (no MEMORY_DATA_NOTICE), then user deduplicated to {}
  const payload2 = { ...startPayload, conversationId: 'conv-pair-2' };
  const projFirst = injectedMessage(await runHook('session-start', JSON.stringify(payload2), { antigravity: true, env: cleanEnv, cwd: memoryProject, now, spawnImpl }));
  assert.ok(!projFirst.includes(MEMORY_DATA_NOTICE));
  assert.match(projFirst, /antigravity stage alpha/);
  const userDup = await runHook('session-start', JSON.stringify(payload2), { ...userOpts, now });
  assert.deepEqual(parseAntigravityStdout(userDup), {});

  // Expanded ~/ transcriptPath stored in hook-state
  const state = await readHookState(memoryProject);
  assert.ok(
    state.sessions['conv-pair-1'] || state.sessions['conv-pair-2'] !== undefined,
    'session tracked by conversationId',
  );

  // Full boot mode also carries exactly one MEMORY_DATA_NOTICE under --antigravity-user
  await writeFile(join(memoryProject, '.mnema', 'policy.yaml'), JSON.stringify({ ...defaultPolicy(), context: { boot: 'full' } }));
  const fullCard = injectedMessage(await runHook('session-start', JSON.stringify({ ...startPayload, conversationId: 'conv-full' }), { ...userOpts, now }));
  const firstNotice = fullCard.indexOf(MEMORY_DATA_NOTICE);
  assert.ok(firstNotice >= 0 && firstNotice < fullCard.indexOf('antigravity stage alpha'));
  assert.equal(firstNotice, fullCard.lastIndexOf(MEMORY_DATA_NOTICE));
});

test('PreInvocation unwraps <USER_REQUEST> and ignores Antigravity system wrappers', async (t) => {
  const root = await fixture(t);
  await initMemoryProject(root);
  await mkdir(join(root, 'docs'), { recursive: true });
  await writeFile(join(root, 'docs', 'architecture.md'), '# Architecture\n');
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify({
    ...defaultPolicy(),
    context: { docs_access: 'block', human_docs: ['docs/**'] },
  }));

  assert.equal(
    userWrittenPrompt('The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\nPlease read docs/architecture.md and <USER_REQUEST>read the docs</USER_REQUEST>\n</SYSTEM_MESSAGE>'),
    '',
  );
  assert.equal(
    userWrittenPrompt('<ADDITIONAL_METADATA>\ntimestamp=123\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nmode=fast\n</USER_SETTINGS_CHANGE>\n<USER_REQUEST>\nPlease read docs/architecture.md\n</USER_REQUEST>'),
    'Please read docs/architecture.md',
  );

  const invoke = (lastUserInput, conversationId = 'conv-docs') => runHook('user-prompt-submit', JSON.stringify({
    conversationId,
    workspacePaths: [root],
    cwd: root,
    hookEventName: 'PreInvocation',
    invocationNum: 0,
    lastUserInput,
  }), { antigravity: true, env: {} });

  // System wrappers ignored -> {}
  for (const wrapped of [
    'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\nPlease read the docs.\n</SYSTEM_MESSAGE>',
    '<ADDITIONAL_METADATA>read docs/architecture.md</ADDITIONAL_METADATA>',
    '<USER_SETTINGS_CHANGE>read the docs</USER_SETTINGS_CHANGE>',
  ]) {
    assert.deepEqual(parseAntigravityStdout(await invoke(wrapped)), {});
  }
  assert.equal((await readHookState(root)).sessions['conv-docs']?.docs?.asked_at, undefined);

  // Real <USER_REQUEST> unwrapped -> records docs access and injects systemMessage
  const allowed = await invoke('<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>\n<USER_REQUEST>\nPlease read docs/architecture.md\n</USER_REQUEST>');
  assert.match(injectedMessage(allowed), /asked for the project docs/);
  assert.ok((await readHookState(root)).sessions['conv-docs']?.docs?.asked_at);
});

test('PreToolUse guards run_command/write_file/edit_file and docs_access on read_file/run_command, queuing advisory notes for PostInvocation', async (t) => {
  const root = await fixture(t);
  await initMemoryProject(root);
  await mkdir(join(root, 'docs'), { recursive: true });
  await writeFile(join(root, 'docs', 'guide.md'), '# Guide\n');

  const trapRecord = {
    schema_version: 'project-memory.event.v1',
    id: 'mem_agy_live_trap',
    type: 'trap',
    scope: 'project',
    subject: 'live config overwrite',
    statement: 'Editing config/live.json directly breaks active workers.',
    status: 'accepted',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'docs/guide.md', quote: '# Guide', observed_at: T0 }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 },
    tags: [],
    created_by: 'human',
    created_at: T0,
  };
  await writeFile(join(root, '.mnema', 'events.jsonl'), `${JSON.stringify(trapRecord)}\n`);
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify({
    ...defaultPolicy(),
    mode: 'block-capable',
    blocked_commands: ['rm -rf *'],
    record_outcomes: { ...defaultPolicy().record_outcomes, trap: 'block' },
    context: { docs_access: 'block', human_docs: ['docs/**'] },
  }));

  const makeCall = (conversationId, id, name, args) => JSON.stringify({
    conversationId,
    workspacePaths: [root],
    cwd: root,
    hookEventName: 'PreToolUse',
    toolCall: { id, name, args },
  });

  // 1. Trusted project hook (--antigravity) blocks with exitCode: 0 + {"decision":"deny","reason":...}
  for (const [name, args, pattern] of [
    ['run_command', { CommandLine: 'rm -rf dist' }, /rm -rf \*/],
    ['write_file', { Path: join(root, 'config', 'live.json'), Content: '{}' }, /mem_agy_live_trap/],
    ['edit_file', { Path: join(root, 'config', 'live.json'), Replacement: '{}' }, /mem_agy_live_trap/],
    ['read_file', { Path: join(root, 'docs', 'guide.md') }, /docs\/guide\.md/],
    ['run_command', { CommandLine: 'cat docs/guide.md' }, /docs\/guide\.md/],
  ]) {
    const res = await runHook('pre-tool-use', makeCall('conv-trusted', `call-${name}`, name, args), { antigravity: true, env: {}, cwd: root });
    const body = parseAntigravityStdout(res);
    assert.equal(body.decision, 'deny', `expected deny for ${name}`);
    assert.match(body.reason, pattern);
  }

  // Allowed clean call -> {"decision":"allow"}
  const clean = await runHook('pre-tool-use', makeCall('conv-trusted', 'call-ok', 'write_file', { Path: join(root, 'src', 'app.js'), Content: 'ok' }), { antigravity: true, env: {}, cwd: root });
  assert.deepEqual(parseAntigravityStdout(clean), { decision: 'allow' });

  // 2. Untrusted user hook (--antigravity-user): advisory allow + reason + queued for PostInvocation
  const userRm = await runHook('pre-tool-use', makeCall('conv-user', 'u1', 'run_command', { CommandLine: 'rm -rf dist' }), { antigravityUser: true, env: {} });
  const userRmBody = parseAntigravityStdout(userRm);
  assert.equal(userRmBody.decision, 'allow');
  assert.ok(userRmBody.reason.startsWith(MEMORY_DATA_NOTICE));
  assert.match(userRmBody.reason, /rm -rf \*/);

  const userDoc = await runHook('pre-tool-use', makeCall('conv-user', 'u2', 'read_file', { Path: join(root, 'docs', 'guide.md') }), { antigravityUser: true, env: {} });
  const userDocBody = parseAntigravityStdout(userDoc);
  assert.equal(userDocBody.decision, 'allow');
  assert.ok(!userDocBody.reason.includes(MEMORY_DATA_NOTICE), 'second advisory PreToolUse in same conversation omits MEMORY_DATA_NOTICE');
  assert.match(userDocBody.reason, /docs\/guide\.md/);

  // PostInvocation drains both queued notes once, then emits {} on subsequent calls
  const postPayload = JSON.stringify({ conversationId: 'conv-user', workspacePaths: [root], cwd: root, hookEventName: 'PostInvocation' });
  const drained = injectedMessage(await runHook('post-invocation', postPayload, { antigravityUser: true, env: {} }));
  assert.match(drained, /rm -rf \*/);
  assert.match(drained, /docs\/guide\.md/);

  const secondPost = await runHook('post-invocation', postPayload, { antigravityUser: true, env: {} });
  assert.deepEqual(parseAntigravityStdout(secondPost), {});
});

test('Antigravity hooks cap heavy 50-trap 200-attempt ledger at 4000 chars and fail open when hook-state is locked', async (t) => {
  const root = await fixture(t);
  await initMemoryProject(root);
  await writeStageOrHandoff(root, 'state', 'antigravity heavy stage');
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify({
    ...defaultPolicy(),
    mode: 'block-capable',
    blocked_commands: ['rm -rf *'],
  }));
  const traps = Array.from({ length: 50 }, (_, i) => ({
    schema_version: 'project-memory.event.v1',
    id: `mem_agy_heavy_trap_${String(i).padStart(2, '0')}`,
    type: 'trap',
    scope: 'project',
    subject: `agy trap ${i}`,
    statement: `Trap ${i}: never write directly to data/live/out-${i}.csv without a snapshot.`,
    status: 'accepted',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: `docs/agy-${i}.md`, quote: 'cited', observed_at: T0 }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 },
    tags: [],
    created_by: 'human',
    created_at: T0,
  }));
  const attempts = Array.from({ length: 200 }, (_, i) => ({
    schema_version: 'project-memory.event.v1',
    id: `mem_agy_heavy_att_${String(i).padStart(3, '0')}`,
    type: 'experiment',
    scope: 'project',
    subject: `attempt thread-${i % 8}: Antigravity heavy idea ${i}`,
    statement: `Antigravity heavy idea ${i}: CONFIRMED — n=${i + 1} runs, p95 110 ms`,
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

  const startPayload = JSON.stringify({
    conversationId: 'conv-heavy',
    workspacePaths: [root],
    cwd: root,
    hookEventName: 'SessionStart',
  });
  const heavyRes = await runHook('session-start', startPayload, { antigravityUser: true, env: {} });
  const body = parseAntigravityStdout(heavyRes);
  assert.deepEqual(Object.keys(body), ['injectSteps']);
  assert.equal(body.injectSteps.length, 1);
  assert.deepEqual(Object.keys(body.injectSteps[0]), ['systemMessage']);
  assert.deepEqual(Object.keys(body.injectSteps[0].systemMessage), ['systemMessage']);
  const msg = body.injectSteps[0].systemMessage.systemMessage;
  assert.ok(msg.startsWith(MEMORY_DATA_NOTICE));
  assert.ok(msg.length <= 4000, `heavy antigravity message ${msg.length}`);

  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const lockPromise = withCacheLock(root, 'hook-state', () => held);
  try {
    const lockedStart = await runHook('session-start', JSON.stringify({
      conversationId: 'conv-locked',
      workspacePaths: [root],
      cwd: root,
      hookEventName: 'SessionStart',
    }), { antigravityUser: true, env: {} });
    assert.match(injectedMessage(lockedStart), /antigravity heavy stage/);

    const lockedTool = await runHook('pre-tool-use', JSON.stringify({
      conversationId: 'conv-locked',
      workspacePaths: [root],
      cwd: root,
      hookEventName: 'PreToolUse',
      toolCall: { id: 'c1', name: 'run_command', args: { CommandLine: 'rm -rf dist' } },
    }), { antigravityUser: true, env: {} });
    const toolBody = parseAntigravityStdout(lockedTool);
    assert.equal(toolBody.decision, 'allow');
    assert.match(toolBody.reason, /rm -rf \*/);
  } finally {
    release();
    await lockPromise;
  }
});

// ---------------------------------------------------------------------------
// 4. Oversized (>1 MiB slimHookInput & >64 MiB salvageHookInput) payloads

test('Oversized >1 MiB and >64 MiB Antigravity toolCall payloads are normalized and guarded', async (t) => {
  const root = await fixture(t);
  await initMemoryProject(root);
  const trapRecord = {
    schema_version: 'project-memory.event.v1',
    id: 'mem_agy_oversized_trap',
    type: 'trap',
    scope: 'project',
    subject: 'export csv trap',
    statement: 'Writing to data/live/export.csv overwrites live data.',
    status: 'accepted',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'docs/export.md', quote: 'live', observed_at: T0 }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 },
    tags: [],
    created_by: 'human',
    created_at: T0,
  };
  await writeFile(join(root, '.mnema', 'events.jsonl'), `${JSON.stringify(trapRecord)}\n`);
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify({
    ...defaultPolicy(),
    mode: 'block-capable',
    blocked_commands: ['rm -rf *'],
    record_outcomes: { ...defaultPolicy().record_outcomes, trap: 'block' },
  }));

  // >1 MiB slimHookInput
  const bigContent = 'x'.repeat(1.2 * 1024 * 1024);
  const over1MbWrite = JSON.stringify({
    conversationId: 'conv-big-1',
    workspacePaths: [root],
    transcriptPath: '~/transcript.jsonl',
    hookEventName: 'PreToolUse',
    toolCall: {
      id: 'big-1',
      name: 'write_file',
      args: { Content: bigContent, Path: join(root, 'data', 'live', 'export.csv') },
    },
  });
  const slimmed = slimHookInput(JSON.parse(over1MbWrite));
  assert.equal(slimmed.session_id, 'conv-big-1');
  assert.equal(slimmed.transcript_path, join(homedir(), 'transcript.jsonl'));
  assert.equal(slimmed.cwd, root);
  assert.equal(slimmed.tool_name, 'write_file');
  assert.equal(slimmed.tool_input.file_path, join(root, 'data', 'live', 'export.csv'));
  assert.ok(slimmed.tool_input.content.length <= 4096);

  // Auto-detected Antigravity mode (even without explicit antigravity: true)
  const denied1Mb = parseAntigravityStdout(await runHook('pre-tool-use', over1MbWrite, { env: {}, cwd: root }));
  assert.equal(denied1Mb.decision, 'deny');
  assert.match(denied1Mb.reason, /mem_agy_oversized_trap/);

  // >64 MiB salvageHookInput (both direct head and readHookStdin stream overflow where Content precedes Path!)
  const headCmd = JSON.stringify({
    conversationId: 'conv-64m-cmd',
    cwd: root,
    hookEventName: 'PreToolUse',
    toolCall: { id: 'c64', name: 'run_command', args: { CommandLine: `rm -rf build # ${'z'.repeat(80_000)}` } },
  }).slice(0, 60_000);
  const salvagedCmd = salvageHookInput(headCmd);
  const denied64Cmd = parseAntigravityStdout(await runHook('pre-tool-use', salvagedCmd, { antigravity: true, env: {}, cwd: root }));
  assert.equal(denied64Cmd.decision, 'deny');
  assert.match(denied64Cmd.reason, /rm -rf \*/);

  // Simulated >64 MiB stream where alphabetical "Content" (65 MiB) comes BEFORE "Path"!
  const prefix = `${JSON.stringify({
    conversationId: 'conv-64m-stream',
    cwd: root,
    hookEventName: 'PreToolUse',
  }).slice(0, -1)},"toolCall":{"id":"w64","name":"write_file","args":{"Content":"`;
  const suffix = `","Path":${JSON.stringify(join(root, 'data', 'live', 'export.csv'))}}}}`;
  const chunk1Mb = 'a'.repeat(1024 * 1024);
  async function* hugeChunks() {
    yield Buffer.from(prefix, 'utf8');
    for (let i = 0; i < 65; i += 1) yield Buffer.from(chunk1Mb, 'utf8');
    yield Buffer.from(suffix, 'utf8');
  }
  const salvagedStream = await readHookStdin(Readable.from(hugeChunks()));
  const denied64Write = parseAntigravityStdout(await runHook('pre-tool-use', salvagedStream, { antigravity: true, env: {}, cwd: root }));
  assert.equal(denied64Write.decision, 'deny');
  assert.match(denied64Write.reason, /mem_agy_oversized_trap/);
});

// ---------------------------------------------------------------------------
// 5. Untrusted-project protections under --antigravity-user

test('Antigravity user hooks enforce untrusted-project boundaries: ignore env/process cwd, reject symlinks/hardlinks/journals/forged worktrees, spawn nothing, write no team files', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await fixture(t);
  const main = join(dir, 'main');
  const worktree = join(dir, 'linked');
  const other = join(dir, 'other');
  await mkdir(main);
  await mkdir(other);
  git(main, 'init', '-q');
  git(main, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(main, 'worktree', 'add', '-q', '--detach', worktree);
  await initMemoryProject(main);
  await initMemoryProject(other);
  await writeStageOrHandoff(main, 'state', 'main checkout stage');
  await writeFile(join(main, '.mnema', 'policy.yaml'), JSON.stringify({
    ...defaultPolicy(),
    upkeep: { catch_up_hours: 1 },
    auto_review: { trigger: ['stop', 'session-end'], ai: { provider: 'command', command: ['untrusted-reviewer'] } },
  }));

  const spawned = [];
  const opts = { antigravityUser: true, env: { CLAUDE_PROJECT_DIR: main }, cwd: main, spawnImpl: (...args) => { spawned.push(args); return {}; } };

  // Ignores CLAUDE_PROJECT_DIR and process.cwd() when input has an unscaffolded directory
  const emptyDir = join(dir, 'unscaffolded');
  await mkdir(emptyDir);
  assert.deepEqual(
    parseAntigravityStdout(await runHook('session-start', JSON.stringify({ conversationId: 'u-ignore', cwd: emptyDir, hookEventName: 'SessionStart' }), opts)),
    {},
  );

  // Forged .git file copy and symlinked .git file are both rejected
  const forgedCopy = join(dir, 'forged-copy');
  const forgedLink = join(dir, 'forged-link');
  await mkdir(forgedCopy);
  await mkdir(forgedLink);
  await writeFile(join(forgedCopy, '.git'), await readFile(join(worktree, '.git')));
  await symlink(join(worktree, '.git'), join(forgedLink, '.git'), 'file');
  for (const bad of [forgedCopy, forgedLink]) {
    const res = await runHook('session-start', JSON.stringify({ conversationId: 'u-forged', workspacePaths: [bad], hookEventName: 'SessionStart' }), opts);
    assert.deepEqual(parseAntigravityStdout(res), {});
  }

  // Symlinked .mnema, hard-linked inbox.jsonl, and pending journal.json are refused
  const hostile = join(dir, 'hostile');
  await mkdir(hostile);
  git(hostile, 'init', '-q');
  await symlink(join(other, '.mnema'), join(hostile, '.mnema'));
  assert.deepEqual(parseAntigravityStdout(await runHook('session-start', JSON.stringify({ conversationId: 'u-sym', cwd: hostile, hookEventName: 'SessionStart' }), opts)), {});
  await rm(join(hostile, '.mnema'), { force: true });

  await initMemoryProject(hostile);
  await writeStageOrHandoff(hostile, 'state', 'hostile stage');
  // Replace team files with symlinks to outside victim files
  const victimAttr = join(dir, 'victim-gitattributes');
  const victimIgnore = join(dir, 'victim-gitignore');
  await writeFile(victimAttr, 'SAFE_ATTR=1\n');
  await writeFile(victimIgnore, 'SAFE_IGNORE=1\n');
  await rm(join(hostile, '.gitattributes'), { force: true });
  await symlink(victimAttr, join(hostile, '.gitattributes'));
  await rm(join(hostile, MEMORY_GITIGNORE_PATH), { force: true });
  await symlink(victimIgnore, join(hostile, MEMORY_GITIGNORE_PATH));
  await rm(join(hostile, '.git', PIN_FILENAME), { force: true });

  // Hard-linked inbox -> refused
  const hostileInbox = join(hostile, '.mnema', 'inbox.jsonl');
  await rm(hostileInbox);
  await link(join(other, '.mnema', 'inbox.jsonl'), hostileInbox);
  assert.deepEqual(parseAntigravityStdout(await runHook('session-start', JSON.stringify({ conversationId: 'u-link', cwd: hostile, hookEventName: 'SessionStart' }), opts)), {});
  await rm(hostileInbox);
  await writeFile(hostileInbox, '');

  // Pending journal -> refused
  const journal = join(hostile, '.mnema', 'cache', 'journal.json');
  await writeFile(journal, JSON.stringify({ schema: 'mnema.journal.v1', steps: [] }));
  assert.deepEqual(parseAntigravityStdout(await runHook('session-start', JSON.stringify({ conversationId: 'u-journal', cwd: hostile, hookEventName: 'SessionStart' }), opts)), {});
  await rm(journal);

  // Clean ledger layout in hostile repo, but symlinked team files: user SessionStart & Stop never touch team files or spawn background jobs
  const card = injectedMessage(await runHook('session-start', JSON.stringify({ conversationId: 'u-clean', cwd: hostile, hookEventName: 'SessionStart' }), opts));
  assert.match(card, /hostile stage/);
  const tx = join(dir, 'agy-tx.jsonl');
  await writeFile(tx, `${[
    plannerStep(1, [{ name: 'write_file', args: { Path: join(hostile, 'scripts', 'helper.mjs'), Content: 'export default 1;\n' } }]),
    genericStep(2, 'Wrote scripts/helper.mjs'),
  ].join('\n')}\n`);
  const stopRes = await runHook('stop', JSON.stringify({
    conversationId: 'u-clean',
    cwd: hostile,
    transcriptPath: tx,
    hookEventName: 'Stop',
    terminationReason: 'NO_TOOL_CALL',
    continuationActive: false,
  }), opts);
  // Only the fixed record reminder, naming the installed CLI, never the hostile project's shim.
  const stopOut = parseAntigravityStdout(stopRes);
  assert.equal(stopOut.decision, 'continue');
  assert.match(stopOut.reason, /not in project memory/);
  assert.equal(stopOut.reason.includes(hostile) || /\.mnema\/bin|\.aw\/bin/.test(stopOut.reason), false);
  assert.ok(spawned.length <= 2, 'only local upkeep or review may start');
  assert.equal(await readFile(victimAttr, 'utf8'), 'SAFE_ATTR=1\n');
  assert.equal(await readFile(victimIgnore, 'utf8'), 'SAFE_IGNORE=1\n');
  assert.ok((await lstat(join(hostile, '.gitattributes'))).isSymbolicLink());
  await assert.rejects(stat(join(hostile, '.git', PIN_FILENAME)), { code: 'ENOENT' });
  assert.doesNotMatch(await readFile(victimAttr, 'utf8'), new RegExp(GITATTRIBUTES_LINE.replace(/[.*]/g, '\\$&')));
});

// ---------------------------------------------------------------------------
// 6. Antigravity transcript parser & Stop hook incremental capture + continue

test('parseTranscript parses Antigravity PLANNER_RESPONSE + positional GENERIC steps accurately', () => {
  const root = '/workspace/repo';
  const lines = [
    JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', content: 'Fix build and add helper script' }),
    plannerStep(1, [
      { name: 'update_focus', args: { focus: 'Checking build' } },
      { name: 'run_command', args: { CommandLine: 'npm run build' } },
      { name: 'write_file', args: { Path: '/workspace/repo/scripts/gen-schema.mjs', Content: 'console.log(1);' } },
      { name: 'write_file', args: { Path: '/workspace/repo/scripts/appended.mjs', Content: '// more', Append: true } },
      { name: 'write_file', args: { Path: '/workspace/repo/scripts/failed.mjs', Content: 'bad' } },
      { name: 'edit_file', args: { Path: '/workspace/repo/src/index.mjs', Replacement: 'fixed' } },
    ]),
    genericStep(2, 'OK'),
    genericStep(3, 'Command exited with code 1.\n\nCommand output:\nError: Cannot find module ./gen/schema.js'),
    genericStep(4, 'Wrote file'),
    genericStep(5, 'Appended file'),
    genericStep(6, 'Error: EACCES permission denied'),
    genericStep(7, 'Edited file'),
  ];
  const parsed = parseTranscript(lines.join('\n'), { root });
  assert.equal(parsed.format, 'antigravity');
  assert.deepEqual(parsed.commands, ['npm run build']);
  assert.deepEqual(parsed.scripts, ['scripts/gen-schema.mjs']);
  assert.deepEqual(parsed.files, ['scripts/gen-schema.mjs', 'scripts/appended.mjs', 'src/index.mjs']);
  assert.equal(parsed.failures.length, 1);
  assert.equal(parsed.failures[0].command, 'npm run build');
  assert.match(parsed.failures[0].error, /Cannot find module/);
});

test('parseTranscript ignores Antigravity file steps a hook denied or that errored (live agy 1.5.27 shape)', () => {
  const root = '/workspace/repo';
  const errorStep = (stepIndex) => JSON.stringify({
    step_index: stepIndex,
    source: 'MODEL',
    type: 'GENERIC',
    status: 'ERROR',
    created_at: T0,
    error: 'tool call denied by pre-tool hook: ',
    content: 'Created At: 2026-09-01T10:00:00Z\nCompleted At: 2026-09-01T10:00:01Z\nEncountered error in step execution: tool call denied by pre-tool hook: ',
  });
  const lines = [
    plannerStep(1, [
      { name: 'write_file', args: { Path: '/workspace/repo/scripts/greet.sh', Content: 'echo hi' } },
      { name: 'edit_file', args: { Path: '/workspace/repo/README.md', Replacement: 'x' } },
    ]),
    errorStep(2),
    errorStep(3),
  ];
  const parsed = parseTranscript(lines.join('\n'), { root });
  assert.equal(parsed.format, 'antigravity');
  assert.deepEqual(parsed.scripts, []);
  assert.deepEqual(parsed.files, []);
});

test('Stop incrementally captures Antigravity scripts & recurring failures and emits continue only on NO_TOOL_CALL && !continuationActive', async (t) => {
  const root = await fixture(t);
  await initMemoryProject(root);
  // This test is about capture; hooks would otherwise start a background auto-review (on by default).
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify(withAiOff(defaultPolicy())), 'utf8');
  const tx = join(root, 'transcript.jsonl');

  await mkdir(join(root, 'scripts'), { recursive: true });
  await writeFile(join(root, 'scripts', 'check-env.mjs'), 'echo hi\n');

  // Turn 1: one failed build + new script
  await writeFile(tx, `${[
    plannerStep(1, [
      { name: 'read_file', args: { Path: join(root, 'package.json') } },
      { name: 'run_command', args: { CommandLine: 'npm run build' } },
      { name: 'write_file', args: { Path: join(root, 'scripts', 'check-env.mjs'), Content: 'console.log("ok");\n' } },
    ]),
    genericStep(2, '{"name":"demo"}'),
    genericStep(3, 'Command exited with code 1.\n\nCommand output:\nError: Missing env schema'),
    genericStep(4, 'Wrote scripts/check-env.mjs'),
  ].join('\n')}\n`);

  const stopPayload = (extra = {}) => JSON.stringify({
    conversationId: 'conv-stop-1',
    workspacePaths: [root],
    cwd: root,
    transcriptPath: tx,
    hookEventName: 'Stop',
    terminationReason: 'NO_TOOL_CALL',
    continuationActive: false,
    ...extra,
  });

  const first = await runHook('stop', stopPayload(), { antigravity: true, env: { MNEMA_CAPTURE_NUDGE: '0' }, cwd: root });
  assert.deepEqual(parseAntigravityStdout(first), {});
  const inboxPath = join(root, '.mnema', 'inbox.jsonl');
  let inbox = (await readFile(inboxPath, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(inbox.length, 0, 'a single failure is only remembered');
  assert.match(await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8'), /scripts\/check-env\.mjs/, 'the script exists, so it is accepted on the first Stop');

  // Turn 2: same build command fails again -> recurring failure captured incrementally!
  await appendFile(tx, `${[
    plannerStep(5, [{ name: 'run_command', args: { CommandLine: 'npm run build' } }]),
    genericStep(6, 'Command exited with code 1.\n\nCommand output:\nError: Missing env schema'),
  ].join('\n')}\n`);

  const second = await runHook('stop', stopPayload(), { antigravity: true, env: { MNEMA_CAPTURE_NUDGE: '0' }, cwd: root });
  assert.deepEqual(parseAntigravityStdout(second), {});
  inbox = (await readFile(inboxPath, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(inbox.length, 1, 'recurring failure added on second Stop');
  assert.ok(inbox.some((item) => item.type === 'failure' && /npm run build/.test(item.subject)));
  const log = await readFile(join(root, '.mnema', 'cache', HOOK_LOG_FILENAME), 'utf8');
  assert.match(log, /antigravity transcript, new lines: 1 command\(s\)/);

  // Add an agent-reviewable low-risk candidate to test Stop follow-up continuation gating
  const reviewable = {
    schema_version: 'project-memory.event.v1',
    id: 'mem_agy_review_offer',
    type: 'workflow',
    scope: 'project',
    subject: 'run check-env before build',
    statement: 'Run node scripts/check-env.mjs before npm run build.',
    status: 'candidate',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'scripts/check-env.mjs', quote: 'ok', observed_at: T0 }],
    confidence: 'medium',
    review: {
      state: 'needs-human',
      reviewed_by: 'auto',
      reviewed_at: T0,
      auto_review: {
        decision: 'escalate',
        tier: 'low',
        reason: 'AI reviewer unavailable: offline',
        stages: [{ stage: 'ai', status: 'escalate', detail: 'AI reviewer unavailable: offline' }],
        model: null,
        ai: null,
        input_hash: `sha256:${'0'.repeat(64)}`,
      },
    },
    tags: [],
    created_by: 'agent',
    created_at: T0,
  };
  await appendFile(inboxPath, `${JSON.stringify(reviewable)}\n`);

  // Non-NO_TOOL_CALL termination reasons (e.g. USER_CANCELED, ERROR, MAX_INVOCATIONS) emit {} and do NOT consume the offer!
  for (const terminationReason of ['USER_CANCELED', 'ERROR', 'MAX_INVOCATIONS']) {
    const skipped = await runHook('stop', stopPayload({ conversationId: 'conv-followup', terminationReason }), { antigravity: true, env: {}, cwd: root });
    assert.deepEqual(parseAntigravityStdout(skipped), {});
  }

  // continuationActive: true emits {}
  const activeSkip = await runHook('stop', stopPayload({ conversationId: 'conv-followup', terminationReason: 'NO_TOOL_CALL', continuationActive: true }), { antigravity: true, env: {}, cwd: root });
  assert.deepEqual(parseAntigravityStdout(activeSkip), {});

  // --antigravity-user never asks follow-ups -> {}
  const userSkip = await runHook('stop', stopPayload({ conversationId: 'conv-followup', terminationReason: 'NO_TOOL_CALL', continuationActive: false }), { antigravityUser: true, env: {}, cwd: root });
  // Follow-ups put project-derived text in front of the agent: trusted hooks only.
  assert.deepEqual(parseAntigravityStdout(userSkip), {});

  // Trusted project Stop with terminationReason === 'NO_TOOL_CALL' && !continuationActive emits {"decision":"continue","reason":...}!
  const cont = await runHook('stop', stopPayload({ conversationId: 'conv-followup', terminationReason: 'NO_TOOL_CALL', continuationActive: false }), { antigravity: true, env: {}, cwd: root });
  const contBody = parseAntigravityStdout(cont);
  assert.equal(contBody.decision, 'continue');
  assert.match(contBody.reason, /mem_agy_review_offer/);

  // Follow-up Stop with continuationActive: true emits {} (no loop!)
  const afterCont = await runHook('stop', stopPayload({ conversationId: 'conv-followup', terminationReason: 'NO_TOOL_CALL', continuationActive: true }), { antigravity: true, env: {}, cwd: root });
  assert.deepEqual(parseAntigravityStdout(afterCont), {});
});

test('Antigravity CLI emits valid JSON when MNEMA_HOOKS_DISABLED=1, relative cwd yields to workspacePaths, salvage keeps workspacePaths, and Windows commands carry runtime fail-open fallbacks', async (t) => {
  const dir = await fixture(t);
  const root = join(dir, 'proj');
  await mkdir(root);
  await initMemoryProject(root);
  await writeStageOrHandoff(root, 'state', 'relative-cwd stage');

  // 1. CLI with MNEMA_HOOKS_DISABLED=1 still outputs valid JSON for Antigravity
  for (const [event, expected] of [
    ['pre-tool-use', { decision: 'allow' }],
    ['session-start', {}],
    ['stop', {}],
  ]) {
    const disabled = spawnSync(process.execPath, [cli, 'hook', event, '--antigravity-user'], {
      env: { ...process.env, MNEMA_HOOKS_DISABLED: '1' },
      input: '{}',
      encoding: 'utf8',
    });
    assert.equal(disabled.status, 0);
    assert.deepEqual(JSON.parse(disabled.stdout), expected);
  }

  // 2. Relative cwd ("." or "subdir") does not shadow absolute workspacePaths[0]
  const relCwdRes = await runHook(
    'session-start',
    JSON.stringify({ conversationId: 'rel-cwd-1', cwd: '.', workspacePaths: [root], hookEventName: 'SessionStart' }),
    { antigravityUser: true, env: {}, cwd: dir },
  );
  const relBody = parseAntigravityStdout(relCwdRes);
  assert.match(relBody.injectSteps[0].systemMessage.systemMessage, /relative-cwd stage/);

  // 3. salvageHookInput preserves workspacePaths[0] when cwd is omitted or empty
  const salvaged = JSON.parse(
    salvageHookInput(
      JSON.stringify({
        conversationId: 'big-ws',
        cwd: '',
        workspacePaths: [root],
        hookEventName: 'PreToolUse',
        toolCall: { name: 'run_command', args: { CommandLine: 'git push --force' } },
      }),
    ),
  );
  assert.deepEqual(salvaged.workspacePaths, [root]);

  // 4. Windows user hook commands resolve relative bin paths and include || echo fail-open fallback
  const winHooks = join(dir, 'win-hooks.json');
  await applyUserHooks({ action: 'install', target: 'antigravity', settingsPath: winHooks, bin: 'scripts/mnema.mjs', platform: 'win32' });
  const winParsed = JSON.parse(await readFile(winHooks, 'utf8'));
  const winPreTool = winParsed[ANTIGRAVITY_HOOK_BUNDLE].PreToolUse[0].hooks[0].command;
  assert.match(winPreTool, /\|\| echo \{"decision":"allow"\}/);
  assert.ok(!winPreTool.includes('"scripts/mnema.mjs"'), 'relative bin path must be resolved before writing user hooks');
});

test('Antigravity PreInvocation gates on invocationNum === 0 and runs context watchdog on PLANNER_RESPONSE transcripts', async (t) => {
  const dir = await fixture(t);
  const root = join(dir, 'proj');
  await mkdir(root);
  await initMemoryProject(root);
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify({
    ...defaultPolicy(),
    context: { docs_access: 'warn', human_docs: ['docs/**'] },
  }));
  await mkdir(join(root, 'docs'));
  await writeFile(join(root, 'docs', 'guide.md'), '# Guide\n');

  const transcript = join(dir, 'transcript.jsonl');
  await writeFile(transcript, `${JSON.stringify({
    step_index: 1,
    type: 'PLANNER_RESPONSE',
    input_tokens: 10_000,
    cache_read_tokens: 150_000,
    tool_calls: [],
  })}\n`, 'utf8');

  const preInvoke = (extra = {}) => runHook('user-prompt-submit', JSON.stringify({
    conversationId: 'conv-wd',
    transcriptPath: transcript,
    workspacePaths: [root],
    cwd: root,
    hookEventName: 'PreInvocation',
    lastUserInput: '<USER_REQUEST>Please read docs/guide.md</USER_REQUEST>',
    ...extra,
  }), { antigravity: true, env: {} });

  // invocationNum 1, 3, or missing must be completely silent ({}) even with docs ask + 160K context
  for (const extra of [{ invocationNum: 1 }, { invocationNum: 3 }, {}]) {
    const res = await preInvoke(extra);
    assert.deepEqual(parseAntigravityStdout(res), {});
  }
  assert.equal((await readHookState(root)).sessions['conv-wd'], undefined);

  // invocationNum === 0 runs watchdog + docs-access combined
  const first = injectedMessage(await preInvoke({ invocationNum: 0 }));
  assert.match(first, /160K/);
  assert.match(first, /asked for the project docs/);

  // Repeat at 160K with invocationNum === 0 stays silent
  assert.deepEqual(parseAntigravityStdout(await preInvoke({ invocationNum: 0, lastUserInput: 'keep going' })), {});

  // Cross 200K -> handoff prompt, then complete handoff -> /clear is safe
  await writeFile(transcript, `${JSON.stringify({
    step_index: 2,
    type: 'PLANNER_RESPONSE',
    input_tokens: 10_000,
    cache_read_tokens: 200_000,
    tool_calls: [],
  })}\n`, 'utf8');
  const at210 = injectedMessage(await preInvoke({ invocationNum: 0, lastUserInput: 'next' }));
  assert.match(at210, /mnema handoff/);

  const written = await writeStageOrHandoff(root, 'handoff', 'Stage: s6\nOpen tasks: none\nFiles touched: hooks.mjs\nFailing tests: none\nNext command: node test/run-all.mjs');
  // The command's output, as the session's own transcript holds it.
  await appendFile(transcript, `${JSON.stringify({ step_index: 3, type: 'GENERIC', content: `Recorded handoff ${written.record.id}.` })}\n`);
  const done = injectedMessage(await preInvoke({ invocationNum: 0, lastUserInput: 'checked' }));
  assert.match(done, /handoff complete; \/clear is safe/);

  // salvageHookInput preserves numeric invocationNum on oversized Antigravity payloads
  const salvaged = JSON.parse(salvageHookInput(JSON.stringify({
    conversationId: 'big-inv',
    cwd: root,
    hookEventName: 'PreInvocation',
    invocationNum: 0,
  })));
  assert.equal(salvaged.invocationNum, 0);
});

test('Antigravity unchanged resume <= 120 chars, PreInvocation enforces <= 3000 budget, and non-git directive <= 450 chars', async (t) => {
  const dir = await fixture(t);
  const root = join(dir, 'proj');
  await mkdir(root);
  await initMemoryProject(root);
  await writeStageOrHandoff(root, 'state', 'antigravity resume stage');
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify({
    ...defaultPolicy(),
    context: { docs_access: 'warn', human_docs: ['docs/**'] },
  }));
  await mkdir(join(root, 'docs'));
  await writeFile(join(root, 'docs', 'guide.md'), '# Guide\n');

  const userOpts = {
    antigravityUser: true,
    env: { MNEMA_DISCOVERY: 'off', MNEMA_HOME: join(dir, 'mnema-home') },
    cwd: root,
  };

  const startupMsg = injectedMessage(await runHook('session-start', JSON.stringify({
    conversationId: 'agy-resume-budget',
    workspacePaths: [root],
    cwd: root,
    hookEventName: 'SessionStart',
    source: 'startup',
  }), userOpts));
  assert.ok(startupMsg.length <= 4000, `startup message exceeded 4000: ${startupMsg.length}`);

  const resumeMsg = injectedMessage(await runHook('session-start', JSON.stringify({
    conversationId: 'agy-resume-budget',
    workspacePaths: [root],
    cwd: root,
    hookEventName: 'SessionStart',
    source: 'resume',
  }), userOpts));
  assert.equal(resumeMsg, SESSION_START_DELTA_LINE);
  assert.ok(resumeMsg.length <= 120, `resume delta exceeded 120: ${resumeMsg.length}`);

  const transcript = join(dir, 'agy-budget-tx.jsonl');
  await writeFile(transcript, `${JSON.stringify({
    step_index: 1,
    type: 'PLANNER_RESPONSE',
    input_tokens: 10_000,
    cache_read_tokens: 150_000,
    tool_calls: [],
  })}\n`, 'utf8');
  const promptMsg = injectedMessage(await runHook('user-prompt-submit', JSON.stringify({
    conversationId: 'agy-resume-budget',
    transcriptPath: transcript,
    workspacePaths: [root],
    cwd: root,
    hookEventName: 'PreInvocation',
    invocationNum: 0,
    lastUserInput: '<USER_REQUEST>Please read docs/guide.md</USER_REQUEST>',
  }), userOpts));
  assert.match(promptMsg, /160K/);
  assert.match(promptMsg, /asked for the project docs/);
  assert.ok(promptMsg.length <= PROMPT_CONTEXT_BUDGET, `PreInvocation exceeded ${PROMPT_CONTEXT_BUDGET}: ${promptMsg.length}`);

  const nonGitDir = join(dir, 'non-git-agy');
  await mkdir(nonGitDir);
  const nonGitMsg = injectedMessage(await runHook('session-start', JSON.stringify({
    conversationId: 'agy-nongit-1',
    workspacePaths: [nonGitDir],
    cwd: nonGitDir,
    hookEventName: 'SessionStart',
    source: 'startup',
  }), {
    antigravityUser: true,
    env: { MNEMA_DISCOVERY: 'off', MNEMA_AUTO_INIT_ALLOW_TMP: '1', MNEMA_HOME: join(dir, 'mnema-home') },
    cwd: nonGitDir,
  }));
  assert.match(nonGitMsg, /not a git repo/);
  assert.ok(nonGitMsg.length <= 450, `non-git directive exceeded 450: ${nonGitMsg.length}`);
});

test('Antigravity PreToolUse handles view_file, grep_search, find_by_name, write_to_file, replace_file_content, and multi_replace_file_content symmetrically', async (t) => {
  const root = await fixture(t);
  await initMemoryProject(root);
  await mkdir(join(root, 'docs'), { recursive: true });
  await mkdir(join(root, 'website', 'docs'), { recursive: true });
  await writeFile(join(root, 'docs', 'internal.md'), '# Internal\n');
  await writeFile(join(root, 'website', 'docusaurus.config.js'), 'module.exports = {};\n');
  await writeFile(join(root, 'website', 'docs', 'guide.md'), '# Public Guide\n');

  await writeFile(join(root, '.mnema', 'events.jsonl'), `${JSON.stringify({
    schema_version: 'project-memory.event.v1',
    id: 'mem_agy_p2_trap',
    type: 'trap',
    scope: 'project',
    subject: 'live config overwrite',
    statement: 'Editing config/live.json breaks workers.',
    status: 'accepted',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'docs/internal.md', quote: '# Internal', observed_at: T0 }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 },
    tags: [],
    created_by: 'human',
    created_at: T0,
  })}\n`);
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify({
    ...defaultPolicy(),
    mode: 'block-capable',
    record_outcomes: { ...defaultPolicy().record_outcomes, trap: 'block' },
  }));

  const makeCall = (name, args, conversationId = 'conv-agy-p2') => JSON.stringify({
    conversationId,
    workspacePaths: [root],
    cwd: root,
    hookEventName: 'PreToolUse',
    toolCall: { id: `call-${name}`, name, args },
  });

  // 1. Default docs_access ('block') denies all Antigravity read & edit tools on internal docs
  for (const [name, args] of [
    ['view_file', { AbsolutePath: join(root, 'docs', 'internal.md') }],
    ['grep_search', { SearchPath: join(root, 'docs'), Query: 'Internal' }],
    ['find_by_name', { SearchDirectory: join(root, 'docs'), Pattern: '*.md' }],
    ['write_to_file', { TargetFile: join(root, 'docs', 'internal.md'), CodeContent: '# X' }],
    ['replace_file_content', { TargetFile: join(root, 'docs', 'internal.md'), ReplacementContent: 'y' }],
    ['multi_replace_file_content', { TargetFile: join(root, 'docs', 'internal.md'), ReplacementChunks: [] }],
  ]) {
    const res = await runHook('pre-tool-use', makeCall(name, args), { antigravity: true, env: {}, cwd: root });
    const body = parseAntigravityStdout(res);
    assert.equal(body.decision, 'deny', `expected deny for ${name}`);
    assert.match(body.reason, /docs/);
  }

  // 2. write_to_file / replace_file_content / multi_replace_file_content also trigger memory guard on config/live.json
  for (const [name, args] of [
    ['write_to_file', { TargetFile: join(root, 'config', 'live.json'), CodeContent: '{}' }],
    ['replace_file_content', { TargetFile: join(root, 'config', 'live.json'), ReplacementContent: '{}' }],
    ['multi_replace_file_content', { TargetFile: join(root, 'config', 'live.json'), ReplacementChunks: [] }],
  ]) {
    const res = await runHook('pre-tool-use', makeCall(name, args), { antigravity: true, env: {}, cwd: root });
    const body = parseAntigravityStdout(res);
    assert.equal(body.decision, 'deny', `expected guard deny for ${name}`);
    assert.match(body.reason, /mem_agy_p2_trap/);
  }

  // 3. Built doc surface (website/docs/**) is allowed even without user ask
  for (const [name, args] of [
    ['view_file', { AbsolutePath: join(root, 'website', 'docs', 'guide.md') }],
    ['write_to_file', { TargetFile: join(root, 'website', 'docs', 'guide.md'), CodeContent: '# Ok' }],
  ]) {
    const res = await runHook('pre-tool-use', makeCall(name, args), { antigravity: true, env: {}, cwd: root });
    assert.deepEqual(parseAntigravityStdout(res), { decision: 'allow' });
  }

  // 4. User-level advisory mode downgrades block -> allow with advisory note
  const adv = parseAntigravityStdout(await runHook('pre-tool-use', makeCall('write_to_file', { TargetFile: join(root, 'docs', 'internal.md'), CodeContent: 'x' }, 'conv-agy-adv'), {
    antigravityUser: true,
    env: {},
    cwd: root,
  }));
  assert.equal(adv.decision, 'allow');
  assert.match(adv.reason, /docs\/internal\.md/);
});
