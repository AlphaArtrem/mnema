// Change-log precedence: an applied change outranks a pending line.
//
// A project's documents say the same thing twice. A live-config table lists a
// setting and how it is meant to be set; a dated change log records what was
// actually done to it. When the two disagree, the change log is right, and the
// pilot proved it the expensive way: its live-config table still read "PENDING
// DEPLOY" for a change its dated change log had recorded DEPLOYED nine days
// earlier, and memory imported the stale table line as the current state
// (Phase 33, the precedence rule).
//
// The rule, project-neutral:
//
//   a dated entry that records a change as applied, deployed, landed, shipped,
//   or released outranks a line elsewhere marked pending, staged, planned, or
//   scheduled - whichever line is newer; and between two applied entries the
//   newer date wins.
//
// It drives which side reconciliation treats as current, what it supersedes
// (reconcile.mjs), and which of two records a reader is shown first
// (projections.mjs). The vocabularies are policy fields
// (`reconcile.applied_words`, `reconcile.pending_words`), because a project
// that writes "rolled out" or "in flight" should not have to rename its
// columns to be understood.
//
// Negated wording is pending, not applied: "is NOT deployed" and "not yet
// applied" are how a document says a change is still waiting, and they carry
// the applied word inside them. Pending is therefore matched first.

export const DEFAULT_APPLIED_WORDS = Object.freeze([
  'applied', 'apply', 'deployed', 'deploy', 'landed', 'shipped', 'released', 'rolled out',
  'live', 'in effect', 'enabled', 'switched on', 'done', 'completed', 'merged', 'retired',
]);

export const DEFAULT_PENDING_WORDS = Object.freeze([
  'pending', 'staged', 'planned', 'scheduled', 'proposed', 'queued', 'awaiting', 'draft',
  'upcoming', 'todo', 'to do', 'not deployed', 'not applied', 'not yet applied',
  'not yet deployed', 'not live', 'yet to be applied', 'yet to be deployed', 'blocked on',
]);

// A phrase list as one word-bounded alternation. The phrases are configuration,
// so they are escaped; a phrase's inner spaces match any run of whitespace, so
// "rolled   out" across a wrapped line still reads.
function phrasePattern(words) {
  const parts = [...new Set(words.map((word) => String(word).trim().toLowerCase()).filter(Boolean))]
    .sort((left, right) => right.length - left.length)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'));
  return parts.length === 0 ? null : new RegExp(`(?:^|[^a-z0-9])(?:${parts.join('|')})(?:[^a-z0-9]|$)`, 'i');
}

// Effective vocabularies, with the defaults when a caller passes none.
export function changeLogVocabulary({ applied_words: applied, pending_words: pending } = {}) {
  return {
    applied: phrasePattern(applied ?? DEFAULT_APPLIED_WORDS),
    pending: phrasePattern(pending ?? DEFAULT_PENDING_WORDS),
  };
}

// Whether a piece of text marks a change as applied or as pending, or neither.
export function changeState(text, config) {
  const value = String(text ?? '');
  if (value === '') return null;
  const { applied, pending } = config?.applied instanceof RegExp ? config : changeLogVocabulary(config);
  if (pending && pending.test(value)) return 'pending';
  if (applied && applied.test(value)) return 'applied';
  return null;
}

// A record's own change state: its statement, and the rows it quotes. The
// quoted row is where a change log keeps the word ("| 2026-09-19 | DEPLOYED |
// ..."), so a fact worded neutrally still reads as the applied entry it came
// from.
export function recordChangeState(record, config) {
  const vocabulary = config?.applied instanceof RegExp ? config : changeLogVocabulary(config);
  const statement = changeState(record?.statement, vocabulary);
  if (statement !== null) return statement;
  for (const entry of record?.evidence ?? []) {
    const quoted = changeState(entry?.quote, vocabulary);
    if (quoted !== null) return quoted;
  }
  return null;
}

// Does `left` record a change as applied where `right` only stages it? That is
// the one case where an older statement outranks a newer one, so it is the
// only thing this answers.
export function appliedOutranksPending(left, right, config) {
  const vocabulary = config?.applied instanceof RegExp ? config : changeLogVocabulary(config);
  return recordChangeState(left, vocabulary) === 'applied' && recordChangeState(right, vocabulary) === 'pending';
}
