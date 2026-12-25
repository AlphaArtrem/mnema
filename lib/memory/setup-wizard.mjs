// `mnema setup` without targets: finds what is installed, shows what is
// connected now, asks what to change, and applies it.
//
// Three layers, kept apart so each is easy to test:
//   1. Pure planning: detected state + current state + choices -> actions.
//   2. Prompting: a line-by-line question flow over injectable streams.
//   3. Applying: setup-apply.mjs runs the actions through the real installers.
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { USER_AI_PROVIDERS, USER_EMBEDDING_PROVIDERS, discoveryEnabled } from './ai-config.mjs';
import { samePath } from './platform-path.mjs';
import { APP_IDS, detectEnvironment } from './setup-detect.mjs';
import { applyActions, readCurrentState } from './setup-apply.mjs';
import { cliName } from './layout.mjs';

export const GENERIC_APP = 'generic';
export const SETUP_APP_CHOICES = Object.freeze([...APP_IDS, GENERIC_APP]);
const SCOPES = Object.freeze(['project', 'user']);
// These apps have one config file for the whole app, so "project" and "user"
// are the same file; plans treat them as user level.
const USER_FILE_CLIENTS = new Set(['claude-desktop', 'antigravity']);
const effectiveScope = (client, scope) => (USER_FILE_CLIENTS.has(client) ? 'user' : scope);

// Per app: the hook target it uses, the MCP client it reads, and any fixed
// scope or extra. `note` is shown next to the app in the list.
const APP_MAP = Object.freeze({
  'claude-code': { hook: 'claude', mcp: 'claude-code' },
  'claude-desktop': { mcp: 'claude-desktop', note: 'one config for the whole app; it points at this project' },
  codex: { hook: 'codex', mcp: 'codex' },
  'chatgpt-desktop': { mcp: 'codex', mcpScope: 'user', note: 'its chats do not run Codex hooks, so it uses MCP (account-wide, ~/.codex/config.toml); for hooks use the Codex CLI or IDE extension (--apps codex)' },
  antigravity: { hook: 'antigravity', mcp: 'antigravity', note: 'one MCP config for the whole app; it points at this project' },
  cursor: { hook: 'cursor', mcp: 'cursor' },
  copilot: { hook: 'copilot' },
  vscode: { mcp: 'vscode', copilot: true },
  opencode: { hook: 'opencode' },
});

// ---------------------------------------------------------------------------
// Flags

function splitList(value) {
  return String(value).split(',').map((item) => item.trim()).filter(Boolean);
}

// Handles the setup-only flags. Returns how many extra arguments it used (0 or
// 1), or null when `arg` is not a setup flag. `flags` is filled in place.
export function parseSetupFlag(flags, arg, next) {
  const need = (what) => {
    if (next === undefined) throw new Error(`${arg} requires ${what}`);
    return next;
  };
  switch (arg) {
    case '--apps': flags.apps = splitList(need('a list, like claude-code,cursor')); return 1;
    case '--no-hooks': flags.noHooks = true; return 0;
    case '--no-mcp': flags.noMcp = true; return 0;
    case '--mcp': flags.mcp = true; return 0;
    case '--mcp-scope': flags.mcpScope = need('user or project'); return 1;
    case '--no-git': flags.noGit = true; return 0;
    case '--ai': flags.ai = need(`one of: ${USER_AI_PROVIDERS.join(', ')}`); return 1;
    case '--embeddings': flags.embeddings = need(`one of: ${USER_EMBEDDING_PROVIDERS.join(', ')}`); return 1;
    case '--scope': flags.scope = need('project or user'); return 1;
    case '--status': flags.status = true; return 0;
    case '--verbose': flags.verbose = true; return 0;
    case '--interactive': flags.interactive = true; return 0;
    case '--schedule':
      // Older scripts may still pass `--schedule local|none`.
      flags.schedule = next !== 'none';
      return ['local', 'none'].includes(next) ? 1 : 0;
    default: return null;
  }
}

