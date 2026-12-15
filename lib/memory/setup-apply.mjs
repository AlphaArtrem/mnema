// The I/O half of `mnema setup`: reads what is configured on disk right now
// and applies a list of planned actions (see setup-wizard.mjs for the
// planner). Every action goes through the existing installers, so each keeps
// its own rules: sibling settings survive, invalid files are reported and left
// alone, a second run reports "unchanged".
import { join } from 'node:path';
import { loadUserConfig, machineContext, updateUserConfig } from './ai-config.mjs';
import {
  antigravityUserSettingsPath, applyCursorExtras, applyHooks, applyUserHooks, codexUserSettingsPath, copilotUserSettingsPath, cursorUserSettingsPath, opencodeUserPluginDir, userSettingsPath,
} from './hook-install.mjs';
import { applyCopilotInstructions, applyMcp, genericMcpSnippet, mcpConfigPath, recordMcpClientChange } from './mcp-install.mjs';
import { initMemoryProject } from './store.mjs';
import { installSchedule, scheduleStatus, uninstallSchedule } from './schedule.mjs';

// Harness hook targets that also have a user-level settings file.
const USER_HOOK_TARGETS = new Set(['claude', 'codex', 'cursor', 'copilot', 'antigravity', 'opencode']);

// What is configured on disk right now, in the shape the planner expects.
// `detected` is a detectEnvironment result.
export async function readCurrentState(root, detected, { env, home, platform, scheduleContext } = {}) {
  const hooks = {};
  const userHooks = {};
  for (const entry of detected.existing.hooks?.targets ?? []) {
    hooks[entry.target] = Boolean(entry.installed);
    if (entry.user_installed !== undefined) userHooks[entry.target] = Boolean(entry.user_installed);
  }
  let schedule = false;
  try {
    schedule = Boolean((await scheduleStatus(root, { context: { env, home, platform, ...scheduleContext } })).installed);
  } catch {
    schedule = false; // an unreadable policy or scheduler: show "off", never fail a status report
  }
  // MNEMA_DISCOVERY=off disables the user config for the AI features, but a
  // status report still shows what the file says.
  const readEnv = { ...env };
  delete readEnv.MNEMA_DISCOVERY;
  const loaded = await loadUserConfig(machineContext({ env: readEnv, home, platform }));
  return {
    store: detected.existing.store,
    hooks,
    userHooks,
    mcp: detected.existing.mcp ?? {},
    schedule,
    ai: loaded.config.ai.provider,
    embeddings: loaded.config.embeddings.provider,
    configProblem: loaded.status === 'invalid' ? loaded.diagnostics.map((item) => item.message).join('; ') : null,
  };
}

function userHookPath(target, { env, home }) {
  if (target === 'claude') return userSettingsPath(env, home);
  if (target === 'cursor') return cursorUserSettingsPath(env, home);
  if (target === 'copilot') return copilotUserSettingsPath(env, home);
  if (target === 'antigravity') return antigravityUserSettingsPath(env, home);
  if (target === 'opencode') return opencodeUserPluginDir(env, home);
  return codexUserSettingsPath(env, home);
}

// Flattens one installer result into report rows.
function rows(label, changes) {
  return changes.map((change) => ({ component: label, path: change.path ?? null, result: change.result, reason: change.reason ?? '' }));
}

// Shim, pin and team files are shared by every hook target, so their rows are
// marked and the text report shows them once.
function hookRows(label, result) {
  const extra = [result.shim, result.pin, ...(result.team ?? [])].filter(Boolean);
  return [...rows(label, result.changes), ...rows(label, extra).map((row) => ({ ...row, shared: true }))];
}

export const CODEX_APPROVAL = 'Codex ignores new or changed hooks until you approve them once: run /hooks in the Codex CLI or IDE extension and approve.';

async function applyHooksAction(root, action, ctx) {
  const mode = action.op === 'remove' ? 'uninstall' : 'install';
  if (action.scope === 'user' && USER_HOOK_TARGETS.has(action.target)) {
    const result = await applyUserHooks({
      action: mode,
      target: action.target,
      dryRun: ctx.dryRun,
      settingsPath: userHookPath(action.target, ctx),
      env: ctx.env,
      home: ctx.home,
      platform: ctx.platform,
    });
    return rows(action.label, result.changes);
  }
  const result = await applyHooks(root, { action: mode, targets: [action.target], dryRun: ctx.dryRun, userSettings: userSettingsPath(ctx.env, ctx.home) });
  const out = hookRows(action.label, result);
  // Codex runs new or changed hooks only after a one-time approval.
  if (action.target === 'codex' && mode === 'install') {
    for (const row of out) if (!row.shared && ['created', 'updated'].includes(row.result)) row.reason = `${row.reason ? `${row.reason}. ` : ''}${CODEX_APPROVAL}`;
  }
  // Cursor's rule file goes with its hooks; its MCP entry is a separate, optional step.
  if (action.target === 'cursor') {
    const extras = await applyCursorExtras(root, { action: mode, mcp: false, dryRun: ctx.dryRun, env: ctx.env });
    out.push(...rows(action.label, extras));
  }
  return out;
}

