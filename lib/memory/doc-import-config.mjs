// Doc import configuration: the optional `doc_import` section of
// .mnema/policy.yaml. Validation is strict like the rest of the policy.
//
// {
//   "doc_import": {
//     "mode": "facts",
//     "ai": "auto",
//     "heading_hints": [{ "pattern": "runbook", "type": "operator_action" }],
//     "max_facts_per_doc": 80,
//     "max_docs_per_run": 100,
//     "max_ai_calls_per_run": 20,
//     "max_chunk_chars": 6000,
//     "max_chunks_per_doc": 40,
//     "max_new_docs": 50,
//     "ai_timeout_ms": 300000,
//     "classes": { "archive": ["reports/**"], "transient": ["**/handoff*.md"] },
//     "trusted_sections": [{ "doc": "docs/state.md", "heading": "^Service limits" }]
//   }
// }
//
// `mode: facts` (the default) extracts typed facts with line-cited quotes;
// `placeholder` keeps the old one-artifact-per-file import. `ai: auto` adds
// AI extraction through the reviewer provider chain when one is available
// (ai-resolve.mjs); `off` uses the deterministic rules only. `heading_hints`
// map a case-insensitive substring of a heading to the type of the facts
// under it; they are checked before the built-in hints. The `max_*` caps keep
// one run bounded; `mnema import docs` and upkeep continue where a run
// stopped (doc-coverage.mjs). `max_new_docs` is the safety cap on how many
// docs memory has never seen one run may take on: a run over it stops with an
// error naming the docs, rather than filling the review queue from a tree the
// project did not mean to import (doc-scan.mjs). `classes` maps doc globs to a
// class: `archive` docs (dated reports, history) are selected but never
// extracted into candidates, `transient` docs (session handoff notes) are
// skipped; a doc matching neither is `default` (doc-scan.mjs docClass).
// `trusted_sections` names stamped live-state sections ({ doc, heading?,
// stamp? }: a glob, a heading regex, and a stamp regex with named groups `at`
// and `id`); facts read from one while it is current are accepted without an AI
// call (trusted-sections.mjs).

export const DOC_IMPORT_MODES = Object.freeze(['facts', 'placeholder']);
export const DOC_IMPORT_AI = Object.freeze(['auto', 'off']);
// Types a doc fact may have. `artifact`, `experiment`, and `supersession`
// are not extracted from prose.
export const DOC_FACT_TYPES = Object.freeze(['decision', 'trap', 'invariant', 'operator_action', 'script', 'workflow', 'open_question', 'result', 'failure']);

const FIELDS = Object.freeze(['upkeep', 'mode', 'ai', 'heading_hints', 'max_facts_per_doc', 'max_docs_per_run', 'max_ai_calls_per_run', 'max_chunk_chars', 'max_chunks_per_doc', 'max_new_docs', 'ai_timeout_ms', 'classes', 'trusted_sections']);
const LIMITS = Object.freeze({
  ai_timeout_ms: [10000, 900000],
  max_facts_per_doc: [1, 500],
  max_docs_per_run: [1, 1000],
  max_ai_calls_per_run: [1, 500],
  max_chunk_chars: [1000, 30000],
  max_chunks_per_doc: [1, 500],
  max_new_docs: [1, 2000],
});
const MAX_HINTS = 50;
export const DOC_CLASSES = Object.freeze(['archive', 'transient']);
const MAX_CLASS_GLOBS = 100;
const MAX_CLASS_GLOB_LENGTH = 200;
const MAX_TRUSTED_SECTIONS = 50;
const TRUSTED_ENTRY_FIELDS = Object.freeze(['doc', 'heading', 'stamp']);
const MAX_HEADING_PATTERN = 200;
const MAX_STAMP_PATTERN = 400;

export function defaultDocImportConfig() {
  return {
    upkeep: false,
    mode: 'facts',
    ai: 'auto',
    heading_hints: [],
    max_facts_per_doc: 80,
    max_docs_per_run: 100,
    max_ai_calls_per_run: 20,
    max_chunk_chars: 6000,
    max_chunks_per_doc: 40,
    // Docs memory has never seen, per run. A project's whole doc set is
    // usually tens of files; a run that suddenly finds hundreds has found
    // something other than the project's docs (doc-scan.mjs).
    max_new_docs: 50,
    // One extraction answer lists many facts; a headless CLI call took about
    // two minutes in the first live run, past the reviewer's 120 s default.
    ai_timeout_ms: 300000,
    // No globs: every doc is `default`, exactly as before Phase 35.
    classes: { archive: [], transient: [] },
    // None: no section is trusted, exactly as before Phase 35.4.
    trusted_sections: [],
  };
}