// Checks the raw flags and folds in the shared ones (--user, --yes, ...).
export function normalizeSetupFlags(raw = {}, shared = {}) {
  const flags = { ...raw, yes: Boolean(shared.yes), dryRun: Boolean(shared.dryRun), json: Boolean(shared.json) };
  flags.scope = raw.scope ?? (shared.user ? 'user' : 'project');
  if (!SCOPES.includes(flags.scope)) throw new Error('--scope must be project or user');
  if (flags.ai !== undefined && !USER_AI_PROVIDERS.includes(flags.ai)) throw new Error(`--ai must be one of: ${USER_AI_PROVIDERS.join(', ')}`);
  if (flags.embeddings !== undefined && !USER_EMBEDDING_PROVIDERS.includes(flags.embeddings)) {
    throw new Error(`--embeddings must be one of: ${USER_EMBEDDING_PROVIDERS.join(', ')}`);
  }
  if (flags.mcpScope !== undefined && !SCOPES.includes(flags.mcpScope)) throw new Error('--mcp-scope must be user or project');
  if (flags.mcp && flags.noMcp) throw new Error('--mcp and --no-mcp cannot be used together');
  for (const app of flags.apps ?? []) {
    if (app === 'gemini-cli') {
      throw new Error('App "gemini-cli" has been retired and is no longer supported; use "antigravity" for Antigravity');
    }
    if (!SETUP_APP_CHOICES.includes(app)) throw new Error(`Unknown app "${app}". Choose from: ${SETUP_APP_CHOICES.join(', ')}`);
  }
  return flags;
}

// True when `mnema setup` with no targets should run the wizard path.
export function wantsWizard(raw, shared, { tty }) {
  const keys = ['apps', 'noHooks', 'mcp', 'mcpScope', 'noMcp', 'noGit', 'ai', 'embeddings', 'scope', 'status', 'interactive', 'schedule'];
  return tty || Boolean(shared.yes) || keys.some((key) => raw?.[key] !== undefined);
}

// The wizard asks questions only when someone can answer them.
export function wantsPrompts(raw, shared, { tty }) {
  if (raw?.interactive) return true;
  return tty && !shared.yes && !shared.json && !raw?.status && raw?.apps === undefined;
}

// ---------------------------------------------------------------------------
// Planning (pure)

export function appConnected(appId, current) {
  const info = APP_MAP[appId];
  if (!info) return false;
  if (info.hook && (current.hooks[info.hook] || current.userHooks?.[info.hook])) return true;
  const present = current.mcp[info.mcp];
  if (!present) return false;
  return info.mcpScope ? Boolean(present[info.mcpScope]) : Boolean(present.project || present.user);
}

function appUserLevelOnly(appId, current) {
  const info = APP_MAP[appId];
  if (!info?.hook) return false;
  if (current.hooks[info.hook]) return false;
  if (!current.userHooks?.[info.hook]) return false;
  if (info.mcp && !USER_FILE_CLIENTS.has(info.mcp) && current.mcp[info.mcp]?.project) return false;
  return true;
}

// The project a desktop app's single entry points at when that is not `root`.
export function foreignRoot(appId, current, root, platform = process.platform) {
  const client = APP_MAP[appId]?.mcp;
  if (!root || !USER_FILE_CLIENTS.has(client)) return null;
  const pointsAt = current.mcp[client]?.points_at;
  return pointsAt && !samePath(pointsAt, root, platform) ? pointsAt : null;
}

// True when the app has its MCP entry somewhere this setup would use.
function mcpInstalled(appId, current) {
  const info = APP_MAP[appId];
  const present = info.mcp ? current.mcp[info.mcp] : null;
  if (!present) return false;
  return info.mcpScope ? Boolean(present[info.mcpScope]) : Boolean(present.project || present.user);
}

function connectedApps(current) {
  return APP_IDS.filter((id) => appConnected(id, current));
}

function detectedApps(detected) {
  return APP_IDS.filter((id) => detected.apps[id]?.detected);
}

function isFirstRun(current) {
  return connectedApps(current).length === 0 && !current.hooks.git;
}

