// Context configuration: the optional `context` section of
// .mnema/policy.yaml. It sets how the hooks treat agents reading the
// project's human docs (docs-access.mjs). Validation is strict like the rest
// of the policy.
//
// {
//   "context": {
//     "docs_access": "block",
//     "human_docs": ["docs/**", "HANDOFF.md"],
//     "product_docs": ["website/docs/**"]
//   }
// }
//
// Agents take project context from memory (boot context, search, tool find,
// the guard); docs are for humans. `docs_access` is what the pre-tool-use hook
// does when an agent reads or edits an internal human doc the user did not ask
// for this session: `off` nothing, `warn` a short note once per doc per session,
// `block` deny the read/edit with the same note. `human_docs` are path globs
// (`**` any depth, `*` one segment) for the docs that count, on top of every
// doc memory has imported (doc-coverage.json). `product_docs` are path globs for
// built product/API docs that are exempted from `docs_access` (merged with
// auto-detected built doc surfaces). Agent instruction files, READMEs outside
// `docs/`, and tool directories never count (human-docs.mjs).
//
// `boot` sets what the SessionStart hook injects: `lite` (default) a small
// card (stage, handoff, a few traps and decisions, how to fetch more; at most
// 2,000 characters, BOOT_CARD_CHARS in boot-card.mjs), `full` the whole retrieval-ranked boot text.
//
// Without the section, `docs_access` defaults to `block`, with `human_docs`
// set to `docs/**` (the scaffold adds any root handoff, tracker, and traps
// files it found).

export const DOCS_ACCESS_MODES = Object.freeze(['off', 'warn', 'block']);
export const BOOT_MODES = Object.freeze(['lite', 'full']);
export const DEFAULT_HUMAN_DOCS = Object.freeze(['docs/**']);
export const DEFAULT_PRODUCT_DOCS = Object.freeze([]);
export const SCAFFOLD_DOCS_ACCESS = 'block';
export const DEFAULT_WATCHDOG_CONFIG = Object.freeze({ enabled: true, warn: 150000, handoff: 200000 });

// The share of a model's context window at which the default thresholds speak, when
// that is earlier. On a 200K window the default 200K handoff would never be reached.
const WATCHDOG_WINDOW_SHARE = Object.freeze({ warn: 0.75, handoff: 0.85 });

// The thresholds for a session with this window (tokens, or null when unknown). A
// value that differs from the default is the project's choice and stays. One equal to
// it does not count as a choice: policy files are written with the defaults in them.
export function watchdogThresholds({ warn, handoff }, window) {
  if (!Number.isFinite(window) || window <= 0) return { warn, handoff };
  const fit = (value, key) => (value === DEFAULT_WATCHDOG_CONFIG[key] ? Math.min(value, Math.round(window * WATCHDOG_WINDOW_SHARE[key])) : value);
  const fitted = { warn: fit(warn, 'warn'), handoff: fit(handoff, 'handoff') };
  return { warn: Math.min(fitted.warn, fitted.handoff), handoff: fitted.handoff };
}

const FIELDS = Object.freeze(['docs_access', 'human_docs', 'product_docs', 'boot', 'watchdog', 'catchup', 'title_sync']);
const WATCHDOG_FIELDS = Object.freeze(['enabled', 'warn', 'handoff']);
const MAX_GLOBS = 100;
const MAX_GLOB_LENGTH = 200;

export function defaultContextConfig() {
  return {
    docs_access: 'block',
    human_docs: [...DEFAULT_HUMAN_DOCS],
    product_docs: [...DEFAULT_PRODUCT_DOCS],
    boot: 'lite',
    catchup: true,
    // Applies only to a session that resumed a thread (`resume <thread id>`); no other session is renamed.
    title_sync: true,
    watchdog: { ...DEFAULT_WATCHDOG_CONFIG },
  };
}

// The section a new scaffold writes. `extraDocs` are root-level handoff,
// tracker, and traps files the inventory found outside docs/.
export function scaffoldContextSection(extraDocs = []) {
  return { docs_access: SCAFFOLD_DOCS_ACCESS, human_docs: [...new Set([...DEFAULT_HUMAN_DOCS, ...extraDocs])] };
}

