import { execFile as execFileCallback, spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { withAiOff } from './helpers/policy.mjs';
import {
  applyHooks,
  applyUserHooks,
  HOOK_TARGETS,
  hookStatus,
  inspectOpenCodePlugin,
  OPENCODE_HOOKS_PATH,
  OPENCODE_PLUGIN_DIR_NAME,
  OPENCODE_USER_HOOK_MARKER,
  opencodeUserConfigDir,
  opencodeUserPluginDir,
  renderHookChanges,
  renderOpenCodePluginIndex,
  renderOpenCodePluginPackageJson,
} from '../lib/memory/hook-install.mjs';
import {
  formatOpenCodeResponse,
  HOOK_BLOCK_EXIT_CODE,
  isOpenCodePayload,
  normalizeOpenCodeInput,
  OPENCODE_TOOL_MAP,
  opencodeEmptyStdout,
  parseHookInput,
  runHook,
  salvageHookInput,
  sessionCaptureHook,
} from '../lib/memory/hooks.mjs';
import { defaultOpenCodeDbPath, readOpenCodeSessionTranscript } from '../lib/memory/opencode-db.mjs';
import { readHookState } from '../lib/memory/hook-state.mjs';
import { defaultPolicy } from '../lib/memory/policy.mjs';
import { initMemoryProject, memoryPaths, readMemoryCorpus } from '../lib/memory/store.mjs';
import { errorLine, lastingFailures, oneLine, projectPath } from '../lib/memory/transcript.mjs';

const execFile = promisify(execFileCallback);
const cli = fromRepoRoot('bin', 'mnema.mjs');
const noopSpawn = () => ({ on() {}, unref() {} });
process.env.MNEMA_DISCOVERY = 'off';

function cleanEnv(extra = {}) {
  return {
    MNEMA_DISCOVERY: 'off',
    ...(process.env.MNEMA_HOME ? { MNEMA_HOME: process.env.MNEMA_HOME } : {}),
    ...extra,
  };
}

async function fixture(t, prefix = 'mnema-opencode-') {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function sqlVal(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return `'${String(v).replaceAll("'", "''")}'`;
}

async function createOpenCodeDb(dbPath, {
  sessions = [],
  messages = [],
  parts = [],
  omitTables = [],
  omitPartId = false,
} = {}) {
  await mkdir(dirname(dbPath), { recursive: true });
  let DatabaseSync = null;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch (error) {
    const unavailable = error?.code === 'ERR_UNKNOWN_BUILTIN_MODULE' || error?.code === 'ERR_MODULE_NOT_FOUND';
    if (!unavailable) throw error;
  }

  const partTableSql = omitPartId
    ? 'CREATE TABLE IF NOT EXISTS session_part (session_id TEXT, message_id TEXT, ordinal INTEGER, call_id TEXT, type TEXT, data TEXT, time_created INTEGER, time_updated INTEGER, PRIMARY KEY (message_id, ordinal));'
    : 'CREATE TABLE IF NOT EXISTS session_part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, ordinal INTEGER, call_id TEXT, type TEXT, data TEXT, time_created INTEGER, time_updated INTEGER);';

  if (DatabaseSync) {
    const db = new DatabaseSync(dbPath);
    try {
      if (!omitTables.includes('session_v2')) {
        db.exec('CREATE TABLE IF NOT EXISTS session_v2 (id TEXT PRIMARY KEY, directory TEXT, time_created INTEGER, time_updated INTEGER);');
        const insertSession = db.prepare('INSERT INTO session_v2 (id, directory, time_created, time_updated) VALUES (?, ?, ?, ?);');
        for (const s of sessions) {
          insertSession.run(s.id, s.directory ?? '', s.time_created ?? 1000, s.time_updated ?? 2000);
        }
      }
      if (!omitTables.includes('session_message')) {
        db.exec('CREATE TABLE IF NOT EXISTS session_message (id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER, type TEXT, data TEXT, time_created INTEGER);');
        const insertMsg = db.prepare('INSERT INTO session_message (id, session_id, seq, type, data, time_created) VALUES (?, ?, ?, ?, ?, ?);');
        for (const m of messages) {
          insertMsg.run(m.id, m.session_id, m.seq ?? 0, m.type ?? 'assistant', typeof m.data === 'string' ? m.data : JSON.stringify(m.data ?? {}), m.time_created ?? 1000);
        }
      }
      if (!omitTables.includes('session_part')) {
        db.exec(partTableSql);
        if (omitPartId) {
          const insertPart = db.prepare('INSERT INTO session_part (session_id, message_id, ordinal, call_id, type, data, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?);');
          for (const p of parts) {
            insertPart.run(p.session_id, p.message_id ?? 'msg-1', p.ordinal ?? 0, p.call_id ?? null, p.type ?? 'tool', typeof p.data === 'string' ? p.data : JSON.stringify(p.data ?? {}), p.time_created ?? 1000, p.time_updated ?? 1000);
          }
        } else {
          const insertPart = db.prepare('INSERT INTO session_part (id, session_id, message_id, ordinal, call_id, type, data, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);');
          for (const p of parts) {
            insertPart.run(p.id, p.session_id, p.message_id ?? 'msg-1', p.ordinal ?? 0, p.call_id ?? null, p.type ?? 'tool', typeof p.data === 'string' ? p.data : JSON.stringify(p.data ?? {}), p.time_created ?? 1000, p.time_updated ?? 1000);
          }
        }
      }
    } finally {
      db.close();
    }
    return;
  }

  const stmts = [];
  if (!omitTables.includes('session_v2')) {
    stmts.push('CREATE TABLE IF NOT EXISTS session_v2 (id TEXT PRIMARY KEY, directory TEXT, time_created INTEGER, time_updated INTEGER);');
    for (const s of sessions) {
      stmts.push(`INSERT INTO session_v2 (id, directory, time_created, time_updated) VALUES (${sqlVal(s.id)}, ${sqlVal(s.directory ?? '')}, ${sqlVal(s.time_created ?? 1000)}, ${sqlVal(s.time_updated ?? 2000)});`);
    }
  }
  if (!omitTables.includes('session_message')) {
    stmts.push('CREATE TABLE IF NOT EXISTS session_message (id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER, type TEXT, data TEXT, time_created INTEGER);');
    for (const m of messages) {
      const dataStr = typeof m.data === 'string' ? m.data : JSON.stringify(m.data ?? {});
      stmts.push(`INSERT INTO session_message (id, session_id, seq, type, data, time_created) VALUES (${sqlVal(m.id)}, ${sqlVal(m.session_id)}, ${sqlVal(m.seq ?? 0)}, ${sqlVal(m.type ?? 'assistant')}, ${sqlVal(dataStr)}, ${sqlVal(m.time_created ?? 1000)});`);
    }
  }
  if (!omitTables.includes('session_part')) {
    stmts.push(partTableSql);
    for (const p of parts) {
      const dataStr = typeof p.data === 'string' ? p.data : JSON.stringify(p.data ?? {});
      if (omitPartId) {
        stmts.push(`INSERT INTO session_part (session_id, message_id, ordinal, call_id, type, data, time_created, time_updated) VALUES (${sqlVal(p.session_id)}, ${sqlVal(p.message_id ?? 'msg-1')}, ${sqlVal(p.ordinal ?? 0)}, ${sqlVal(p.call_id ?? null)}, ${sqlVal(p.type ?? 'tool')}, ${sqlVal(dataStr)}, ${sqlVal(p.time_created ?? 1000)}, ${sqlVal(p.time_updated ?? 1000)});`);
      } else {
        stmts.push(`INSERT INTO session_part (id, session_id, message_id, ordinal, call_id, type, data, time_created, time_updated) VALUES (${sqlVal(p.id)}, ${sqlVal(p.session_id)}, ${sqlVal(p.message_id ?? 'msg-1')}, ${sqlVal(p.ordinal ?? 0)}, ${sqlVal(p.call_id ?? null)}, ${sqlVal(p.type ?? 'tool')}, ${sqlVal(dataStr)}, ${sqlVal(p.time_created ?? 1000)}, ${sqlVal(p.time_updated ?? 1000)});`);
      }
    }
  }
  await execFile('sqlite3', [dbPath, stmts.join('\n')]);
}

test('transcript.mjs exports shared helpers for OpenCode DB transcript parsing', () => {
  assert.equal(typeof lastingFailures, 'function');
  assert.equal(typeof oneLine, 'function');
  assert.equal(typeof projectPath, 'function');
  assert.equal(typeof errorLine, 'function');
  assert.equal(projectPath('/repo/src/a.js', '/repo'), 'src/a.js');
  assert.equal(oneLine('a\n  b\t c', 20), 'a b c');
  assert.equal(errorLine('Exit code 1\nError: boom\nmore'), 'Error: boom');
});

test('defaultOpenCodeDbPath honors OPENCODE_DB_PATH, MNEMA_OPENCODE_DB_PATH, XDG_DATA_HOME, and Windows LOCALAPPDATA fallback', async (t) => {
  const dir = await fixture(t);
  assert.equal(defaultOpenCodeDbPath({ OPENCODE_DB_PATH: '/custom/oc.db' }, dir), '/custom/oc.db');
  assert.equal(defaultOpenCodeDbPath({ MNEMA_OPENCODE_DB_PATH: '/custom/mnema-oc.db' }, dir), '/custom/mnema-oc.db');
  assert.equal(defaultOpenCodeDbPath({ XDG_DATA_HOME: join(dir, 'xdg') }, dir), join(dir, 'xdg', 'opencode', 'opencode.db'));
  assert.equal(defaultOpenCodeDbPath({}, dir, 'linux'), join(dir, '.local', 'share', 'opencode', 'opencode.db'));
  const winApp = join(dir, 'AppDataLocal');
  assert.equal(defaultOpenCodeDbPath({ LOCALAPPDATA: winApp }, dir, 'win32'), join(winApp, 'opencode', 'opencode.db'));
});

test('readOpenCodeSessionTranscript guards off-limits/invalid inputs and parses session_part + session_message fallback', async (t) => {
  const dir = await fixture(t);
  const root = join(dir, 'repo');
  await mkdir(root, { recursive: true });

  const offLimits = await readOpenCodeSessionTranscript('/Users/vault/opencode.db', 'ses-1');
  assert.equal(offLimits.found, false);

  const missingDb = await readOpenCodeSessionTranscript(join(dir, 'missing.db'), 'ses-1');
  assert.equal(missingDb.found, false);

  const badId = await readOpenCodeSessionTranscript(join(dir, 'missing.db'), 'bad\nid');
  assert.equal(badId.found, false);

  const emptyTablesDb = join(dir, 'no-tables.db');
  await createOpenCodeDb(emptyTablesDb, { omitTables: ['session_v2', 'session_message', 'session_part'] });
  assert.equal((await readOpenCodeSessionTranscript(emptyTablesDb, 'ses-1')).found, false);

  const dbPath = join(dir, 'opencode.db');
  await createOpenCodeDb(dbPath, {
    sessions: [{ id: 'ses-1', directory: root, time_created: 1000, time_updated: 5000 }],
    messages: [
      { id: 'msg-1', session_id: 'ses-1', seq: 1, type: 'user', data: { role: 'user', content: 'run tests' } },
      {
        id: 'msg-2',
        session_id: 'ses-1',
        seq: 2,
        type: 'assistant',
        data: {
          role: 'assistant',
          content: [
            {
              type: 'tool',
              id: 'call-fallback',
              tool: 'write_file',
              state: { status: 'completed', input: { file_path: join(root, 'scripts', 'helper.sh') } },
            },
          ],
        },
      },
    ],
    parts: [
      {
        id: 'part-1',
        session_id: 'ses-1',
        message_id: 'msg-2',
        ordinal: 1,
        type: 'tool',
        data: {
          type: 'tool',
          id: 'call-1',
          tool: 'bash',
          state: { status: 'error', input: { command: 'npm test' }, error: 'Assertion failed in suite', metadata: { exitCode: 1 } },
        },
      },
      {
        id: 'part-2',
        session_id: 'ses-1',
        message_id: 'msg-2',
        ordinal: 2,
        type: 'tool',
        data: {
          type: 'tool',
          id: 'call-2',
          tool: 'bash',
          state: { status: 'error', input: { command: 'npm test' }, error: 'Assertion failed in suite', metadata: { exitCode: 1 } },
        },
      },
      {
        id: 'part-3',
        session_id: 'ses-1',
        message_id: 'msg-2',
        ordinal: 3,
        type: 'tool',
        data: {
          type: 'tool',
          id: 'call-3',
          tool: 'edit',
          state: { status: 'completed', input: { filePath: join(root, 'src', 'app.mjs') } },
        },
      },
      {
        id: 'part-4',
        session_id: 'ses-1',
        message_id: 'msg-2',
        ordinal: 4,
        type: 'tool',
        data: {
          type: 'tool',
          id: 'call-4',
          tool: 'apply_patch',
          state: { status: 'completed', input: { patch: '*** Begin Patch\n*** Add File: scripts/deploy.mjs\n*** Update File: README.md\n*** End Patch\n' } },
        },
      },
    ],
  });

  const parsed = await readOpenCodeSessionTranscript(dbPath, 'ses-1', { root });
  assert.equal(parsed.found, true);
  assert.equal(parsed.format, 'opencode');
  assert.equal(parsed.updatedAtMs, 5000);
  assert.ok(typeof parsed.signature === 'string' && parsed.signature.length > 0);
  assert.deepEqual(parsed.commands, ['npm test']);
  assert.deepEqual(parsed.files, ['src/app.mjs', 'scripts/deploy.mjs', 'README.md', 'scripts/helper.sh']);
  assert.deepEqual(parsed.scripts, ['scripts/deploy.mjs', 'scripts/helper.sh']);
  assert.equal(parsed.failures.length, 1);
  assert.equal(parsed.failures[0].command, 'npm test');
  assert.equal(parsed.failures[0].count, 2);

  // Verify sqlite3 CLI fallback produces identical extracted data if sqlite3 is installed
  const cliParsed = await readOpenCodeSessionTranscript(dbPath, 'ses-1', { root, useSqliteCli: true });
  if (cliParsed.found) {
    assert.deepEqual(cliParsed.commands, parsed.commands);
    assert.deepEqual(cliParsed.files, parsed.files);
    assert.deepEqual(cliParsed.scripts, parsed.scripts);
    assert.equal(cliParsed.signature, parsed.signature);
  }
});

test('readOpenCodeSessionTranscript: `recent` holds only what changed after the last cursor', async (t) => {
  const dir = await fixture(t);
  const call = (id, command, time) => ({
    id, session_id: 'ses-1', message_id: 'msg-1', ordinal: time, type: 'tool', time_updated: time,
    data: { type: 'tool', id: `call-${id}`, tool: 'bash', state: { status: 'completed', input: { command }, metadata: { exitCode: 0 } } },
  });
  const read = async (name, parts, since) => {
    const dbPath = join(dir, `${name}.db`);
    await createOpenCodeDb(dbPath, { sessions: [{ id: 'ses-1', directory: dir }], parts });
    return readOpenCodeSessionTranscript(dbPath, 'ses-1', { since });
  };
  const first = await read('one', [call('a', 'npm test', 10), call('b', 'npm run lint', 20)], null);
  assert.deepEqual([first.recent.commands, first.cursor], [['npm test', 'npm run lint'], 20]);
  const textOnly = await read('two', [call('a', 'npm test', 10), call('b', 'npm run lint', 20)], first.cursor);
  assert.deepEqual([textOnly.recent.commands, textOnly.commands.length], [[], 2]);
  const later = await read('three', [call('a', 'npm test', 30), call('b', 'npm run lint', 20)], first.cursor);
  assert.deepEqual([later.recent.commands, later.cursor], [['npm test'], 30], 'a call that finished late is new');
});

test('isOpenCodePayload, normalizeOpenCodeInput, OPENCODE_TOOL_MAP, and formatOpenCodeResponse', () => {
  assert.equal(OPENCODE_TOOL_MAP.bash, 'Bash');
  assert.equal(OPENCODE_TOOL_MAP.edit, 'Edit');
  assert.equal(OPENCODE_TOOL_MAP.write, 'Write');
  assert.equal(OPENCODE_TOOL_MAP.patch, 'apply_patch');
  assert.equal(OPENCODE_TOOL_MAP.read, 'Read');
  assert.equal(OPENCODE_TOOL_MAP.grep, 'Grep');
  assert.equal(OPENCODE_TOOL_MAP.glob, 'Glob');

  const raw = {
    sessionID: 'ses_abc',
    cwd: '/tmp/proj',
    tool: 'edit',
    input: { filePath: '/tmp/proj/src/index.mjs' },
  };
  assert.equal(isOpenCodePayload(raw), true);
  assert.equal(isOpenCodePayload({ session_id: 'claude-1', tool_name: 'Bash' }), false);

  const normalized = normalizeOpenCodeInput(raw);
  assert.equal(normalized.session_id, 'ses_abc');
  assert.equal(normalized.tool_name, 'Edit');
  assert.equal(normalized.tool_input.file_path, '/tmp/proj/src/index.mjs');

  const forced = parseHookInput(JSON.stringify({ session_id: 'ses_2', tool_name: 'bash', tool_input: { command: 'ls' } }), { opencode: true });
  assert.equal(forced._opencode, true);
  assert.equal(forced.tool_name, 'Bash');

  assert.equal(opencodeEmptyStdout('pre-tool-use'), '{}\n');
  assert.deepEqual(
    JSON.parse(formatOpenCodeResponse('pre-tool-use', { exitCode: HOOK_BLOCK_EXIT_CODE, stderr: 'blocked!\n', stdout: '', outcome: 'block' }).stdout),
    { decision: 'deny', reason: 'blocked!' },
  );
  assert.deepEqual(
    JSON.parse(formatOpenCodeResponse('pre-tool-use', { exitCode: HOOK_BLOCK_EXIT_CODE, stderr: 'ask human', stdout: '', outcome: 'needs_human' }).stdout),
    { decision: 'ask', reason: 'ask human' },
  );
  assert.deepEqual(
    JSON.parse(formatOpenCodeResponse('pre-tool-use', { exitCode: 0, stderr: '', stdout: JSON.stringify({ hookSpecificOutput: { additionalContext: 'note' } }), outcome: 'warn' }).stdout),
    { decision: 'allow', additionalContext: 'note' },
  );
  assert.deepEqual(
    JSON.parse(formatOpenCodeResponse('session-start', { exitCode: 0, stderr: '', stdout: JSON.stringify({ hookSpecificOutput: { additionalContext: 'card' } }) }).stdout),
    { additionalContext: 'card' },
  );
  assert.deepEqual(
    JSON.parse(formatOpenCodeResponse('pre-compact', { exitCode: 0, stderr: '', stdout: 'Keep tests\n' }).stdout),
    { compactInstructions: 'Keep tests' },
  );
  assert.deepEqual(
    JSON.parse(formatOpenCodeResponse('stop', { exitCode: 0, stderr: '', stdout: JSON.stringify({ decision: 'block', reason: 'ignored' }) }).stdout),
    {},
  );
});

test('OpenCode user & project plugin install/uninstall is byte-stable and never clobbers opencode.jsonc', async (t) => {
  const dir = await fixture(t);
  const home = join(dir, 'home');
  const root = join(dir, 'repo');
  await mkdir(home, { recursive: true });
  await mkdir(root, { recursive: true });
  await execFile('git', ['init', '-q'], { cwd: root });
  await initMemoryProject(root);

  assert.ok(HOOK_TARGETS.includes('opencode'));
  assert.equal(opencodeUserConfigDir({ HOME: home }), join(home, '.config', 'opencode'));
  assert.equal(opencodeUserPluginDir({ HOME: home }), join(home, '.config', 'opencode', 'plugins', OPENCODE_PLUGIN_DIR_NAME));

  const userConfigDir = opencodeUserConfigDir({ HOME: home });
  await mkdir(userConfigDir, { recursive: true });
  const jsoncPath = join(userConfigDir, 'opencode.jsonc');
  const jsoncBytes = '{\n  // keep me\n  "model": "anthropic/claude-sonnet-4-5",\n}\n';
  await writeFile(jsoncPath, jsoncBytes, 'utf8');

  const userPlugin = opencodeUserPluginDir({ HOME: home });
  const installed = await applyUserHooks({ action: 'install', target: 'opencode', bin: cli, env: process.env, home });
  assert.equal(installed.changes[0].result, 'created');
  assert.equal(installed.changes[0].path, userPlugin);
  assert.equal(await readFile(jsoncPath, 'utf8'), jsoncBytes);

  const pkg = JSON.parse(await readFile(join(userPlugin, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'mnema-opencode-plugin');
  assert.equal(pkg.type, 'module');
  assert.deepEqual(pkg.exports, { '.': './index.mjs', './server': './index.mjs' });

  const idx = await readFile(join(userPlugin, 'index.mjs'), 'utf8');
  assert.ok(idx.includes(OPENCODE_USER_HOOK_MARKER));
  assert.ok(idx.includes('--opencode-user'));

  const inspected = await inspectOpenCodePlugin(userPlugin);
  assert.equal(inspected.installed, true);
  assert.deepEqual(inspected.bins, [cli]);
  assert.equal(inspected.missing.length, 0);

  const unchanged = await applyUserHooks({ action: 'install', target: 'opencode', bin: cli, env: process.env, home });
  assert.equal(unchanged.changes[0].result, 'unchanged');

  const textSummary = renderHookChanges(installed, { opencodeUser: true });
  assert.match(textSummary, /OpenCode user hooks/);

  const removed = await applyUserHooks({ action: 'uninstall', target: 'opencode', bin: cli, env: process.env, home });
  assert.equal(removed.changes[0].result, 'removed');
  await assert.rejects(stat(userPlugin));
  assert.equal(await readFile(jsoncPath, 'utf8'), jsoncBytes);

  // Project-level install & hookStatus
  const projInstall = await applyHooks(root, { action: 'install', targets: ['opencode'] });
  assert.equal(projInstall.changes[0].result, 'created');
  assert.equal(projInstall.changes[0].path, OPENCODE_HOOKS_PATH);
  const projIdx = await readFile(join(root, OPENCODE_HOOKS_PATH, 'index.mjs'), 'utf8');
  assert.ok(projIdx.includes("'--opencode'") || projIdx.includes('"--opencode"'));

  const status = await hookStatus(root, { env: process.env, home });
  const ocStatus = status.targets.find((item) => item.target === 'opencode');
  assert.equal(ocStatus.installed, true);

  const projUnchanged = await applyHooks(root, { action: 'install', targets: ['opencode'] });
  assert.equal(projUnchanged.changes[0].result, 'unchanged');

  const projRemoved = await applyHooks(root, { action: 'uninstall', targets: ['opencode'] });
  assert.equal(projRemoved.changes[0].result, 'removed');
  await assert.rejects(stat(join(root, OPENCODE_HOOKS_PATH)));
});

test('OpenCode runHook handles session-start (non-git & git), pre-tool-use advisory, pre-compact capture + instructions, and stop SQLite capture', async (t) => {
  const dir = await fixture(t);
  const nonGit = join(dir, 'plain-dir');
  await mkdir(nonGit, { recursive: true });

  const nonGitRes = await runHook('session-start', JSON.stringify({ sessionID: 'ses-nongit', cwd: nonGit }), {
    env: cleanEnv({ HOME: dir, AW_MEMORY_AUTO_INIT_ALLOW_TMP: '1' }),
    opencode: true,
    opencodeUser: true,
    spawnImpl: noopSpawn,
  });
  assert.equal(nonGitRes.exitCode, 0);
  const nonGitBody = JSON.parse(nonGitRes.stdout);
  assert.ok(typeof nonGitBody.additionalContext === 'string' && nonGitBody.additionalContext.includes('bootstrap-repo'));
  assert.ok(nonGitBody.additionalContext.length <= 450);

  const root = join(dir, 'repo');
  await mkdir(root, { recursive: true });
  await execFile('git', ['init', '-q'], { cwd: root });
  await initMemoryProject(root);
  const policyPath = memoryPaths(root).policy;
  const policy = {
    ...defaultPolicy(),
    mode: 'block-capable',
    blocked_commands: ['rm -rf *'],
    human_only_commands: ['git push --force'],
    context: { docs_access: 'block', human_docs: ['docs/**'] },
    upkeep: { catch_up_hours: 0 },
  };
  await writeFile(policyPath, `${JSON.stringify(withAiOff(policy), null, 2)}\n`, 'utf8');

  const dbPath = join(dir, 'opencode.db');
  await createOpenCodeDb(dbPath, {
    sessions: [{ id: 'ses-oc-1', directory: root, time_created: 1000, time_updated: 3000 }],
    parts: [
      {
        id: 'p1',
        session_id: 'ses-oc-1',
        ordinal: 1,
        type: 'tool',
        data: {
          type: 'tool',
          id: 'c1',
          tool: 'write',
          state: { status: 'completed', input: { filePath: join(root, 'scripts', 'build-it.sh') } },
        },
      },
    ],
  });

  // Pre-tool-use advisory in user mode, blocking in project mode
  const advRes = await runHook('pre-tool-use', JSON.stringify({
    sessionID: 'ses-oc-1',
    cwd: root,
    tool: 'bash',
    input: { command: 'rm -rf /tmp/x' },
  }), { root, env: cleanEnv({ HOME: dir }), opencode: true, opencodeUser: true, spawnImpl: noopSpawn });
  assert.equal(advRes.exitCode, 0);
  const advBody = JSON.parse(advRes.stdout);
  assert.equal(advBody.decision, 'allow');
  assert.match(advBody.additionalContext, /rm -rf|blocked/i);

  const blkRes = await runHook('pre-tool-use', JSON.stringify({
    sessionID: 'ses-oc-1',
    cwd: root,
    tool: 'bash',
    input: { command: 'rm -rf /tmp/x' },
  }), { root, env: cleanEnv({ HOME: dir }), opencode: true, opencodeUser: false, spawnImpl: noopSpawn });
  assert.equal(blkRes.exitCode, 0);
  const blkBody = JSON.parse(blkRes.stdout);
  assert.equal(blkBody.decision, 'deny');
  assert.match(blkBody.reason, /rm -rf|blocked/i);

  // pre-compact in user mode captures from SQLite AND returns compactInstructions
  const compactRes = await runHook('pre-compact', JSON.stringify({
    sessionID: 'ses-oc-1',
    cwd: root,
    opencode_db_path: dbPath,
  }), { root, env: cleanEnv({ HOME: dir }), opencode: true, opencodeUser: true, spawnImpl: noopSpawn });
  assert.equal(compactRes.exitCode, 0);
  const compactBody = JSON.parse(compactRes.stdout);
  assert.ok(typeof compactBody.compactInstructions === 'string' && compactBody.compactInstructions.includes('Not yet in memory'));

  const corpusAfterCompact = await readMemoryCorpus(root);
  assert.ok(corpusAfterCompact.records.some((r) => r.statement.includes('scripts/build-it.sh')));

  // Debounce check: repeated stop with same opencode_sig does not add duplicates
  const stateBefore = await readHookState(root);
  assert.ok(stateBefore.sessions['ses-oc-1']?.opencode_sig);

  const stopRes = await runHook('stop', JSON.stringify({
    sessionID: 'ses-oc-1',
    cwd: root,
    opencode_db_path: dbPath,
  }), { root, env: cleanEnv({ HOME: dir }), opencode: true, opencodeUser: true, spawnImpl: noopSpawn });
  assert.equal(stopRes.exitCode, 0);
  assert.deepEqual(JSON.parse(stopRes.stdout), {});

  // A project-level Stop has no way to show the agent a review request, so it must not record one either.
  await writeFile(memoryPaths(root).inbox, `${JSON.stringify({
    schema_version: 'project-memory.event.v1',
    id: 'mem_cand_low_1',
    type: 'workflow',
    scope: 'project',
    subject: 'build output',
    statement: 'build succeeded cleanly',
    status: 'candidate',
    valid_from: '2026-12-13T00:00:00Z',
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    created_by: 'agent',
    created_at: '2026-12-13T00:00:00Z',
    evidence: [{ kind: 'file', ref: 'package.json:1', quote: 'mnema', observed_at: '2026-12-13T00:00:00Z' }],
    confidence: 'medium',
    tags: [],
    review: {
      reviewed_by: 'auto',
      reviewed_at: '2026-12-13T00:00:00Z',
      state: 'needs-human',
      auto_review: {
        decision: 'escalate',
        tier: 'low',
        reason: 'AI reviewer unavailable',
        model: null,
        ai: null,
        input_hash: `sha256:${'0'.repeat(64)}`,
        stages: [{ stage: 'ai', status: 'escalate', detail: 'AI reviewer unavailable' }],
      },
    },
  })}\n`, 'utf8');
  await runHook('stop', JSON.stringify({ sessionID: 'ses-oc-1', cwd: root, opencode_db_path: dbPath }), { root, env: cleanEnv({ HOME: dir }), opencode: true, spawnImpl: noopSpawn });
  const afterProjectStop = await readHookState(root);
  assert.deepEqual(Object.keys(afterProjectStop.in_session_offers), []);
  assert.equal(afterProjectStop.sessions['ses-oc-1'].in_session_review_at, undefined);
});

test('Generated OpenCode plugin index.mjs executes all hooks against mock OpenCode v2.5.1 ctx (including RTK rewrite and gate)', async (t) => {
  const dir = await fixture(t);
  const home = join(dir, 'home');
  const root = join(dir, 'repo');
  const fakeBinDir = join(dir, 'fake-bin');
  await mkdir(home, { recursive: true });
  await mkdir(root, { recursive: true });
  await mkdir(fakeBinDir, { recursive: true });
  await execFile('git', ['init', '-q'], { cwd: root });
  await initMemoryProject(root);
  const policy = {
    ...defaultPolicy(),
    mode: 'block-capable',
    blocked_commands: ['rm -rf *'],
    upkeep: { catch_up_hours: 0 },
  };
  await writeFile(memoryPaths(root).policy, `${JSON.stringify(withAiOff(policy), null, 2)}\n`, 'utf8');

  // Fake rtk binary matching rtk 0.51.0 rewrite (exit 3 on rewrite, exit 1 otherwise)
  const rtkPath = join(fakeBinDir, 'rtk');
  await writeFile(rtkPath, '#!/bin/sh\nif [ "$1" = "rewrite" ]; then shift; printf "rtk %s" "$*"; exit 3; fi\nexit 1\n', 'utf8');
  await chmod(rtkPath, 0o755);

  const pluginDir = join(dir, 'plugin');
  await mkdir(pluginDir, { recursive: true });
  await writeFile(join(pluginDir, 'package.json'), renderOpenCodePluginPackageJson(), 'utf8');
  // Install as project plugin so guard blocks (throws Error) on dangerous command
  await writeFile(join(pluginDir, 'index.mjs'), renderOpenCodePluginIndex({ bin: cli, user: false, env: process.env }), 'utf8');
  await writeFile(join(pluginDir, 'rtk.json'), JSON.stringify({ enabled: true }) + '\n', 'utf8');

  const prevPath = process.env.PATH;
  const prevAllowTmp = process.env.AW_MEMORY_AUTO_INIT_ALLOW_TMP;
  process.env.PATH = `${fakeBinDir}${delimiter}${prevPath ?? ''}`;
  process.env.AW_MEMORY_AUTO_INIT_ALLOW_TMP = '1';
  t.after(() => {
    process.env.PATH = prevPath;
    if (prevAllowTmp === undefined) delete process.env.AW_MEMORY_AUTO_INIT_ALLOW_TMP;
    else process.env.AW_MEMORY_AUTO_INIT_ALLOW_TMP = prevAllowTmp;
  });

  const mod = await import(`${pathToFileURL(join(pluginDir, 'index.mjs')).href}?t=${Date.now()}`);
  assert.equal(typeof mod.default?.id, 'string');
  assert.ok(mod.default.id.length > 0);
  const registered = { session: {}, tool: {}, shell: {}, events: [] };
  let idleFired = false;
  const ctx = {
    location: { directory: root },
    session: {
      hook(name, fn) { registered.session[name] = fn; },
      async get() { return { directory: root }; },
    },
    tool: {
      hook(name, fn) { registered.tool[name] = fn; },
    },
    shell: {
      hook(name, fn) { registered.shell[name] = fn; },
    },
    event: {
      async subscribe({ signal }) {
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'session.idle', properties: { sessionID: 'ses-live-1' } };
            idleFired = true;
            await new Promise((resolve) => {
              if (signal.aborted) resolve();
              else signal.addEventListener('abort', resolve, { once: true });
            });
          },
        };
      },
    },
  };

  const cleanup = await mod.default.setup(ctx);
  assert.equal(typeof cleanup, 'function');

  // 1. context hook: session-start + user-prompt-submit
  const contextPayload = {
    sessionID: 'ses-live-1',
    system: [],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'check README.md please' }] }],
  };
  await registered.session.context(contextPayload);
  assert.ok(contextPayload.system.length >= 1);
  assert.ok(contextPayload.system.some((part) => part.type === 'text' && part.text.length > 0));

  // 2. tool.execute.before: RTK rewrite for bash + throw on guard deny
  const expectedRtk = (cmd) => (process.platform === 'win32' ? cmd : `rtk ${cmd}`);
  const bashCtx = { sessionID: 'ses-live-1', tool: 'bash', input: { command: 'git status' } };
  await registered.tool['execute.before'](bashCtx);
  assert.equal(bashCtx.input.command, expectedRtk('git status'));

  await assert.rejects(
    registered.tool['execute.before']({ sessionID: 'ses-live-1', tool: 'bash', input: { command: 'rm -rf /tmp/x' } }),
    /rm -rf|guard stopped/i,
  );

  // 3. shell.create.before: RTK rewrite + throw on guard deny
  const shellCtx = { sessionID: 'ses-live-1', command: 'git status' };
  await registered.shell['create.before'](shellCtx);
  assert.equal(shellCtx.command, expectedRtk('git status'));

  await assert.rejects(
    registered.shell['create.before']({ sessionID: 'ses-live-1', command: 'rm -rf /tmp/x' }),
    /rm -rf|guard stopped/i,
  );

  // 4. compaction hook: injects compactInstructions & resets session-start state
  const compactPayload = { sessionID: 'ses-live-1', system: [] };
  await registered.session.compaction(compactPayload);
  assert.ok(compactPayload.system.some((part) => part.type === 'text' && part.text.includes('Not yet in memory')));

  // Wait briefly for idle event generator
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(idleFired, true);
  cleanup();
});

