import { homedir } from 'node:os';
import { join } from 'node:path';

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '';
}

// CLI command name shown in cards, notes, and hook messages.
export function cliName(env = process.env) {
  return (typeof env?.MNEMA_CLI_NAME === 'string' && env.MNEMA_CLI_NAME.trim())
    || (typeof env?.AW_MEMORY_CLI_NAME === 'string' && env.AW_MEMORY_CLI_NAME.trim())
    || 'mnema';
}

// The store directory as text for output, like `.mnema` or `.aw/memory`.
export function storeDirPosix() {
  return resolveStoreLayout().dirPosix;
}

export function resolveUserHome(env = process.env, explicitHome) {
  if (nonEmpty(explicitHome)) return explicitHome;
  if (nonEmpty(env?.MNEMA_HOME)) return env.MNEMA_HOME;
  if (nonEmpty(env?.AW_HOME)) return env.AW_HOME;
  if (nonEmpty(env?.HOME)) return env.HOME;
  if (nonEmpty(env?.USERPROFILE)) return env.USERPROFILE;
  return homedir();
}

export function resolveHarnessHome(env = process.env, explicitHome) {
  if (nonEmpty(explicitHome)) return explicitHome;
  if (nonEmpty(env?.AW_HOME)) return env.AW_HOME;
  if (nonEmpty(env?.HOME)) return env.HOME;
  if (nonEmpty(env?.USERPROFILE)) return env.USERPROFILE;
  return homedir();
}

export function hasExplicitCli(env) {
  return nonEmpty(env?.MNEMA_CLI_NAME) || nonEmpty(env?.AW_MEMORY_CLI_NAME);
}

export function resolveBrandForEnv(env, fallbackBrand) {
  return hasExplicitCli(env) ? resolveBrand(env) : (fallbackBrand ?? resolveBrand(process.env));
}

export function resolveBrand(env = process.env) {
  const cli = cliName(env);
  const isAw = cli === 'aw-memory';
  const installDocs = isAw
    ? 'getting-started/team-setup in the agentic workspace docs'
    : 'https://github.com/AlphaArtrem/mnema#quick-start';
  const defaultMemoryBin = nonEmpty(env?.MNEMA_DEFAULT_BIN) ? env.MNEMA_DEFAULT_BIN.trim() : null;
  const defaultMcpBin = nonEmpty(env?.MNEMA_DEFAULT_MCP_BIN) ? env.MNEMA_DEFAULT_MCP_BIN.trim() : null;
  return {
    cli,
    isAw,
    binEnvVar: isAw ? 'AW_MEMORY_BIN' : 'MNEMA_BIN',
    userConfigDir: isAw ? '.aw-memory' : '.mnema',
    backupSuffix: isAw ? '.aw-memory-backup' : '.mnema-backup',
    hookBackupSuffix: isAw ? '.aw-backup' : '.mnema-backup',
    discoveryEnv: isAw ? 'AW_MEMORY_DISCOVERY' : 'MNEMA_DISCOVERY',
    aiKeyEnv: isAw ? 'AW_MEMORY_AI_API_KEY' : 'MNEMA_AI_API_KEY',
    embeddingsKeyEnv: isAw ? 'AW_MEMORY_EMBEDDINGS_API_KEY' : 'MNEMA_EMBEDDINGS_API_KEY',
    keychainService: isAw ? 'aw-memory' : 'mnema',
    mcpServerKey: isAw ? 'aw-memory' : 'mnema',
    mcpNpxPackage: isAw ? 'aw-memory' : 'mnema',
    mcpNpxBin: isAw ? 'aw-memory-mcp' : 'mnema-mcp',
    mergeDriver: isAw ? 'aw-ledger' : 'mnema-ledger',
    pinFilename: isAw ? 'aw-memory-bin' : 'mnema-bin',
    shimPath: isAw ? '.aw/bin/aw-memory' : '.mnema/bin/mnema',
    chainedSuffix: isAw ? '.aw-chained' : '.mnema-chained',
    cursorRulePath: isAw ? '.cursor/rules/aw-memory.mdc' : '.cursor/rules/mnema.mdc',
    antigravityHookBundle: isAw ? 'aw-memory' : 'mnema',
    opencodePluginDirName: isAw ? 'aw-memory' : 'mnema',
    opencodeHooksPath: isAw ? '.opencode/plugins/aw-memory' : '.opencode/plugins/mnema',
    opencodeUserHookMarker: isAw ? 'AW_OPENCODE_USER_MEMORY_HOOK' : 'MNEMA_OPENCODE_USER_MEMORY_HOOK',
    opencodeProjectHookMarker: isAw ? 'AW_OPENCODE_PROJECT_MEMORY_HOOK' : 'MNEMA_OPENCODE_PROJECT_MEMORY_HOOK',
    opencodePluginName: isAw ? 'aw-memory-opencode-plugin' : 'mnema-opencode-plugin',
    opencodePluginIdUser: isAw ? 'aw-memory' : 'mnema.memory',
    opencodePluginIdProject: isAw ? 'aw-memory-project' : 'mnema.memory.project',
    gitHookMarker: isAw ? '# aw-memory managed hook' : '# mnema managed hook',
    shimMarker: isAw ? '# aw-memory command shim' : '# mnema command shim',
    codexUserHookMarker: isAw ? '# AW_CODEX_USER_MEMORY_HOOK' : '# MNEMA_CODEX_USER_HOOK',
    antigravityUserHookMarker: isAw ? 'AW_ANTIGRAVITY_USER_MEMORY_HOOK' : 'MNEMA_ANTIGRAVITY_USER_HOOK',
    cursorUserHookMarker: isAw ? '# AW_CURSOR_USER_MEMORY_HOOK' : '# MNEMA_CURSOR_USER_HOOK',
    copilotUserHookMarker: isAw ? 'AW_COPILOT_USER_MEMORY_HOOK' : 'MNEMA_COPILOT_USER_HOOK',
    installDocs,
    missingCliNotice: isAw
      ? `AW memory is set up in this project but aw-memory is not installed on this machine: see ${installDocs}`
      : `Mnema is set up in this project but mnema is not installed on this machine: see ${installDocs}`,
    githubWorkflowPath: isAw ? '.github/workflows/aw-memory-upkeep.yml' : '.github/workflows/mnema-upkeep.yml',
    cronMarkerPrefix: isAw ? '# aw-memory-upkeep:' : '# mnema-upkeep:',
    labelPrefix: isAw ? 'com.aw-memory.upkeep.' : 'com.mnema.upkeep.',
    unitPrefix: isAw ? 'aw-memory-upkeep-' : 'mnema-upkeep-',
    globalLabel: isAw ? 'com.aw-memory.upkeep' : 'com.mnema.upkeep',
    globalUnit: isAw ? 'aw-memory-upkeep' : 'mnema-upkeep',
    globalCronMarker: isAw ? '# aw-memory-upkeep' : '# mnema-upkeep',
    globalWindowsTask: isAw ? 'AW Memory Upkeep' : 'Mnema Upkeep',
    defaultMemoryBin,
    defaultMcpBin,
  };
}