async function applyMcpAction(root, action, ctx) {
  if (action.op === 'keep') return [{ component: action.label, path: null, result: 'unchanged', reason: action.reason }];
  const mode = action.op === 'remove' ? 'uninstall' : 'install';
  if (action.client === 'cursor') {
    const env = { ...ctx.env, HOME: ctx.env.HOME ?? ctx.home };
    const changes = await applyCursorExtras(root, { action: mode, user: action.scope === 'user', dryRun: ctx.dryRun, env, rules: false });
    // Record the entry like applyMcp does, so doctor does not call mnema's own entry unmanaged.
    const { path } = mcpConfigPath('cursor', { root, scope: action.scope, env, platform: ctx.platform, home: ctx.home });
    const warning = await recordMcpClientChange({ client: 'cursor', scope: action.scope, path, action: mode, dryRun: ctx.dryRun, env, home: ctx.home });
    const out = rows(action.label, changes);
    if (warning) out.push({ component: action.label, path: null, result: 'warning', reason: warning });
    return out;
  }
  const { changes } = await applyMcp(root, {
    action: mode, clients: [action.client], scope: action.scope, dryRun: ctx.dryRun, repoint: Boolean(action.repoint), env: ctx.env, platform: ctx.platform, home: ctx.home,
  });
  return rows(action.label, changes);
}

async function applySchedule(root, action, ctx) {
  const overrides = { env: ctx.env, home: ctx.home, platform: ctx.platform, ...ctx.scheduleContext };
  const result = action.op === 'remove'
    ? await uninstallSchedule(root, { dryRun: ctx.dryRun, context: overrides })
    : await installSchedule(root, { dryRun: ctx.dryRun, context: overrides });
  if (!result.ok) return [{ component: action.label, path: null, result: 'skipped', reason: result.diagnostics.map((item) => item.message).join('; ') }];
  if (result.skipped) return [{ component: action.label, path: null, result: 'skipped', reason: result.skipped }];
  const out = rows(action.label, result.changes);
  if (result.error) out.push({ component: action.label, path: null, result: 'skipped', reason: result.error });
  return out;
}

async function applyUserConfigAction(action, ctx) {
  const patch = action.kind === 'ai' ? { ai: { provider: action.provider } } : { embeddings: { provider: action.provider } };
  const context = machineContext({ env: ctx.env, home: ctx.home, platform: ctx.platform });
  if (ctx.dryRun) return [{ component: action.label, path: null, result: 'updated', reason: `would set the provider to ${action.provider}` }];
  const result = await updateUserConfig(patch, context);
  return [{ component: action.label, path: result.path, result: result.changed ? 'updated' : 'unchanged', reason: `provider is ${action.provider}` }];
}

// Runs one action; a failure becomes a "skipped" row naming the cause so one
// broken file never stops the rest of the setup.
async function applyOne(root, action, ctx) {
  switch (action.kind) {
    case 'store': {
      if (ctx.dryRun) return [{ component: action.label, path: null, result: 'created', reason: 'would create project memory' }];
      const paths = await initMemoryProject(root);
      return [{ component: action.label, path: paths.dir, result: 'created', reason: 'project memory is ready' }];
    }
    case 'hooks':
    case 'git':
      return applyHooksAction(root, action.kind === 'git' ? { ...action, target: 'git', scope: 'project' } : action, ctx);
    case 'mcp':
      return applyMcpAction(root, action, ctx);
    case 'copilot': {
      const { changes } = await applyCopilotInstructions(root, { action: action.op === 'remove' ? 'uninstall' : 'install', dryRun: ctx.dryRun });
      return rows(action.label, changes);
    }
    case 'schedule':
      return applySchedule(root, action, ctx);
    case 'ai':
    case 'embeddings':
      return applyUserConfigAction(action, ctx);
    case 'snippet':
      return [{ component: action.label, path: null, result: 'info', reason: genericMcpSnippet({ root }).trimEnd() }];
    default:
      return [{ component: action.label, path: null, result: 'skipped', reason: `unknown step ${action.kind}` }];
  }
}

// Skips that only explain something (no editable file for this client, no git
// repository, upkeep turned off in the policy) are not failures.
const BENIGN_SKIP = /cover this project|not a git work tree|is false in the policy|keeps user-level servers|which mnema does not edit/;

function flagProblems(rows) {
  return rows.map((row) => (row.result === 'skipped' && !BENIGN_SKIP.test(row.reason) ? { ...row, problem: true } : row));
}

export async function applyActions(root, actions, ctx) {
  const results = [];
  for (let index = 0; index < actions.length; index += 1) {
    const action = actions[index];
    let rows;
    try {
      rows = flagProblems(await applyOne(root, action, ctx));
    } catch (error) {
      rows = [{ component: action.label, path: null, result: 'skipped', problem: true, reason: `could not finish (${error.message})` }];
    }
    results.push(...rows);
    // Hooks and MCP entries need the project memory folder; stop if it failed.
    if (action.kind === 'store' && rows.some((row) => row.problem)) {
      for (const rest of actions.slice(index + 1)) {
        results.push({ component: rest.label, path: null, result: 'skipped', problem: true, reason: 'not run because project memory could not be created' });
      }
      break;
    }
  }
  return results;
}