function diagnostic(code, path, message) {
  return { code, path, message };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateGlobList(diagnostics, list, fieldPath) {
  if (list === undefined) return;
  if (!Array.isArray(list) || list.length > MAX_GLOBS) {
    diagnostics.push(diagnostic('policy.type', fieldPath, `must be an array of at most ${MAX_GLOBS} path globs`));
    return;
  }
  list.forEach((glob, index) => {
    const valid = typeof glob === 'string' && glob.trim() !== '' && glob.length <= MAX_GLOB_LENGTH
      && !/[\r\n]/.test(glob) && !glob.startsWith('/') && !glob.split('/').includes('..');
    if (!valid) diagnostics.push(diagnostic('policy.pattern', `${fieldPath}[${index}]`, `must be a project-relative path glob of 1 to ${MAX_GLOB_LENGTH} characters, like docs/** (no leading / or ..)`));
  });
}

export function validateContextConfig(raw, path) {
  if (raw === undefined) return [];
  if (!isPlainObject(raw)) return [diagnostic('policy.type', path, `must be an object with any of: ${FIELDS.join(', ')}`)];
  const diagnostics = [];
  for (const key of Object.keys(raw)) {
    if (!FIELDS.includes(key)) diagnostics.push(diagnostic('policy.unknown_field', `${path}.${key}`, `is not a context field; allowed fields: ${FIELDS.join(', ')}`));
  }
  if (raw.docs_access !== undefined && !DOCS_ACCESS_MODES.includes(raw.docs_access)) {
    diagnostics.push(diagnostic('policy.enum', `${path}.docs_access`, `must be one of: ${DOCS_ACCESS_MODES.join(', ')} (got ${JSON.stringify(raw.docs_access)})`));
  }
  if (raw.boot !== undefined && !BOOT_MODES.includes(raw.boot)) {
    diagnostics.push(diagnostic('policy.enum', `${path}.boot`, `must be one of: ${BOOT_MODES.join(', ')} (got ${JSON.stringify(raw.boot)})`));
  }
  if (raw.catchup !== undefined && typeof raw.catchup !== 'boolean') {
    diagnostics.push(diagnostic('policy.type', `${path}.catchup`, 'must be a boolean'));
  }
  if (raw.title_sync !== undefined && typeof raw.title_sync !== 'boolean') {
    diagnostics.push(diagnostic('policy.type', `${path}.title_sync`, 'must be a boolean'));
  }
  validateGlobList(diagnostics, raw.human_docs, `${path}.human_docs`);
  validateGlobList(diagnostics, raw.product_docs, `${path}.product_docs`);
  if (raw.watchdog !== undefined) {
    if (!isPlainObject(raw.watchdog)) {
      diagnostics.push(diagnostic('policy.type', `${path}.watchdog`, `must be an object with any of: ${WATCHDOG_FIELDS.join(', ')}`));
    } else {
      for (const key of Object.keys(raw.watchdog)) {
        if (!WATCHDOG_FIELDS.includes(key)) {
          diagnostics.push(diagnostic('policy.unknown_field', `${path}.watchdog.${key}`, `is not a watchdog field; allowed fields: ${WATCHDOG_FIELDS.join(', ')}`));
        }
      }
      if (raw.watchdog.enabled !== undefined && typeof raw.watchdog.enabled !== 'boolean') {
        diagnostics.push(diagnostic('policy.type', `${path}.watchdog.enabled`, 'must be a boolean'));
      }
      if (raw.watchdog.warn !== undefined && (!Number.isInteger(raw.watchdog.warn) || raw.watchdog.warn <= 0)) {
        diagnostics.push(diagnostic('policy.range', `${path}.watchdog.warn`, 'must be a positive integer'));
      }
      if (raw.watchdog.handoff !== undefined && (!Number.isInteger(raw.watchdog.handoff) || raw.watchdog.handoff <= 0)) {
        diagnostics.push(diagnostic('policy.range', `${path}.watchdog.handoff`, 'must be a positive integer'));
      }
      const warn = raw.watchdog.warn === undefined ? DEFAULT_WATCHDOG_CONFIG.warn : raw.watchdog.warn;
      const handoff = raw.watchdog.handoff === undefined ? DEFAULT_WATCHDOG_CONFIG.handoff : raw.watchdog.handoff;
      if (Number.isInteger(warn) && warn > 0 && Number.isInteger(handoff) && handoff > 0 && warn >= handoff) {
        diagnostics.push(diagnostic('policy.range', `${path}.watchdog.warn`, `must be less than handoff (${warn} >= ${handoff})`));
      }
    }
  }
  return diagnostics;
}

// Effective settings: defaults with the validated section applied. Idempotent.
export function normalizeContextConfig(raw) {
  const config = defaultContextConfig();
  if (raw === undefined) return config;
  if (raw.docs_access !== undefined) config.docs_access = raw.docs_access;
  if (raw.boot !== undefined) config.boot = raw.boot;
  if (raw.catchup !== undefined) config.catchup = raw.catchup;
  if (raw.title_sync !== undefined) config.title_sync = raw.title_sync;
  if (raw.human_docs !== undefined) config.human_docs = raw.human_docs.map((glob) => glob.trim().replace(/^\.\//, ''));
  if (raw.product_docs !== undefined) config.product_docs = raw.product_docs.map((glob) => glob.trim().replace(/^\.\//, ''));
  if (isPlainObject(raw.watchdog)) {
    config.watchdog = {
      enabled: raw.watchdog.enabled ?? DEFAULT_WATCHDOG_CONFIG.enabled,
      warn: raw.watchdog.warn ?? DEFAULT_WATCHDOG_CONFIG.warn,
      handoff: raw.watchdog.handoff ?? DEFAULT_WATCHDOG_CONFIG.handoff,
    };
  }
  return config;
}