test('OpenCode plugin: id check, session.get location.directory, cached bootContext + pendingNotes, shell.create.before cwd/dedup, backups, salvageHookInput, and session_part without id', async (t) => {
  const dir = await fixture(t);
  const home = join(dir, 'home');
  const root = join(dir, 'repo');
  const fakeBinDir = join(dir, 'fake-bin');
  await mkdir(home, { recursive: true });
  await mkdir(root, { recursive: true });
  await mkdir(fakeBinDir, { recursive: true });
  await execFile('git', ['init', '-q'], { cwd: root });
  await initMemoryProject(root);
  await writeFile(memoryPaths(root).policy, `${JSON.stringify(withAiOff({
    ...defaultPolicy(),
    mode: 'block-capable',
    blocked_commands: ['rm -rf *'],
    upkeep: { catch_up_hours: 0 },
  }), null, 2)}\n`, 'utf8');

  // 1. inspectOpenCodePlugin rejects missing id inside define({...})
  const badPluginDir = join(dir, 'bad-plugin');
  await mkdir(badPluginDir, { recursive: true });
  await writeFile(join(badPluginDir, 'package.json'), renderOpenCodePluginPackageJson(), 'utf8');
  const validIdx = renderOpenCodePluginIndex({ bin: cli, user: true, env: process.env });
  await writeFile(join(badPluginDir, 'index.mjs'), validIdx.replace(/id:\s*"mnema\.memory",\s*/, ''), 'utf8');
  const badInspect = await inspectOpenCodePlugin(badPluginDir, { user: true });
  assert.equal(badInspect.installed, false);
  assert.match(badInspect.detail ?? '', /id/i);

  // 2. applyUserHooks backs up overwritten package.json & index.mjs into plugins/ (not inside pluginDir)
  const userPlugin = opencodeUserPluginDir({ HOME: home });
  await mkdir(userPlugin, { recursive: true });
  await writeFile(join(userPlugin, 'package.json'), '{"name":"old"}\n', 'utf8');
  await writeFile(join(userPlugin, 'index.mjs'), '// old\n', 'utf8');
  const updated = await applyUserHooks({ action: 'install', target: 'opencode', bin: cli, env: process.env, home });
  assert.equal(updated.changes[0].result, 'updated');
  const pluginsParentFiles = await readdir(dirname(userPlugin));
  assert.ok(pluginsParentFiles.some((f) => f.startsWith(`${OPENCODE_PLUGIN_DIR_NAME}-package.json.mnema-backup-`)));
  assert.ok(pluginsParentFiles.some((f) => f.startsWith(`${OPENCODE_PLUGIN_DIR_NAME}-index.mjs.mnema-backup-`)));
  const pluginDirFiles = await readdir(userPlugin);
  assert.deepEqual(pluginDirFiles.sort(), ['index.mjs', 'package.json']);

  // 3. Spy CLI to verify cached bootContext (no turn-2 spawn), advisory pendingNotes, shell dedup, and session.get({ location: { directory } })
  const hookLogPath = join(dir, 'hook-calls.log');
  const spyCliPath = join(dir, 'spy-cli.mjs');
  await writeFile(spyCliPath, `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
const event = process.argv[3];
const raw = readFileSync(0, 'utf8');
const payload = raw ? JSON.parse(raw) : {};
appendFileSync(${JSON.stringify(hookLogPath)}, JSON.stringify({ event, cwd: payload.cwd, cmd: payload.input?.command ?? null, source: payload.source }) + '\\n');
if (event === 'session-start') {
  process.stdout.write(JSON.stringify({ additionalContext: 'CACHED_BOOT_CARD', ...(payload.source === 'compact' ? { afterCompact: 'RECORD_NOW' } : {}) }) + '\\n');
} else if (event === 'user-prompt-submit' && payload.prompt === 'resume thr_1') {
  process.stdout.write(JSON.stringify({ additionalContext: 'CATCH_UP' }) + '\\n');
} else if (event === 'pre-tool-use' && payload.input?.filePath) {
  process.stdout.write(JSON.stringify({ decision: 'allow', additionalContext: 'DOMAIN_RULES\\n\\nGUARD_NOTE', rules: 'DOMAIN_RULES' }) + '\\n');
} else if (event === 'pre-tool-use') {
  process.stdout.write(JSON.stringify({ decision: 'allow', additionalContext: 'ADVISORY_NOTE_1' }) + '\\n');
} else if (event === 'pre-compact') {
  process.stdout.write(JSON.stringify({ compactInstructions: 'KEEP_VERBATIM' }) + '\\n');
} else {
  process.stdout.write('{}\\n');
}
`, 'utf8');
  await chmod(spyCliPath, 0o755);

  const rtkPath = join(fakeBinDir, 'rtk');
  await writeFile(rtkPath, '#!/bin/sh\nif [ "$1" = "rewrite" ]; then shift; echo "rtk $*"; exit 0; fi\nexit 1\n', 'utf8');
  await chmod(rtkPath, 0o755);

  const prevPath = process.env.PATH;
  const prevAllowTmp = process.env.AW_MEMORY_AUTO_INIT_ALLOW_TMP;
  process.env.PATH = `${fakeBinDir}${delimiter}${prevPath ?? ''}`;
  process.env.AW_MEMORY_AUTO_INIT_ALLOW_TMP = '1';
  t.after(() => {
    process.env.PATH = prevPath;
    if (prevAllowTmp === undefined) delete process.env.AW_MEMORY_AUTO_INIT_ALLOW_TMP;
    else process.env.AW_MEMORY_AUTO_INIT_ALLOW_TMP = prevAllowTmp;
  });

  const livePluginDir = join(dir, 'live-plugin');
  await mkdir(livePluginDir, { recursive: true });
  await writeFile(join(livePluginDir, 'package.json'), renderOpenCodePluginPackageJson(), 'utf8');
  await writeFile(join(livePluginDir, 'index.mjs'), renderOpenCodePluginIndex({ bin: spyCliPath, user: true, env: process.env }), 'utf8');
  await writeFile(join(livePluginDir, 'rtk.json'), JSON.stringify({ enabled: true }) + '\n', 'utf8');

  const mod = await import(`${pathToFileURL(join(livePluginDir, 'index.mjs')).href}?t=${Date.now()}`);
  assert.equal(typeof mod.default?.id, 'string');
  const registered = { session: {}, tool: {}, shell: {} };
  const cleanup = await mod.default.setup({
    // Intentionally omit ctx.location so resolveCwd exercises ctx.session.get -> info.location.directory
    session: {
      hook(name, fn) { registered.session[name] = fn; },
      async get() { return { location: { directory: root } }; },
    },
    tool: { hook(name, fn) { registered.tool[name] = fn; } },
    shell: { hook(name, fn) { registered.shell[name] = fn; } },
  });

  // Turn 1: boots and injects boot card
  const turn1 = { sessionID: 'ses-cache-1', system: [], messages: [{ role: 'user', content: 'hello' }] };
  await registered.session.context(turn1);
  assert.ok(turn1.system.some((p) => p.text === 'CACHED_BOOT_CARD'));

  // Advisory pre-tool-use queues note, and shell.create.before with same post-rewrite command within 2000ms is deduplicated
  const expectedRtk = (cmd) => (process.platform === 'win32' ? cmd : `rtk ${cmd}`);
  const toolCtx = { sessionID: 'ses-cache-1', tool: 'bash', input: { command: 'git status' } };
  await registered.tool['execute.before'](toolCtx);
  assert.equal(toolCtx.input.command, expectedRtk('git status'));
  const dedupShellCtx = { command: expectedRtk('git status'), cwd: root };
  await registered.shell['create.before'](dedupShellCtx);
  assert.equal(dedupShellCtx.command, expectedRtk('git status'));

  // Direct shell.create.before without sessionID uses shellCtx.cwd and runs pre-tool-use + rtk rewrite
  const directShellCtx = { command: 'git diff', cwd: root };
  await registered.shell['create.before'](directShellCtx);
  assert.equal(directShellCtx.command, expectedRtk('git diff'));

  // Turn 2: fresh system array re-injects cached bootContext AND drains pendingNotes WITHOUT re-spawning session-start
  const turn2 = { sessionID: 'ses-cache-1', system: [], messages: [{ role: 'user', content: 'hello' }] };
  await registered.session.context(turn2);
  assert.ok(turn2.system.some((p) => p.text === 'CACHED_BOOT_CARD'));
  assert.ok(turn2.system.some((p) => p.text === 'ADVISORY_NOTE_1'));

  // Turn 3: pendingNotes already drained
  const turn3 = { sessionID: 'ses-cache-1', system: [], messages: [{ role: 'user', content: 'hello' }] };
  await registered.session.context(turn3);
  assert.ok(turn3.system.some((p) => p.text === 'CACHED_BOOT_CARD'));
  assert.ok(!turn3.system.some((p) => p.text === 'ADVISORY_NOTE_1'));

  // The same words in a new message are a new prompt; another step of that message is not.
  const promptCalls = async () => (await readFile(hookLogPath, 'utf8')).split('\n').filter((line) => line.includes('user-prompt-submit')).length;
  const before = await promptCalls();
  const again = (...ids) => ({ sessionID: 'ses-cache-1', system: [], messages: ids.map((id) => ({ id, role: 'user', content: 'continue' })) });
  for (const turn of [again('m1'), again('m1'), again('m1', 'm2'), again('m1', 'm2')]) await registered.session.context(turn);
  assert.equal(await promptCalls() - before, 2);

  // Compaction clears booted + bootContext so turn 4 re-runs session-start
  const compactPayload = { sessionID: 'ses-cache-1', system: [] };
  await registered.session.compaction(compactPayload);
  assert.ok(compactPayload.system.some((p) => p.text === 'KEEP_VERBATIM'));
  const turn4 = { sessionID: 'ses-cache-1', system: [], messages: [{ role: 'user', content: 'hello' }] };
  await registered.session.context(turn4);
  assert.ok(turn4.system.some((p) => p.text === 'CACHED_BOOT_CARD'));

  // The record reminder is for one model step after compaction, not for every one like the card.
  assert.ok(turn4.system.some((p) => p.text === 'RECORD_NOW'));
  const step = async (content) => {
    const payload = { sessionID: 'ses-cache-1', system: [], messages: [{ id: content, role: 'user', content }] };
    await registered.session.context(payload);
    return payload.system.map((p) => p.text);
  };
  // Prompt context and domain rules last until compaction, a guard note for one step.
  assert.deepEqual(await step('resume thr_1'), ['CACHED_BOOT_CARD', 'CATCH_UP']);
  await registered.tool['execute.before']({ sessionID: 'ses-cache-1', tool: 'edit', input: { filePath: 'a.tsx' } });
  assert.deepEqual(await step('resume thr_1'), ['CACHED_BOOT_CARD', 'DOMAIN_RULES', 'CATCH_UP', 'GUARD_NOTE']);
  assert.deepEqual(await step('resume thr_1'), ['CACHED_BOOT_CARD', 'DOMAIN_RULES', 'CATCH_UP']);
  assert.deepEqual(await step('other'), ['CACHED_BOOT_CARD', 'DOMAIN_RULES', 'CATCH_UP']);
  await registered.session.compaction({ sessionID: 'ses-cache-1', system: [] });
  assert.deepEqual(await step('other'), ['CACHED_BOOT_CARD', 'RECORD_NOW']);

  const calls = (await readFile(hookLogPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(calls.filter((c) => c.event === 'session-start').map((c) => c.source), ['startup', 'compact', 'compact']);
  assert.ok(calls.every((c) => c.cwd === root));
  // Only 2 pre-tool-use calls: tool.execute.before ('git status') + direct shell.create.before ('git diff'); dedupShellCtx was skipped
  assert.deepEqual(
    calls.filter((c) => c.event === 'pre-tool-use' && c.cmd).map((c) => c.cmd),
    ['git status', 'git diff'],
  );
  cleanup();

  // 4. opencode-db.mjs: object state.error, ShellTool state.content, and session_part without id column
  const dbPath = join(dir, 'v2-no-part-id.db');
  await createOpenCodeDb(dbPath, {
    omitPartId: true,
    sessions: [{ id: 'ses-v2-1', directory: root, time_created: 1000, time_updated: 3000 }],
    parts: [
      {
        session_id: 'ses-v2-1',
        message_id: 'msg-1',
        ordinal: 1,
        call_id: 'call-obj-err-1',
        type: 'tool',
        time_updated: 3001,
        data: {
          type: 'tool',
          id: 'call-obj-err-1',
          tool: 'bash',
          state: { status: 'error', input: { command: 'npm run lint' }, error: { message: 'Lint exited with 1' } },
        },
      },
      {
        session_id: 'ses-v2-1',
        message_id: 'msg-1',
        ordinal: 2,
        call_id: 'call-obj-err-2',
        type: 'tool',
        time_updated: 3002,
        data: {
          type: 'tool',
          id: 'call-obj-err-2',
          tool: 'bash',
          state: { status: 'error', input: { command: 'npm run lint' }, error: { message: 'Lint exited with 1' } },
        },
      },
      {
        session_id: 'ses-v2-1',
        message_id: 'msg-1',
        ordinal: 3,
        call_id: 'call-content-1',
        type: 'tool',
        time_updated: 3003,
        data: {
          type: 'tool',
          id: 'call-content-1',
          tool: 'Shell',
          state: {
            status: 'error',
            input: { command: 'npm test' },
            content: [{ type: 'text', text: 'FAIL test/a.test.mjs' }, { type: 'text', text: 'AssertionError: expected 1 to equal 2' }],
            metadata: { exitCode: 1 },
          },
        },
      },
      {
        session_id: 'ses-v2-1',
        message_id: 'msg-1',
        ordinal: 4,
        call_id: 'call-content-2',
        type: 'tool',
        time_updated: 3004,
        data: {
          type: 'tool',
          id: 'call-content-2',
          tool: 'Shell',
          state: {
            status: 'error',
            input: { command: 'npm test' },
            content: [{ type: 'text', text: 'FAIL test/a.test.mjs' }, { type: 'text', text: 'AssertionError: expected 1 to equal 2' }],
            metadata: { exitCode: 1 },
          },
        },
      },
    ],
  });
  const parsedDb = await readOpenCodeSessionTranscript(dbPath, 'ses-v2-1', { root });
  assert.equal(parsedDb.found, true);
  assert.deepEqual(parsedDb.commands, ['npm run lint', 'npm test']);
  assert.equal(parsedDb.failures.length, 2);
  assert.match(parsedDb.failures[0].error, /Lint exited with 1/);
  assert.match(parsedDb.failures[1].error, /FAIL test\/a\.test\.mjs|AssertionError/);

  // Signature changes when session_part.time_updated / call_id changes (without id column)
  const dbPathUpdated = join(dir, 'v2-no-part-id-updated.db');
  await createOpenCodeDb(dbPathUpdated, {
    omitPartId: true,
    sessions: [{ id: 'ses-v2-1', directory: root, time_created: 1000, time_updated: 3000 }],
    parts: [
      {
        session_id: 'ses-v2-1',
        message_id: 'msg-1',
        ordinal: 1,
        call_id: 'call-obj-err-1',
        type: 'tool',
        time_updated: 9999,
        data: {
          type: 'tool',
          id: 'call-obj-err-1',
          tool: 'bash',
          state: { status: 'error', input: { command: 'npm run lint' }, error: { message: 'Lint exited with 1' } },
        },
      },
    ],
  });
  const parsedDbUpdated = await readOpenCodeSessionTranscript(dbPathUpdated, 'ses-v2-1', { root });
  assert.notEqual(parsedDbUpdated.signature, parsedDb.signature);

  // 5. sessionCaptureHook honors env.HOME when home option is omitted
  const ocHome = join(dir, 'oc-home');
  const defaultDbForHome = join(ocHome, '.local', 'share', 'opencode', 'opencode.db');
  await createOpenCodeDb(defaultDbForHome, {
    omitPartId: true,
    sessions: [{ id: 'ses-env-home', directory: root, time_created: 1000, time_updated: 4000 }],
    parts: [
      {
        session_id: 'ses-env-home',
        message_id: 'msg-1',
        ordinal: 1,
        call_id: 'c-home',
        type: 'tool',
        data: { type: 'tool', id: 'c-home', tool: 'write', state: { status: 'completed', input: { filePath: join(root, 'scripts', 'env-home.sh') } } },
      },
    ],
  });
  const capRes = await sessionCaptureHook(root, { _opencode: true, session_id: 'ses-env-home' }, 'stop', {
    env: cleanEnv({ HOME: ocHome }),
    collectGitState: false,
    recover: false,
  });
  assert.match(capRes.log ?? '', /captured 1 candidate/);

  // 6. salvageHookInput preserves OpenCode sessionID, tool, filePath, patchText
  const salvaged = JSON.parse(salvageHookInput(JSON.stringify({
    sessionID: 'ses-big',
    cwd: root,
    tool: 'patch',
    input: { filePath: join(root, 'src', 'a.mjs'), patchText: '*** Begin Patch\n*** End Patch' },
  })));
  const normalizedSalvaged = parseHookInput(JSON.stringify(salvaged));
  assert.equal(normalizedSalvaged._opencode, true);
  assert.equal(normalizedSalvaged.session_id, 'ses-big');
  assert.equal(normalizedSalvaged.tool_name, 'apply_patch');
  assert.equal(normalizedSalvaged.tool_input.file_path, join(root, 'src', 'a.mjs'));
  assert.equal(normalizedSalvaged.tool_input.patch, '*** Begin Patch\n*** End Patch');
});

test('OpenCode CLI subcommands: hooks install --user --targets opencode and hook pre-tool-use --opencode', async (t) => {
  const dir = await fixture(t);
  const home = join(dir, 'home');
  const root = join(dir, 'repo');
  await mkdir(home, { recursive: true });
  await mkdir(root, { recursive: true });
  await execFile('git', ['init', '-q'], { cwd: root });
  await initMemoryProject(root);
  await writeFile(memoryPaths(root).policy, `${JSON.stringify(withAiOff({
    ...defaultPolicy(),
    mode: 'block-capable',
    blocked_commands: ['rm -rf *'],
  }), null, 2)}\n`, 'utf8');

  const cliEnv = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), MNEMA_DISCOVERY: 'off' };
  const installRes = await execFile(process.execPath, [cli, 'hooks', 'install', '--user', '--targets', 'opencode', '--json'], {
    cwd: root,
    env: cliEnv,
  });
  const installBody = JSON.parse(installRes.stdout);
  assert.equal(installBody.action, 'install');
  assert.equal(installBody.changes[0].target, 'opencode');
  assert.equal(installBody.changes[0].result, 'created');
  await stat(join(home, '.config', 'opencode', 'plugins', 'mnema', 'index.mjs'));

  const setupUserRes = await execFile(process.execPath, [cli, 'setup', 'opencode', '--user', '--json'], {
    cwd: root,
    env: cliEnv,
  });
  const setupUserBody = JSON.parse(setupUserRes.stdout);
  assert.equal(setupUserBody.changes[0].target, 'opencode');
  assert.equal(setupUserBody.changes[0].result, 'unchanged');

  const hookCliRes = await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [cli, 'hook', 'pre-tool-use', '--opencode'], {
      cwd: root,
      env: cliEnv,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', rejectPromise);
    child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify({ sessionID: 'ses-cli-1', cwd: root, tool: 'bash', input: { command: 'rm -rf build' } }));
  });
  assert.equal(hookCliRes.code, 0, hookCliRes.stderr);
  const hookCliBody = JSON.parse(hookCliRes.stdout);
  assert.equal(hookCliBody.decision, 'deny');

  const uninstallRes = await execFile(process.execPath, [cli, 'hooks', 'uninstall', '--user', '--targets', 'opencode', '--json'], {
    cwd: root,
    env: cliEnv,
  });
  assert.equal(JSON.parse(uninstallRes.stdout).changes[0].result, 'removed');
});

