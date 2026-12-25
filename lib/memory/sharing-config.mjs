// Sharing configuration: the optional `sharing` section of
// .mnema/policy.yaml. It controls whether this project may propose lessons
// to the shared (workspace-level) memory store, which record types may be
// proposed, where the store is, which extra words count as private, and which
// other projects federated search may read. Everything is off by default.
// Validation is strict like the rest of the policy, so a typo cannot silently
// widen what is shared.
//
// {
//   "sharing": {
//     "enabled": true,
//     "types": ["trap", "decision", "script"],
//     "project_label": "service-a",
//     "store": "../shared-memory",
//     "private_terms": ["internal-codename"],
//     "federated_projects": [{ "name": "service-b", "root": "../service-b" }]
//   }
// }

// Record types that can ever be shared. Operator actions, artifacts,
// experiments, open questions, and supersession records describe one project's
// people, files, runs, or state, so they are not reusable lessons.
export const SHAREABLE_TYPES = Object.freeze(['decision', 'trap', 'failure', 'invariant', 'script', 'workflow', 'result']);

export const SHARING_LIMITS = Object.freeze({
  path: 500,
  label: 64,
  term: 100,
  terms: 200,
  projects: 20,
});

const SHARING_FIELDS = Object.freeze(['enabled', 'types', 'project_label', 'store', 'private_terms', 'federated_projects']);
const PROJECT_FIELDS = Object.freeze(['name', 'root']);
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export function defaultSharingConfig() {
  return {
    enabled: false,
    types: [],
    project_label: null,
    store: null,
    private_terms: [],
    federated_projects: [],
  };
}

function diagnostic(code, path, message) {
  return { code, path, message };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isOneLine(value, max) {
  return typeof value === 'string' && value.trim() !== '' && value.length <= max && !/[\r\n\0]/.test(value);
}

function checkName(diagnostics, value, path) {
  if (typeof value !== 'string' || value.length > SHARING_LIMITS.label || !NAME_PATTERN.test(value)) {
    diagnostics.push(diagnostic('policy.pattern', path, `must be a lowercase name with optional hyphens, at most ${SHARING_LIMITS.label} characters`));
    return false;
  }
  return true;
}

function validateTypes(diagnostics, types, path) {
  if (types === undefined) return;
  if (!Array.isArray(types)) {
    diagnostics.push(diagnostic('policy.type', path, `must be an array of record types from: ${SHAREABLE_TYPES.join(', ')}`));
    return;
  }
  const seen = new Set();
  types.forEach((type, index) => {
    const itemPath = `${path}[${index}]`;
    if (!SHAREABLE_TYPES.includes(type)) {
      diagnostics.push(diagnostic('policy.enum', itemPath, `must be one of: ${SHAREABLE_TYPES.join(', ')} (got ${JSON.stringify(type)})`));
      return;
    }
    if (seen.has(type)) diagnostics.push(diagnostic('policy.duplicate', itemPath, `duplicates ${JSON.stringify(type)}`));
    seen.add(type);
  });
}

function validateTerms(diagnostics, terms, path) {
  if (terms === undefined) return;
  if (!Array.isArray(terms) || terms.length > SHARING_LIMITS.terms) {
    diagnostics.push(diagnostic('policy.type', path, `must be an array of at most ${SHARING_LIMITS.terms} strings`));
    return;
  }
  const seen = new Set();
  terms.forEach((term, index) => {
    const itemPath = `${path}[${index}]`;
    if (!isOneLine(term, SHARING_LIMITS.term) || term.trim().length < 2) {
      diagnostics.push(diagnostic('policy.pattern', itemPath, `must be one line of 2 to ${SHARING_LIMITS.term} characters`));
      return;
    }
    const key = term.toLowerCase();
    if (seen.has(key)) diagnostics.push(diagnostic('policy.duplicate', itemPath, `duplicates ${JSON.stringify(term)}`));
    seen.add(key);
  });
}

function validateProjects(diagnostics, projects, path) {
  if (projects === undefined) return;
  if (!Array.isArray(projects) || projects.length > SHARING_LIMITS.projects) {
    diagnostics.push(diagnostic('policy.type', path, `must be an array of at most ${SHARING_LIMITS.projects} {"name", "root"} objects`));
    return;
  }
  const names = new Set();
  projects.forEach((project, index) => {
    const itemPath = `${path}[${index}]`;
    if (!isPlainObject(project)) {
      diagnostics.push(diagnostic('policy.type', itemPath, 'must be an object with name and root'));
      return;
    }
    for (const key of Object.keys(project)) {
      if (!PROJECT_FIELDS.includes(key)) {
        diagnostics.push(diagnostic('policy.unknown_field', `${itemPath}.${key}`, `is not a federated project field; allowed fields: ${PROJECT_FIELDS.join(', ')}`));
      }
    }
    if (checkName(diagnostics, project.name, `${itemPath}.name`)) {
      if (names.has(project.name)) diagnostics.push(diagnostic('policy.duplicate', `${itemPath}.name`, `duplicates project ${project.name}`));
      names.add(project.name);
    }
    if (!isOneLine(project.root, SHARING_LIMITS.path)) {
      diagnostics.push(diagnostic('policy.required', `${itemPath}.root`, `must be the project root path, one line of at most ${SHARING_LIMITS.path} characters`));
    }
  });
}

export function validateSharingConfig(raw, path) {
  if (raw === undefined) return [];
  if (!isPlainObject(raw)) return [diagnostic('policy.type', path, `must be an object with any of: ${SHARING_FIELDS.join(', ')}`)];

  const diagnostics = [];
  for (const key of Object.keys(raw)) {
    if (!SHARING_FIELDS.includes(key)) {
      diagnostics.push(diagnostic('policy.unknown_field', `${path}.${key}`, `is not a sharing field; allowed fields: ${SHARING_FIELDS.join(', ')}`));
    }
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    diagnostics.push(diagnostic('policy.type', `${path}.enabled`, 'must be true or false'));
  }
  validateTypes(diagnostics, raw.types, `${path}.types`);
  if (raw.project_label !== undefined) checkName(diagnostics, raw.project_label, `${path}.project_label`);
  if (raw.store !== undefined && !isOneLine(raw.store, SHARING_LIMITS.path)) {
    diagnostics.push(diagnostic('policy.pattern', `${path}.store`, `must be a directory path, one line of at most ${SHARING_LIMITS.path} characters`));
  }
  validateTerms(diagnostics, raw.private_terms, `${path}.private_terms`);
  validateProjects(diagnostics, raw.federated_projects, `${path}.federated_projects`);
  return diagnostics;
}

// Effective settings: defaults with the validated section applied.
export function normalizeSharingConfig(raw) {
  const config = defaultSharingConfig();
  if (raw === undefined) return config;
  if (raw.enabled !== undefined) config.enabled = raw.enabled;
  if (raw.types !== undefined) config.types = [...raw.types];
  if (raw.project_label !== undefined) config.project_label = raw.project_label;
  if (raw.store !== undefined) config.store = raw.store;
  if (raw.private_terms !== undefined) config.private_terms = [...raw.private_terms];
  if (raw.federated_projects !== undefined) {
    config.federated_projects = raw.federated_projects.map(({ name, root }) => ({ name, root }));
  }
  return config;
}