// Resolves where project memory lives under `root`:
// 1. Explicit `MNEMA_STORE_DIR` env override
// 2. Default `.mnema/`
export function resolveStoreSegments(_root = process.cwd(), env = process.env) {
  const override = typeof env.MNEMA_STORE_DIR === 'string' ? env.MNEMA_STORE_DIR.trim() : '';
  if (override) {
    const parts = override.split(/[\\/]+/).filter(Boolean);
    if (parts.length > 0) return parts;
  }
  return ['.mnema'];
}

export function resolveStoreLayout(root = process.cwd(), env = process.env) {
  const brand = resolveBrand(env);
  const dir = resolveStoreSegments(root, env);
  const dirPosix = dir.join('/');
  const shimPath = brand.isAw
    ? (dirPosix === '.aw/memory' ? '.aw/bin/aw-memory' : `${dirPosix}/bin/aw-memory`)
    : `${dirPosix}/bin/mnema`;
  const binDirSegments = brand.isAw && dirPosix === '.aw/memory'
    ? ['.aw', 'bin']
    : [...dir, 'bin'];
  return {
    dir,
    dirPosix,
    shimPath,
    binDirSegments,
    gitignorePath: `${dirPosix}/.gitignore`,
    gitattributesLine: `${dirPosix}/*.jsonl merge=${brand.mergeDriver}`,
    events: [...dir, 'events.jsonl'],
    inbox: [...dir, 'inbox.jsonl'],
    freshness: [...dir, 'freshness.jsonl'],
    schemasLock: [...dir, 'schemas.lock.json'],
    policy: [...dir, 'policy.yaml'],
    projections: [...dir, 'projections'],
    cache: [...dir, 'cache'],
    index: [...dir, 'cache', 'memory.sqlite'],
  };
}

const PROPAGATED_ENV_KEYS = Object.freeze(['MNEMA_STORE_DIR', 'MNEMA_CLI_NAME', 'AW_MEMORY_CLI_NAME']);

// Synchronizes store/brand env keys on process.env only when an injected env
// overrides them, so store/snapshot/policy helpers read the intended layout.
export async function withStoreEnv(env, fn) {
  if (!env || env === process.env) return fn();
  const saved = [];
  for (const key of PROPAGATED_ENV_KEYS) {
    const target = env[key];
    const current = process.env[key];
    if (target === current) continue;
    const hadKey = Object.prototype.hasOwnProperty.call(process.env, key);
    saved.push({ key, hadKey, previous: current });
    if (target === undefined) delete process.env[key];
    else process.env[key] = target;
  }
  if (saved.length === 0) return fn();
  try {
    return await fn();
  } finally {
    for (const { key, hadKey, previous } of saved) {
      if (hadKey) process.env[key] = previous;
      else delete process.env[key];
    }
  }
}