test('renderOpenCodePluginIndex checks .aw/memory before .mnema when MNEMA_CLI_NAME=aw-memory', () => {
  const awIdx = renderOpenCodePluginIndex({ bin: cli, user: true, env: cleanEnv({ MNEMA_CLI_NAME: 'aw-memory' }) });
  const awPos = awIdx.indexOf("'.aw', 'memory'");
  const mnemaPos = awIdx.indexOf("'.mnema'");
  assert.ok(awPos !== -1 && mnemaPos !== -1 && awPos < mnemaPos, 'AW index checks .aw/memory before .mnema');

  const mnemaIdx = renderOpenCodePluginIndex({ bin: cli, user: true, env: cleanEnv() });
  assert.ok(mnemaIdx.indexOf("'.mnema'") < mnemaIdx.indexOf("'.aw', 'memory'"), 'standalone index checks .mnema before .aw/memory');
});

test('OpenCode pre-tool-use enforces docs_access block across read/write/edit/multiedit/grep/glob/patch and exempts built product_docs', async (t) => {
  const dir = await fixture(t);
  const root = join(dir, 'repo');
  await mkdir(join(root, 'docs'), { recursive: true });
  await mkdir(join(root, 'website', 'docs'), { recursive: true });
  await execFile('git', ['init', '-q'], { cwd: root });
  await initMemoryProject(root);
  await writeFile(join(root, 'docs', 'internal.md'), '# Internal\n', 'utf8');
  await writeFile(join(root, 'website', 'docusaurus.config.js'), 'module.exports = {};\n', 'utf8');
  await writeFile(join(root, 'website', 'docs', 'intro.md'), '# Intro\n', 'utf8');

  for (const [tool, input] of [
    ['read', { filePath: join(root, 'docs', 'internal.md') }],
    ['write', { filePath: join(root, 'docs', 'internal.md'), content: 'x' }],
    ['edit', { filePath: join(root, 'docs', 'internal.md'), new_string: 'x' }],
    ['multiedit', { filePath: join(root, 'docs', 'internal.md'), edits: [] }],
    ['grep', { path: join(root, 'docs'), pattern: 'Internal' }],
    ['glob', { path: join(root, 'docs'), pattern: '*.md' }],
    ['patch', { patchText: '*** Begin Patch\n*** Update File: docs/internal.md\n@@\n-# Internal\n+# X\n*** End Patch' }],
  ]) {
    const res = await runHook('pre-tool-use', JSON.stringify({
      sessionID: 'ses-oc-p2',
      cwd: root,
      tool,
      input,
    }), { root, env: cleanEnv({ HOME: dir }), opencode: true, opencodeUser: false, spawnImpl: noopSpawn });
    assert.equal(res.exitCode, 0);
    assert.equal(JSON.parse(res.stdout).decision, 'deny', `expected deny for OpenCode ${tool}`);
  }

  // Built product_docs exempted
  const prodRes = await runHook('pre-tool-use', JSON.stringify({
    sessionID: 'ses-oc-p2',
    cwd: root,
    tool: 'edit',
    input: { filePath: join(root, 'website', 'docs', 'intro.md') },
  }), { root, env: cleanEnv({ HOME: dir }), opencode: true, opencodeUser: false, spawnImpl: noopSpawn });
  assert.equal(JSON.parse(prodRes.stdout).decision, 'allow');

  // Explicit user prompt unlocks OpenCode reads & edits
  await runHook('user-prompt-submit', JSON.stringify({
    sessionID: 'ses-oc-p2',
    cwd: root,
    prompt: 'Please update docs/internal.md',
  }), { root, env: cleanEnv({ HOME: dir }), opencode: true, opencodeUser: false, spawnImpl: noopSpawn });
  const unlocked = await runHook('pre-tool-use', JSON.stringify({
    sessionID: 'ses-oc-p2',
    cwd: root,
    tool: 'edit',
    input: { filePath: join(root, 'docs', 'internal.md') },
  }), { root, env: cleanEnv({ HOME: dir }), opencode: true, opencodeUser: false, spawnImpl: noopSpawn });
  assert.equal(JSON.parse(unlocked.stdout).decision, 'allow');

  const ocNormalized = normalizeOpenCodeInput({
    sessionID: 'ses-oc-tilde',
    tool: 'grep',
    input: { path: '~/docs', pattern: 'x' },
  });
  assert.ok(!ocNormalized.tool_input.path.startsWith('~'), 'OpenCode tool_input.path expands ~');
});

