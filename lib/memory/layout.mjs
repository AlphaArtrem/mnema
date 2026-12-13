import { join, resolve } from 'node:path';

// CLI command name shown in cards, notes, and hook messages.
export function cliName(env = process.env) {
  return (typeof env?.MNEMA_CLI_NAME === 'string' && env.MNEMA_CLI_NAME.trim()) || 'mnema';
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