// What the questions start with (and what --yes accepts).
export function defaultChoices({ detected, current, flags = {}, root }) {
  const platform = detected.platform ?? process.platform;
  const first = isFirstRun(current);
  // Apps already pointing at another project are left alone unless asked for.
  const suggested = (connectedApps(current).length > 0 ? connectedApps(current) : detectedApps(detected)).filter((id) => !foreignRoot(id, current, root, platform));
  const apps = flags.apps ?? suggested;
  const selected = apps.filter((id) => APP_MAP[id]);
  const anyHookInstalled = selected.some((id) => APP_MAP[id].hook && current.hooks[APP_MAP[id].hook]);
  const named = flags.apps !== undefined;
  // MCP is opt-in for apps with native hooks (they get memory through hooks and
  // the CLI) but an existing entry is always kept. MCP-only apps default on.
  const mcpDefault = (id) => {
    if (flags.noMcp) return false;
    const info = APP_MAP[id];
    if (mcpInstalled(id, current)) return true;
    if (info.hook) return Boolean(flags.mcp);
    return named || !appConnected(id, current);
  };
  // Without --apps, a re-run keeps each app as it is on disk: only an app with
  // nothing installed gets the full default set.
  const appComponents = {};
  for (const id of selected) {
    const info = APP_MAP[id];
    appComponents[id] = { mcp: mcpDefault(id) };
    // A re-run keeps an existing entry where it is, unless --mcp-scope says otherwise.
    const present = info.mcp ? current.mcp[info.mcp] : null;
    if (flags.mcpScope === undefined && present && mcpInstalled(id, current)) appComponents[id].mcpScope = present.user ? 'user' : 'project';
    if (!named) appComponents[id].hooks = flags.noHooks ? false : (appConnected(id, current) ? Boolean(info.hook && current.hooks[info.hook]) : true);
  }
  return {
    createStore: !current.store,
    apps,
    appComponents,
    hooks: flags.noHooks ? false : (named || first || anyHookInstalled),
    mcp: selected.some((id) => appComponents[id].mcp),
    // On unless declined: a re-run in a project that never had git hooks installs them.
    git: !flags.noGit,
    schedule: flags.schedule ?? current.schedule,
    ai: flags.ai ?? current.ai ?? 'auto',
    embeddings: flags.embeddings ?? current.embeddings ?? 'auto',
    scope: flags.scope ?? 'project',
    // Hooks follow --scope (default project); MCP follows --mcp-scope (default: all projects).
    mcpScope: flags.mcpScope ?? 'user',
  };
}

function appLabel(detected, id) {
  return id === GENERIC_APP ? 'Any other MCP app' : (detected.apps[id]?.label ?? id);
}

