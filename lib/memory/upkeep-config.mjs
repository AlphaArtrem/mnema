// Upkeep configuration: the optional `upkeep` section of .mnema/policy.yaml.
// Validation is strict like the rest of the policy.
//
// {
//   "upkeep": {
//     "enabled": true,
//     "time": "03:17",
//     "time_budget_s": 600,
//     "catch_up_hours": 36,
//     "steps": ["freshness", "doc-import", "auto-review", "embeddings", "index", "projections",
//               "doc-blocks", "docs-drift", "compaction", "retention", "digest", "report"]
//   }
// }
//
// `enabled: false` makes `mnema upkeep` (scheduled, catch-up, or by hand)
// report that it is disabled and do nothing. `time` is the local time of the
// nightly run written into the schedule; null derives a time between 02:00
// and 04:59 from the project path, so projects on one machine do not all run
// at once. `time_budget_s` bounds the slow steps (freshness, doc-import,
// auto-review); a reserve at its end is kept for embeddings. `catch_up_hours` is how old the last run may be before the
// session-start hook starts one in the background; 0 turns catch-up off.
// `steps` lists the steps that run; validation always runs and is not listed.
//
// Without the section, upkeep runs every step when called and `catch_up_hours`
// defaults to `36` (`0` turns catch-up off).

export const UPKEEP_STEPS = Object.freeze([
  'freshness',
  'doc-import',
  'auto-review',
  'embeddings',
  'index',
  'projections',
  'doc-blocks',
  'docs-drift',
  'compaction',
  'retention',
  'digest',
  'report',
]);

export const UPKEEP_LIMITS = Object.freeze({
  minBudgetS: 30,
  maxBudgetS: 3600,
  maxCatchUpHours: 720,
});

const UPKEEP_FIELDS = Object.freeze(['enabled', 'time', 'time_budget_s', 'catch_up_hours', 'steps']);
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const SCAFFOLD_CATCH_UP_HOURS = 36;

export function defaultUpkeepConfig() {
  return {
    enabled: true,
    time: null,
    time_budget_s: 600,
    catch_up_hours: SCAFFOLD_CATCH_UP_HOURS,
    steps: [...UPKEEP_STEPS],
  };
}

// The section the scaffold writes: catch-up after 36 hours without a run.
export function scaffoldUpkeepSection() {
  return { catch_up_hours: SCAFFOLD_CATCH_UP_HOURS };
}

function diagnostic(code, path, message) {
  return { code, path, message };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkInteger(diagnostics, value, path, min, max) {
  if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) {
    diagnostics.push(diagnostic('policy.range', path, `must be an integer from ${min} to ${max}`));
  }
}

// Parses "HH:MM" (24-hour, local time). Returns { hour, minute } or null.
export function parseUpkeepTime(value) {
  const match = typeof value === 'string' ? TIME_PATTERN.exec(value) : null;
  return match ? { hour: Number(match[1]), minute: Number(match[2]) } : null;
}

function validateSteps(diagnostics, steps, path) {
  if (steps === undefined) return;
  if (!Array.isArray(steps)) {
    diagnostics.push(diagnostic('policy.type', path, `must be an array of: ${UPKEEP_STEPS.join(', ')}`));
    return;
  }
  const seen = new Set();
  steps.forEach((item, index) => {
    if (!UPKEEP_STEPS.includes(item)) {
      const hint = item === 'validate' ? ' (validation always runs and is not listed)' : '';
      diagnostics.push(diagnostic('policy.enum', `${path}[${index}]`, `must be one of: ${UPKEEP_STEPS.join(', ')}${hint} (got ${JSON.stringify(item)})`));
    } else if (seen.has(item)) {
      diagnostics.push(diagnostic('policy.duplicate', `${path}[${index}]`, `duplicates ${JSON.stringify(item)}`));
    }
    seen.add(item);
  });
}

// Returns policy-style diagnostics for the `upkeep` section.
export function validateUpkeepConfig(raw, path) {
  if (raw === undefined) return [];
  if (!isPlainObject(raw)) return [diagnostic('policy.type', path, `must be an object with any of: ${UPKEEP_FIELDS.join(', ')}`)];

  const diagnostics = [];
  for (const key of Object.keys(raw)) {
    if (!UPKEEP_FIELDS.includes(key)) {
      diagnostics.push(diagnostic('policy.unknown_field', `${path}.${key}`, `is not an upkeep field; allowed fields: ${UPKEEP_FIELDS.join(', ')}`));
    }
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    diagnostics.push(diagnostic('policy.type', `${path}.enabled`, 'must be a boolean'));
  }
  if (raw.time !== undefined && raw.time !== null && parseUpkeepTime(raw.time) === null) {
    diagnostics.push(diagnostic('policy.pattern', `${path}.time`, 'must be null or a 24-hour local time like "03:17"'));
  }
  checkInteger(diagnostics, raw.time_budget_s, `${path}.time_budget_s`, UPKEEP_LIMITS.minBudgetS, UPKEEP_LIMITS.maxBudgetS);
  checkInteger(diagnostics, raw.catch_up_hours, `${path}.catch_up_hours`, 0, UPKEEP_LIMITS.maxCatchUpHours);
  validateSteps(diagnostics, raw.steps, `${path}.steps`);
  return diagnostics;
}

// Effective settings: defaults with the validated section applied. Steps keep
// the fixed run order whatever order the policy lists them in.
export function normalizeUpkeepConfig(raw) {
  const config = defaultUpkeepConfig();
  if (raw === undefined) return config;
  for (const field of ['enabled', 'time', 'time_budget_s', 'catch_up_hours']) {
    if (raw[field] !== undefined) config[field] = raw[field];
  }
  if (raw.steps !== undefined) config.steps = UPKEEP_STEPS.filter((step) => raw.steps.includes(step));
  return config;
}