function diagnostic(code, path, message) {
  return { code, path, message };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validateDocImportConfig(raw, path) {
  if (raw === undefined) return [];
  if (!isPlainObject(raw)) return [diagnostic('policy.type', path, `must be an object with any of: ${FIELDS.join(', ')}`)];
  const diagnostics = [];
  for (const key of Object.keys(raw)) {
    if (!FIELDS.includes(key)) diagnostics.push(diagnostic('policy.unknown_field', `${path}.${key}`, `is not a doc_import field; allowed fields: ${FIELDS.join(', ')}`));
  }
  if (raw.upkeep !== undefined && typeof raw.upkeep !== 'boolean') {
    diagnostics.push(diagnostic('policy.type', `${path}.upkeep`, 'must be a boolean'));
  }
  if (raw.mode !== undefined && !DOC_IMPORT_MODES.includes(raw.mode)) {
    diagnostics.push(diagnostic('policy.enum', `${path}.mode`, `must be one of: ${DOC_IMPORT_MODES.join(', ')}`));
  }
  if (raw.ai !== undefined && !DOC_IMPORT_AI.includes(raw.ai)) {
    diagnostics.push(diagnostic('policy.enum', `${path}.ai`, `must be one of: ${DOC_IMPORT_AI.join(', ')}`));
  }
  for (const [field, [min, max]] of Object.entries(LIMITS)) {
    const value = raw[field];
    if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) {
      diagnostics.push(diagnostic('policy.range', `${path}.${field}`, `must be an integer from ${min} to ${max}`));
    }
  }
  if (raw.heading_hints !== undefined) {
    if (!Array.isArray(raw.heading_hints) || raw.heading_hints.length > MAX_HINTS) {
      diagnostics.push(diagnostic('policy.type', `${path}.heading_hints`, `must be an array of at most ${MAX_HINTS} {pattern, type} objects`));
    } else {
      raw.heading_hints.forEach((hint, index) => {
        const hintPath = `${path}.heading_hints[${index}]`;
        const valid = isPlainObject(hint)
          && Object.keys(hint).sort().join(',') === 'pattern,type'
          && typeof hint.pattern === 'string' && hint.pattern.trim() !== '' && hint.pattern.length <= 60 && !/[\r\n]/.test(hint.pattern)
          && DOC_FACT_TYPES.includes(hint.type);
        if (!valid) {
          diagnostics.push(diagnostic('policy.type', hintPath, `must be {"pattern": "<heading text, 1 to 60 characters>", "type": one of ${DOC_FACT_TYPES.join(', ')}}`));
        }
      });
    }
  }
  diagnostics.push(...validateClasses(raw.classes, `${path}.classes`));
  diagnostics.push(...validateTrustedSections(raw.trusted_sections, `${path}.trusted_sections`));
  return diagnostics;
}

// Does `source` compile as a regular expression? Returns the compiled pattern
// or null. Policy patterns are matched case-insensitively against headings.
function compilesAs(source) {
  try {
    return new RegExp(source, 'i');
  } catch {
    return null;
  }
}