// Turns choices into the list of steps. With allowRemove (only after the
// person confirms), unchecked things that are connected now are removed;
// otherwise setup only adds.
export function planSetup({ detected, current, choices, allowRemove = false, root }) {
  const scope = choices.scope ?? 'project';
  const mcpScopeFor = (id, info) => info.mcpScope ?? choices.appComponents?.[id]?.mcpScope ?? choices.mcpScope ?? 'user';
  const platform = detected.platform ?? process.platform;
  const foreign = (id) => foreignRoot(id, current, root, platform);
  // Per-app answers (kept from disk on a re-run) win over the shared ones.
  const want = (id, kind) => choices.appComponents?.[id]?.[kind] ?? choices[kind];
  // User-level command-line files (~/.codex) go only with --scope user;
  // a desktop app's own file is removed when it points here.
  const canRemove = (client, at) => at === 'project' || USER_FILE_CLIENTS.has(client) || scope === 'user';
  const selected = choices.apps.filter((id) => APP_MAP[id]);
  const actions = [];
  const seen = new Set();
  const add = (action) => {
    const key = [action.kind, action.target ?? action.client ?? '', action.scope ?? '', action.op].join(':');
    if (seen.has(key)) return;
    seen.add(key);
    actions.push({ ...action, destructive: action.op === 'remove' });
  };
  const wantsMcpKeys = new Set();
  // Several apps may map to one hook target; keep it while any still wants it.
  const wantsHookTargets = new Set(selected.filter((id) => APP_MAP[id].hook && want(id, 'hooks')).map((id) => APP_MAP[id].hook));
  for (const id of selected) {
    if (want(id, 'mcp') && APP_MAP[id].mcp) wantsMcpKeys.add(`${APP_MAP[id].mcp}:${effectiveScope(APP_MAP[id].mcp, mcpScopeFor(id, APP_MAP[id]))}`);
  }

  if (choices.createStore && !current.store) add({ kind: 'store', op: 'install', label: 'Project memory', already: false });

  const hookAction = (id, info, op) => ({
    kind: 'hooks', op, target: info.hook, scope: op === 'remove' ? 'project' : scope, app: id,
    label: `${appLabel(detected, id)}: lifecycle hooks`, already: op === 'install' && scope === 'project' && Boolean(current.hooks[info.hook]),
  });
  const mcpAction = (id, info, op, requestedScope) => {
    const mcpScope = effectiveScope(info.mcp, requestedScope);
    // The user-level Codex file is shared by Codex and the ChatGPT desktop app.
    const name = info.mcp === 'codex' && mcpScope === 'user' ? 'Codex / ChatGPT desktop (your account)' : appLabel(detected, id);
    const old = op === 'install' ? foreign(id) : null;
    // A project choice for an app with only a user-level file falls back to it, said plainly.
    const fellBack = op === 'install' && requestedScope === 'project' && mcpScope === 'user' && USER_FILE_CLIENTS.has(info.mcp);
    return {
      kind: 'mcp', op, client: info.mcp, scope: mcpScope, app: id,
      label: `${name}: MCP server${old ? ` (repoint from ${old})` : ''}`,
      already: op === 'install' && !old && Boolean(current.mcp[info.mcp]?.[mcpScope]),
      ...(old ? { repoint: true } : {}),
      ...(info.note ? { note: info.note } : {}),
      ...(fellBack ? { reason: 'this app has only a user-level config, so it is set up for all projects' } : {}),
    };
  };

  for (const id of selected) {
    const info = APP_MAP[id];
    if (info.hook) {
      if (want(id, 'hooks')) add(hookAction(id, info, 'install'));
      else if (allowRemove && current.hooks[info.hook] && !wantsHookTargets.has(info.hook)) add(hookAction(id, info, 'remove'));
    }
    if (info.mcp) {
      const mcpScope = mcpScopeFor(id, info);
      if (want(id, 'mcp')) add(mcpAction(id, info, 'install', mcpScope));
      else if (allowRemove) {
        for (const present of SCOPES.filter((s) => current.mcp[info.mcp]?.[s] && canRemove(info.mcp, s))) add(mcpAction(id, info, 'remove', present));
      }
    }
    if (info.copilot) add({ kind: 'copilot', op: want(id, 'mcp') ? 'install' : 'remove', label: 'VS Code: Copilot instructions', already: false });
  }
  // A copilot removal is only useful when the person turned MCP off.
  if (!allowRemove) {
    for (let i = actions.length - 1; i >= 0; i -= 1) if (actions[i].kind === 'copilot' && actions[i].op === 'remove') actions.splice(i, 1);
  }

  if (allowRemove) {
    // Apps that are connected now but no longer chosen.
    for (const id of connectedApps(current).filter((app) => !choices.apps.includes(app) && !foreign(app))) {
      const info = APP_MAP[id];
      // ChatGPT desktop shares Codex's config but has no hooks of its own: choosing it alone must not strip hooks installed for the Codex CLI.
      const sharedWithSelected = selected.some((other) => APP_MAP[other].mcp === info.mcp);
      if (info.hook && current.hooks[info.hook] && !wantsHookTargets.has(info.hook) && !sharedWithSelected) add(hookAction(id, info, 'remove'));
      for (const present of SCOPES.filter((s) => current.mcp[info.mcp]?.[s] && canRemove(info.mcp, s))) {
        if (info.mcpScope && present !== info.mcpScope) continue;
        if (wantsMcpKeys.has(`${info.mcp}:${effectiveScope(info.mcp, present)}`)) continue; // another chosen app still needs it
        add(mcpAction(id, info, 'remove', present));
      }
      if (info.copilot) add({ kind: 'copilot', op: 'remove', label: 'VS Code: Copilot instructions', already: false });
    }
  }

  // Desktop apps pointing at another project stay as they are, with the reason.
  for (const id of APP_IDS.filter((app) => !choices.apps.includes(app) && foreign(app))) {
    add({
      kind: 'mcp', op: 'keep', client: APP_MAP[id].mcp, scope: 'user', app: id, already: true,
      label: `${appLabel(detected, id)}: MCP server`,
      reason: `points at ${foreign(id)}; run setup there or pick it to repoint`,
    });
  }

  if (choices.git) add({ kind: 'git', op: 'install', label: 'Git hooks and merge driver', already: Boolean(current.hooks.git) });
  else if (allowRemove && current.hooks.git) add({ kind: 'git', op: 'remove', label: 'Git hooks and merge driver', already: false });

  if (choices.schedule === true) add({ kind: 'schedule', op: 'install', label: 'Nightly upkeep', already: current.schedule });
  else if (choices.schedule === false && allowRemove && current.schedule) add({ kind: 'schedule', op: 'remove', label: 'Nightly upkeep', already: false });

  if (choices.ai && choices.ai !== (current.ai ?? 'auto')) add({ kind: 'ai', op: 'install', provider: choices.ai, label: 'AI reviewer', already: false });
  if (choices.embeddings && choices.embeddings !== (current.embeddings ?? 'auto')) {
    add({ kind: 'embeddings', op: 'install', provider: choices.embeddings, label: 'Embeddings', already: false });
  }
  if (choices.apps.includes(GENERIC_APP)) add({ kind: 'snippet', op: 'install', label: 'Any other MCP app', already: false });
  return actions;
}

