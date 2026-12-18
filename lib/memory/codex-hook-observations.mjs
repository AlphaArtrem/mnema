import { spawn } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const EVENT_NAMES = new Map([
  ['session-start', 'SessionStart'],
  ['user-prompt-submit', 'UserPromptSubmit'],
  ['pre-tool-use', 'PreToolUse'],
  ['post-tool-use', 'PostToolUse'],
  ['pre-compact', 'PreCompact'],
  ['post-compact', 'PostCompact'],
  ['subagent-start', 'SubagentStart'],
  ['subagent-stop', 'SubagentStop'],
  ['stop', 'Stop'],
  ['session-end', 'SessionEnd'],
]);
const PREFIX = 'codex-invocation/v1';

export function codexHookObservation(event, response, input) {
  const name = EVENT_NAMES.get(event);
  if (!name) return null;
  const tool = ['Bash', 'apply_patch'].includes(input?.tool_name) ? input.tool_name : 'none-or-other';
  try {
    const stdout = response.stdout.trim();
    const payload = stdout ? JSON.parse(stdout) : {};
    const specific = payload?.hookSpecificOutput;
    const decision = specific?.permissionDecision;
    if (response.exitCode === 2) return `${PREFIX} valid decision ${tool}`;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || (specific && (specific.hookEventName !== name
        || (specific.additionalContext !== undefined && typeof specific.additionalContext !== 'string')))) {
      return `${PREFIX} invalid unknown ${tool}`;
    }
    const output = decision || payload.decision || payload.continue === false
      ? 'decision' : specific?.additionalContext ? 'context' : stdout ? 'json' : 'empty';
    return `${PREFIX} valid ${output} ${tool}`;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return `${PREFIX} invalid unknown ${tool}`;
  }
}

export function codexHookFailure(reason) {
  return `${PREFIX} failed ${reason} none-or-other`;
}

async function boundedLog(path) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > 4 * 1024 * 1024) return '';
    return await readFile(path, 'utf8');
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return '';
    throw error;
  }
}

export async function readCodexHookObservations(cache, cutoffMs) {
  const results = {};
  const logs = await Promise.all(['hook.log.1', 'hook.log'].map(file => boundedLog(join(cache, file))));
  for (const line of logs.join('\n').split('\n')) {
    const [time, event, , prefix, result, output, tool] = line.split(' ');
    const timestamp = Date.parse(time);
    const name = EVENT_NAMES.get(event);
    if (prefix !== PREFIX || !name || !Number.isFinite(timestamp) || timestamp < cutoffMs) continue;
    if (!['valid', 'invalid', 'failed'].includes(result)
      || !['decision', 'context', 'json', 'empty', 'unknown', 'invalid-input', 'runtime-error', 'unsupported-event'].includes(output)
      || !['Bash', 'apply_patch', 'none-or-other'].includes(tool)) continue;
    const existing = results[name] ?? {};
    const key = result === 'valid' ? 'last_success' : 'last_failure';
    if (!existing[key] || Date.parse(existing[key].time) <= timestamp) {
      existing[key] = { time, result, output, tool, delivery: 'unverified' };
    }
    results[name] = existing;
  }
  return results;
}

// The app-server computes the current trust hash. Reading the stored hash
// alone cannot establish that the active hook definition still matches it.
export function listNativeCodexHooks({ root, env, timeout = 4000 }) {
  return new Promise(resolve => {
    const child = spawn('codex', ['app-server', '--listen', 'stdio://'], {
      cwd: root,
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
      detached: process.platform !== 'win32',
    });
    const lines = createInterface({ input: child.stdout });
    let result = null;
    const write = message => child.stdin.write(JSON.stringify(message) + '\n');
    const stop = () => {
      lines.close();
      child.stdin.destroy();
      try {
        if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
        else child.kill();
      } catch (error) {
        if (error.code !== 'ESRCH') result = null;
      }
    };
    const timer = setTimeout(stop, timeout);
    child.stdin.on('error', stop);
    child.on('error', stop);
    child.on('close', () => {
      clearTimeout(timer);
      resolve(result);
    });
    lines.on('line', line => {
      try {
        const message = JSON.parse(line);
        if (message.id === 1 && message.result) {
          write({ method: 'initialized' });
          write({ id: 2, method: 'hooks/list', params: { cwds: [root] } });
        } else if (message.id === 2) {
          result = message.result?.data?.[0]?.hooks ?? null;
          stop();
        } else if (message.id === 1 && message.error) stop();
      } catch (error) {
        if (!(error instanceof SyntaxError)) result = null;
        stop();
      }
    });
    write({ id: 1, method: 'initialize', params: {
      clientInfo: { name: 'aw-memory-doctor', version: '1' },
      capabilities: { experimentalApi: true },
    } });
  });
}

export function describeCodexHookObservations(configured, entries, observations) {
  return Object.fromEntries(configured.map(([event, commands]) => {
    const native = entries?.find(entry => commands.includes(entry.command));
    const history = observations[event] ?? {};
    const failed = history.last_failure
      && (!history.last_success || history.last_success.time <= history.last_failure.time);
    let state = native ? 'configured_never_observed' : 'not_testable';
    if (native?.enabled === false) state = 'disabled';
    else if (native?.trustStatus === 'modified' || native?.trustStatus === 'untrusted') state = 'untrusted';
    else if (failed) state = history.last_failure.result === 'invalid' ? 'invalid_output' : 'failing';
    else if (history.last_success) state = 'invoked_delivery_unverified';
    return [event, { state, trust: native?.trustStatus ?? 'unknown', ...history }];
  }));
}
