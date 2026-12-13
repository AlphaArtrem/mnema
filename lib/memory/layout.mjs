import { join, resolve } from 'node:path';

// CLI command name shown in cards, notes, and hook messages.
export function cliName(env = process.env) {
  return (typeof env?.MNEMA_CLI_NAME === 'string' && env.MNEMA_CLI_NAME.trim())
    || (typeof env?.AW_MEMORY_CLI_NAME === 'string' && env.AW_MEMORY_CLI_NAME.trim())
    || 'mnema';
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
  const dir = resolveStoreSegments(root, env);
  const dirPosix = dir.join('/');
  return {
    dir,
    dirPosix,
    shimPath: `${dirPosix}/bin/mnema`,
    binDirSegments: [...dir, 'bin'],
    gitignorePath: `${dirPosix}/.gitignore`,
    gitattributesLine: `${dirPosix}/*.jsonl merge=mnema-ledger`,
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

// Synchronizes MNEMA_STORE_DIR on process.env only when an injected env overrides
// it, so store/snapshot/policy helpers read the intended store layout.
export async function withStoreEnv(env, fn) {
  const target = env?.MNEMA_STORE_DIR;
  if (!env || env === process.env || target === process.env.MNEMA_STORE_DIR) {
    return fn();
  }
  const hadKey = Object.prototype.hasOwnProperty.call(process.env, 'MNEMA_STORE_DIR');
  const previous = process.env.MNEMA_STORE_DIR;
  if (target === undefined) delete process.env.MNEMA_STORE_DIR;
  else process.env.MNEMA_STORE_DIR = target;
  try {
    return await fn();
  } finally {
    if (hadKey) process.env.MNEMA_STORE_DIR = previous;
    else delete process.env.MNEMA_STORE_DIR;
  }
}