// ---------------------------------------------------------------------------
// Text

function makeStyle(output, env) {
  const color = Boolean(output.isTTY) && !env.NO_COLOR;
  const ascii = env.TERM === 'dumb';
  const wrap = (code) => (text) => (color ? `\u001b[${code}m${text}\u001b[0m` : text);
  return { bold: wrap('1'), dim: wrap('2'), green: wrap('32'), yellow: wrap('33'), tick: ascii ? '[x]' : '✓', empty: ascii ? '[ ]' : '·' };
}

function opWord(action) {
  if (action.op === 'remove') return 'remove';
  return action.already ? 'keep' : 'install';
}

export function renderPlan(actions, style) {
  if (actions.length === 0) return ['Nothing to change.'];
  return actions.map((action) => {
    const word = opWord(action);
    const mark = { remove: style.yellow('- remove '), keep: style.dim('= keep   '), install: style.green('+ install') }[word];
    return `  ${mark} ${action.label}${action.provider ? ` (${action.provider})` : ''}${action.reason ? ` - ${action.reason}` : ''}`;
  });
}

// Lower is more important: changes first, then problems, then "nothing to do".
function rowRank(row) {
  if (['created', 'updated', 'removed', 'info'].includes(row.result)) return 0;
  return row.result === 'skipped' ? 1 : 2;
}

function rowLine(row, dryRun) {
  const verb = dryRun && !['unchanged', 'skipped', 'info'].includes(row.result) ? `would be ${row.result}` : row.result;
  return `  ${row.component}: ${verb}${row.reason ? ` - ${row.reason}` : ''}`;
}