// OpenCode 2.5 ends a turn with session.execution.succeeded (no session.idle),
// and a headless `opencode run` kills the plugin's children right after it, so
// the plugin starts stop detached and the hook ends itself (MNEMA_HOOK_MAX_MS).
test('OpenCode plugin: session.execution.succeeded starts a detached stop that captures', async (t) => {
  const dir = await fixture(t);
  const root = join(dir, 'repo');
  await mkdir(root, { recursive: true });
  await execFile('git', ['init', '-q'], { cwd: root });
  await initMemoryProject(root);
  const pluginDir = join(dir, 'plugin');
  await mkdir(pluginDir, { recursive: true });
  await writeFile(join(pluginDir, 'package.json'), renderOpenCodePluginPackageJson(), 'utf8');
  await writeFile(join(pluginDir, 'index.mjs'), renderOpenCodePluginIndex({ bin: cli, user: false, env: process.env }), 'utf8');
  const prevAllowTmp = process.env.AW_MEMORY_AUTO_INIT_ALLOW_TMP;
  process.env.AW_MEMORY_AUTO_INIT_ALLOW_TMP = '1';
  t.after(() => {
    if (prevAllowTmp === undefined) delete process.env.AW_MEMORY_AUTO_INIT_ALLOW_TMP;
    else process.env.AW_MEMORY_AUTO_INIT_ALLOW_TMP = prevAllowTmp;
  });
  const mod = await import(`${pathToFileURL(join(pluginDir, 'index.mjs')).href}?t=${Date.now()}`);
  let subscribedTypes = null;
  const ctx = {
    location: { directory: root },
    session: { hook() {}, async get() { return { directory: root }; } },
    tool: { hook() {} },
    shell: { hook() {} },
    event: {
      async subscribe({ types, signal }) {
        subscribedTypes = types;
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'session.execution.succeeded', data: { sessionID: 'ses-exec-1' } };
            await new Promise((resolve) => {
              if (signal.aborted) resolve();
              else signal.addEventListener('abort', resolve, { once: true });
            });
          },
        };
      },
    },
  };
  const cleanup = await mod.default.setup(ctx);
  t.after(() => cleanup());
  const logPath = join(memoryPaths(root).cache, 'hook.log');
  let logText = '';
  for (let i = 0; i < 100 && !/ stop /.test(logText); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    logText = await readFile(logPath, 'utf8').catch(() => '');
  }
  assert.ok(subscribedTypes.includes('session.execution.succeeded'));
  assert.ok(subscribedTypes.includes('session.idle'), 'older OpenCode still works');
  assert.match(logText, / stop /, 'the detached stop hook ran');
});