// `trusted_sections` is a bounded list of { doc, heading?, stamp? }. `doc` is a
// path glob; `heading` and `stamp` are regex sources, bounded in length and
// matched only against one heading line. A stamp must name the groups `at`
// (the verification time) and `id` (what it was verified against).
function validateTrustedSections(raw, path) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return [diagnostic('policy.type', path, `must be an array of at most ${MAX_TRUSTED_SECTIONS} {doc, heading?, stamp?} objects`)];
  if (raw.length > MAX_TRUSTED_SECTIONS) return [diagnostic('policy.too_many', path, `must include at most ${MAX_TRUSTED_SECTIONS} entries`)];
  const diagnostics = [];
  raw.forEach((entry, index) => {
    const entryPath = `${path}[${index}]`;
    if (!isPlainObject(entry)) {
      diagnostics.push(diagnostic('policy.type', entryPath, 'must be {"doc": "<path glob>", "heading": "<regex, optional>", "stamp": "<regex with groups at and id, optional>"}'));
      return;
    }
    for (const key of Object.keys(entry)) {
      if (!TRUSTED_ENTRY_FIELDS.includes(key)) diagnostics.push(diagnostic('policy.unknown_field', `${entryPath}.${key}`, `is not a trusted_sections field; allowed fields: ${TRUSTED_ENTRY_FIELDS.join(', ')}`));
    }
    const doc = entry.doc;
    if (typeof doc !== 'string' || doc.trim() === '' || doc.length > MAX_CLASS_GLOB_LENGTH || /[\r\n]/.test(doc)) {
      diagnostics.push(diagnostic('policy.type', `${entryPath}.doc`, `must be a non-empty path glob of at most ${MAX_CLASS_GLOB_LENGTH} characters on one line`));
    }
    for (const [field, limit] of [['heading', MAX_HEADING_PATTERN], ['stamp', MAX_STAMP_PATTERN]]) {
      const source = entry[field];
      if (source === undefined) continue;
      const fieldPath = `${entryPath}.${field}`;
      if (typeof source !== 'string' || source === '' || source.length > limit || /[\r\n]/.test(source)) {
        diagnostics.push(diagnostic('policy.type', fieldPath, `must be a regular expression of 1 to ${limit} characters on one line`));
      } else if (!compilesAs(source)) {
        diagnostics.push(diagnostic('policy.regex', fieldPath, 'is not a valid regular expression'));
      } else if (field === 'stamp' && !(source.includes('(?<at>') && source.includes('(?<id>'))) {
        diagnostics.push(diagnostic('policy.regex', fieldPath, 'must name the groups (?<at>...) and (?<id>...): the time it was verified and what it was verified against'));
      }
    }
  });
  return diagnostics;
}

// `classes` is an object of at most the two class names, each a bounded list
// of non-empty glob strings. The globs only ever match relative doc paths, so
// they need no further sanitising.
function validateClasses(raw, path) {
  if (raw === undefined) return [];
  if (!isPlainObject(raw)) return [diagnostic('policy.type', path, `must be an object with any of: ${DOC_CLASSES.join(', ')}, each a list of path globs`)];
  const diagnostics = [];
  for (const [name, globs] of Object.entries(raw)) {
    const classPath = `${path}.${name}`;
    if (!DOC_CLASSES.includes(name)) {
      diagnostics.push(diagnostic('policy.unknown_field', classPath, `is not a doc class; allowed classes: ${DOC_CLASSES.join(', ')}`));
    } else if (!Array.isArray(globs)) {
      diagnostics.push(diagnostic('policy.type', classPath, `must be an array of at most ${MAX_CLASS_GLOBS} path globs`));
    } else if (globs.length > MAX_CLASS_GLOBS) {
      diagnostics.push(diagnostic('policy.too_many', classPath, `must include at most ${MAX_CLASS_GLOBS} globs`));
    } else {
      globs.forEach((glob, index) => {
        if (typeof glob !== 'string' || glob.trim() === '' || glob.length > MAX_CLASS_GLOB_LENGTH || /[\r\n]/.test(glob)) {
          diagnostics.push(diagnostic('policy.type', `${classPath}[${index}]`, `must be a non-empty path glob of at most ${MAX_CLASS_GLOB_LENGTH} characters on one line`));
        }
      });
    }
  }
  return diagnostics;
}

// Effective settings: defaults with the validated section applied. Idempotent.
export function normalizeDocImportConfig(raw) {
  const config = defaultDocImportConfig();
  if (raw === undefined) return config;
  for (const field of ['upkeep', 'mode', 'ai', ...Object.keys(LIMITS)]) {
    if (raw[field] !== undefined) config[field] = raw[field];
  }
  if (raw.heading_hints !== undefined) config.heading_hints = raw.heading_hints.map((hint) => ({ pattern: hint.pattern, type: hint.type }));
  for (const name of DOC_CLASSES) config.classes[name] = [...(raw.classes?.[name] ?? [])];
  if (raw.trusted_sections !== undefined) {
    config.trusted_sections = raw.trusted_sections.map((entry) => ({
      doc: entry.doc,
      ...(entry.heading === undefined ? {} : { heading: entry.heading }),
      ...(entry.stamp === undefined ? {} : { stamp: entry.stamp }),
    }));
  }
  return config;
}