// One line per planned step (its most significant outcome), skips always
// shown, and files shared by several steps (shim, pin, team files) only when
// they changed or failed, once. `verbose` lists every row.
export function renderResults(results, { dryRun, verbose = false }) {
  if (verbose) return results.map((row) => rowLine(row, dryRun));
  const lines = [];
  const groups = new Map();
  for (const row of results.filter((item) => !item.shared)) {
    if (!groups.has(row.component)) groups.set(row.component, []);
    groups.get(row.component).push(row);
  }
  for (const rowsOfStep of groups.values()) {
    const best = rowsOfStep.reduce((a, b) => (rowRank(b) < rowRank(a) ? b : a));
    lines.push(rowLine(best, dryRun));
    for (const row of rowsOfStep) if (row !== best && row.result === 'skipped') lines.push(rowLine(row, dryRun));
  }
  const seen = new Set();
  const shared = results.filter((row) => row.shared && rowRank(row) < 2).filter((row) => {
    const key = `${row.path}|${row.result}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  for (const row of shared) lines.push(rowLine({ ...row, component: 'Shared files' }, dryRun));
  return lines;
}

function describeAutoAi(detected) {
  // The Antigravity CLI is never picked automatically (it can use tools).
  const order = [['claude', 'Claude CLI'], ['codex', 'Codex CLI']];
  for (const [tool, label] of order) if (detected.aiClis?.[tool]?.found) return `${label} found`;
  if (detected.localModels?.lmstudio?.reachable) return 'LM Studio found';
  if (detected.localModels?.ollama?.reachable) return 'Ollama found';
  return 'no AI tool found; built-in checks only';
}

function describeAutoEmbeddings(detected) {
  if (detected.localModels?.lmstudio?.reachable) return 'LM Studio found';
  if (detected.localModels?.ollama?.reachable) return 'Ollama found';
  return 'built-in search, no setup needed';
}

// What detection found for every provider, shown next to each menu option.
// Uses the detection result only; no new probes.
function providerNotes(detected) {
  const cli = (tool) => (detected.aiClis?.[tool]?.found ? 'found' : 'not installed');
  const server = (name) => {
    const found = detected.localModels?.[name];
    if (!found?.reachable) return 'not running';
    const count = found.models?.length ?? 0;
    return `running, ${count} ${count === 1 ? 'model' : 'models'}`;
  };
  const key = (name) => (detected.apiKeys?.[name] ? `${name} set` : 'needs an API key');
  return {
    'claude-cli': cli('claude'),
    'codex-cli': cli('codex'),
    'agy-cli': detected.aiClis?.agy?.found ? 'found; only used when picked; it can read files' : 'not installed',
    lmstudio: server('lmstudio'),
    ollama: server('ollama'),
    openai: key('OPENAI_API_KEY'),
    anthropic: key('ANTHROPIC_API_KEY'),
    voyage: key('VOYAGE_API_KEY'),
    local: 'built in',
    none: 'turn AI off',
  };
}

export function renderStatus({ detected, current, root }) {
  const lines = [`Project: ${root}`, ''];
  lines.push(`Project memory: ${current.store ? 'created' : 'not created yet'}`);
  lines.push('Apps:');
  for (const id of APP_IDS) {
    const seen = detected.apps[id];
    const where = [seen?.cli?.found ? 'command line' : null, seen?.desktop?.found ? 'desktop app' : null].filter(Boolean).join(' + ') || 'not found';
    const state = appConnected(id, current)
      ? (appUserLevelOnly(id, current) ? 'connected (user-level)' : 'connected')
      : 'not connected';
    lines.push(`  ${detected.apps[id]?.label ?? id}: ${state} (${where})`);
  }
  lines.push(`Git hooks and merge driver: ${current.hooks.git ? 'on' : 'off'}`);
  lines.push(`Nightly upkeep: ${current.schedule ? 'on' : 'off'}`);
  lines.push(`AI reviewer: ${current.ai ?? 'auto'} (auto: ${describeAutoAi(detected)})`);
  lines.push(`Embeddings: ${current.embeddings ?? 'auto'} (auto: ${describeAutoEmbeddings(detected)})`);
  if (current.configProblem) lines.push(`Warning: your Mnema user settings could not be read (${current.configProblem}).`);
  return lines;
}

// ---------------------------------------------------------------------------
// Prompting

// Reads answers one line at a time. Lines that arrive before a question is
// asked are kept, and the end of input answers every question with its default.
function makePrompter(input, output) {
  const rl = createInterface({ input, crlfDelay: Infinity });
  const lines = rl[Symbol.asyncIterator]();
  let ended = false;
  const ask = async (question) => {
    output.write(question);
    if (ended) {
      output.write('\n');
      return null;
    }
    const next = await lines.next();
    if (next.done) {
      ended = true;
      output.write('\n');
      return null;
    }
    return next.value.trim();
  };
  const yesNo = async (question, fallback) => {
    for (;;) {
      const answer = await ask(`${question} ${fallback ? '[Y/n]' : '[y/N]'} `);
      if (answer === null || answer === '') return fallback;
      if (/^(y|yes)$/i.test(answer)) return true;
      if (/^(n|no)$/i.test(answer)) return false;
      output.write('Please answer y or n.\n');
    }
  };
  // `max` options numbered from 1; returns indexes (0-based) or null for "keep the default".
  const pickNumbers = async (question, max) => {
    for (;;) {
      const answer = await ask(question);
      if (answer === null || answer === '') return null;
      if (/^(none|0)$/i.test(answer)) return [];
      const picks = answer.split(/[\s,]+/).filter(Boolean).map(Number);
      if (picks.every((n) => Number.isInteger(n) && n >= 1 && n <= max)) return [...new Set(picks)].map((n) => n - 1);
      output.write(`Please type numbers from 1 to ${max}, separated by commas (or press Enter to keep the suggestion).\n`);
    }
  };
  return { ask, yesNo, pickNumbers, close: () => rl.close() };
}

async function askApps({ prompter, output, style, detected, current, choices, root: ctxRoot }) {
  const ids = [...APP_IDS, GENERIC_APP];
  output.write(`${style.bold('Which apps should use Mnema?')}\n`);
  ids.forEach((id, index) => {
    const seen = detected.apps[id];
    const found = id === GENERIC_APP ? 'show a config to copy' : ([seen?.cli?.found ? 'command line' : null, seen?.desktop?.found ? 'desktop app' : null].filter(Boolean).join(' + ') || 'not found');
    const other = id === GENERIC_APP ? null : foreignRoot(id, current, ctxRoot, detected.platform);
    const connectedState = appConnected(id, current)
      ? style.green(`${style.tick} ${appUserLevelOnly(id, current) ? 'connected (user-level)' : 'connected'}`)
      : 'not connected';
    const state = id === GENERIC_APP ? '' : `, ${other ? `connected to another project (${other})` : connectedState}`;
    const note = APP_MAP[id]?.note ? ` (${APP_MAP[id].note})` : '';
    output.write(`  ${String(index + 1).padStart(2)}. ${appLabel(detected, id)} - ${found}${state}${note}\n`);
  });
  const suggested = choices.apps.map((id) => ids.indexOf(id) + 1).filter((n) => n > 0);
  const hint = suggested.length > 0 ? `Enter = ${suggested.join(',')}` : 'Enter = none';
  const picks = await prompter.pickNumbers(`Numbers, separated by commas (${hint}): `, ids.length);
  return picks === null ? choices.apps : picks.map((index) => ids[index]);
}

async function askProvider({ prompter, output, style, title, providers, autoNote, notes, current }) {
  output.write(`${style.bold(title)}\n`);
  providers.forEach((provider, index) => {
    const note = provider === 'auto' ? `recommended; ${autoNote}` : notes[provider];
    output.write(`  ${index + 1}. ${provider}${note ? ` (${note})` : ''}\n`);
  });
  const fallback = Math.max(providers.indexOf(current), 0);
  const picks = await prompter.pickNumbers(`Choose one (Enter = ${fallback + 1}): `, providers.length);
  return picks === null || picks.length === 0 ? providers[fallback] : providers[picks[0]];
}

async function askChoices(ctx, flags) {
  const { prompter, output, current, detected } = ctx;
  const choices = defaultChoices({ detected, current, flags, root: ctx.root });
  if (!current.store) choices.createStore = await prompter.yesNo('Create project memory here?', true);
  if (flags.apps === undefined) choices.apps = await askApps({ ...ctx, choices });
  const selected = choices.apps.filter((id) => APP_MAP[id]);
  if (selected.some((id) => APP_MAP[id].hook) && !flags.noHooks) {
    choices.hooks = await prompter.yesNo('Lifecycle hooks (recommended): load memory at session start and save notes at the end?', choices.hooks);
  }
  // Per-app MCP defaults for the apps actually chosen (hook apps off unless installed or --mcp).
  const perApp = defaultChoices({ detected, current, flags: { ...flags, apps: choices.apps }, root: ctx.root }).appComponents;
  if (selected.length > 0 && !flags.noMcp) {
    const before = selected.some((id) => perApp[id]?.mcp);
    const answer = await prompter.yesNo('MCP server (optional: hook apps already get memory through hooks and the CLI): let these apps search and record memory directly?', before);
    // An unchanged answer keeps each app's own default (hook apps off, MCP-only apps on).
    if (answer !== before) for (const id of selected) perApp[id] = { mcp: answer };
    choices.mcp = answer;
    if (answer) {
      const global = await prompter.yesNo('MCP: all projects (global)? Answer n for this project only.', (choices.mcpScope ?? 'user') === 'user');
      choices.mcpScope = global ? 'user' : 'project';
    }
  }
  if (!flags.noGit) choices.git = await prompter.yesNo('Git hooks + merge driver (recommended): keep memory files tidy and merge cleanly?', choices.git);
  if (flags.schedule === undefined) choices.schedule = await prompter.yesNo('Nightly upkeep: tidy memory once a day in the background?', Boolean(current.schedule));
  if (flags.ai === undefined) {
    choices.ai = await askProvider({ ...ctx, title: 'Which AI should review new memory?', providers: USER_AI_PROVIDERS, autoNote: describeAutoAi(detected), notes: providerNotes(detected), current: current.ai ?? 'auto' });
  }
  if (flags.embeddings === undefined) {
    choices.embeddings = await askProvider({ ...ctx, title: 'How should search match by meaning?', providers: USER_EMBEDDING_PROVIDERS, autoNote: describeAutoEmbeddings(detected), notes: providerNotes(detected), current: current.embeddings ?? 'auto' });
  }
  // The hook and git answers above apply to every chosen app; MCP stays per app.
  choices.appComponents = Object.fromEntries(selected.map((id) => [id, {
    mcp: perApp[id]?.mcp ?? choices.mcp,
    // An existing entry stays where it is; the scope answer applies to new ones.
    ...(perApp[id]?.mcpScope ? { mcpScope: perApp[id].mcpScope } : {}),
  }]));
  output.write('\n');
  return choices;
}

// ---------------------------------------------------------------------------
// Entry point

// Runs the whole setup for `root` and returns a result object. `flags` are
// the normalized flags. Everything user-specific (streams, environment, home,
// detection) can be injected so tests never touch the real machine.
export async function runSetup({
  root, flags, input = process.stdin, output = process.stdout, env = process.env, home, platform = process.platform,
  prompts = false, detect, scheduleContext,
}) {
  const projectRoot = resolve(root);
  const userHome = home ?? (env.HOME || env.USERPROFILE);
  const detected = detect
    ? await detect({ root: projectRoot })
    : await detectEnvironment({ root: projectRoot, env, platform, home: userHome, probeNetwork: discoveryEnabled(env) });
  const current = await readCurrentState(projectRoot, detected, { env, home: userHome, platform, scheduleContext });
  const style = makeStyle(output, env);
  const talk = (text = '') => { if (!flags.json) output.write(`${text}\n`); };

  if (flags.status) {
    for (const line of renderStatus({ detected, current, root: projectRoot })) talk(line);
    return { ok: true, mode: 'status', root: projectRoot, apps: Object.fromEntries(APP_IDS.map((id) => [id, { detected: Boolean(detected.apps[id]?.detected), connected: appConnected(id, current) }])), current, actions: [], results: [] };
  }

  let choices;
  let prompter = null;
  if (prompts) {
    prompter = makePrompter(input, output);
    output.write(`${style.bold('Mnema setup')} - ${projectRoot}\n\n`);
    if (current.configProblem) output.write(`Warning: your Mnema user settings could not be read (${current.configProblem}).\n`);
  }
  try {
    const ctx = { prompter, output, style, detected, current, root: projectRoot };
    choices = prompts ? await askChoices(ctx, flags) : defaultChoices({ detected, current, flags, root: projectRoot });
    const actions = planSetup({ detected, current, choices, allowRemove: prompts, root: projectRoot });
    const removals = actions.filter((action) => action.destructive);
    talk(style.bold(prompts ? 'Planned changes:' : 'Setup plan:'));
    for (const line of renderPlan(actions, style)) talk(line);
    if (removals.length > 0) talk(style.yellow('Removing only takes out Mnema\'s own entries; your other settings stay as they are.'));

    let confirmed = true;
    if (prompts && actions.length > 0 && !flags.dryRun) confirmed = await prompter.yesNo('Apply?', true);
    if (!confirmed) {
      talk('Nothing was changed.');
      return { ok: true, mode: 'cancelled', root: projectRoot, actions, results: [] };
    }

    const results = await applyActions(projectRoot, actions, { env, home: userHome, platform, dryRun: flags.dryRun, scheduleContext });
    talk('');
    talk(style.bold(flags.dryRun ? 'Dry run (nothing was written):' : 'Results:'));
    for (const line of renderResults(results, { dryRun: flags.dryRun, verbose: flags.verbose })) talk(line);
    talk('');
    talk(`Run \`${cliName()} setup\` again any time to change these.`);
    const problems = results.filter((row) => row.problem);
    if (problems.length > 0) talk(style.yellow('Some steps need attention; see the skipped lines above.'));
    return { ok: problems.length === 0, mode: 'apply', dry_run: flags.dryRun, root: projectRoot, actions, results };
  } finally {
    prompter?.close();
  }
}