test('mnema hook ends itself after MNEMA_HOOK_MAX_MS when its input never closes', async () => {
  const started = Date.now();
  const child = spawn(process.execPath, [cli, 'hook', 'stop', '--opencode-user'], {
    env: { ...process.env, MNEMA_HOOK_MAX_MS: '300', MNEMA_DISCOVERY: 'off' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const killer = setTimeout(() => child.kill('SIGKILL'), 10000);
  const code = await new Promise((resolve) => child.on('close', (exitCode) => resolve(exitCode)));
  clearTimeout(killer);
  assert.equal(code, 0);
  assert.ok(Date.now() - started < 9000, 'exited on its own, not by the test');
  assert.match(stderr, /MNEMA_HOOK_MAX_MS=300/);
});

test('opencode responses carry domain rules and the after-compaction reminder apart from the rest', () => {
  const hook = (additionalContext, extra = {}) => ({ exitCode: 0, stderr: '', stdout: JSON.stringify({ hookSpecificOutput: { additionalContext } }), ...extra });
  assert.deepEqual(JSON.parse(formatOpenCodeResponse('pre-tool-use', hook('RULES\n\nnote', { rules: 'RULES' })).stdout), { decision: 'allow', additionalContext: 'RULES\n\nnote', rules: 'RULES' });
  const reminder = 'If the summary above has a "Not yet in memory" section, record those items now.';
  assert.deepEqual(JSON.parse(formatOpenCodeResponse('session-start', hook(`card\n\n${reminder}\n`)).stdout), { additionalContext: 'card\n\n', afterCompact: reminder });
});
