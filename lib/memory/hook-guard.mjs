// What the pre-tool-use hook says about a guard result (Phase 37). The CLI and
// MCP guard keep their full output; the hook speaks only when it is specific,
// once per session, and briefly:
//
// - Once per session: a warn or needs_review finding already shown in the
//   session is dropped (`guard_seen` in hook-state.mjs): a record finding by
//   its record id, a policy finding by its rule and pattern or domain. block
//   and needs_human findings are never dropped, because they gate the action.
// - Warn-only mode (the default): a semantic-only finding is shown only when it
//   is strong, at least GUARD_STRONG_MARGIN above guard_threshold. Path and
//   pattern findings are specific by construction (guard.mjs).
// - Brief: at most HOOK_GUARD_LIMITS.findings findings and
//   HOOK_GUARD_LIMITS.chars characters, most severe first; the rest become one
//   "+N more" line. Findings left out are not marked seen, so they show on a
//   later call.
import { outcomeSeverity, RULE_LABELS } from './guard.mjs';
import { cliName } from './layout.mjs';

export const HOOK_GUARD_LIMITS = Object.freeze({ findings: 3, chars: 600, seen: 500 });

const GATING = new Set(['block', 'needs_human']);
const SEMANTIC_RULE = 'semantic.similar_record';

export function isGatingOutcome(outcome) {
  return GATING.has(outcome);
}

// What a finding is remembered by: its record ids, or for a policy finding
// (no record) its rule and the pattern or domain behind it.
export function findingKeys(finding) {
  if (finding.record_ids.length > 0) return finding.record_ids;
  return [`${finding.rule}:${finding.pattern ?? finding.domain ?? ''}`];
}

// The keys already shown in a session entry.
export function guardSeenSet(entry) {
  return new Set(Array.isArray(entry?.guard_seen) ? entry.guard_seen.filter((id) => typeof id === 'string') : []);
}

// The keys to remember after showing `findings`: findings that may be
// suppressed later. Gating findings are always shown, so not recorded.
export function suppressibleKeys(findings) {
  return [...new Set(findings.filter((finding) => !isGatingOutcome(finding.outcome)).flatMap(findingKeys))];
}

// Adds `keys` to a session entry's seen list, keeping the newest
// HOOK_GUARD_LIMITS.seen. Returns null when nothing is new.
export function withGuardSeen(entry, keys) {
  const current = Array.isArray(entry?.guard_seen) ? entry.guard_seen : [];
  const fresh = keys.filter((key) => !current.includes(key));
  if (fresh.length === 0) return null;
  return { ...(entry ?? {}), guard_seen: [...current, ...fresh].slice(-HOOK_GUARD_LIMITS.seen) };
}

// The findings the hook reports, most severe first. `seen` is the session's
// shown keys; `mode` is the policy mode.
export function selectHookFindings(result, { seen = new Set(), mode = result.mode } = {}) {
  return result.findings
    .filter((finding) => {
      if (isGatingOutcome(finding.outcome)) return true;
      if (finding.rule === SEMANTIC_RULE && mode === 'warn-only' && finding.strong !== true) return false;
      return !findingKeys(finding).every((key) => seen.has(key));
    })
    .sort((left, right) => outcomeSeverity(right.outcome) - outcomeSeverity(left.outcome));
}

function oneLine(text, limit) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
}

// The built-in `local` provider compares words and word parts. It knows no
// synonyms, so its matches are not called similar in meaning.
export function similarityPhrase(provider) {
  return provider === 'local' ? 'shares words with' : 'is semantically similar to';
}

// One line for a finding: the record's label and id, what matched, then what the
// record says, last because the line is cut at its end; policy findings use
// their own message.
function summarize(finding, byId) {
  const record = byId.get(finding.record_ids[0]);
  if (!record) return finding.message;
  if (finding.rule === SEMANTIC_RULE) {
    return `${RULE_LABELS[record.type] ?? record.type} \`${record.id}\` ${similarityPhrase(finding.provider)} this action (cosine ${finding.score}): ${record.statement}`;
  }
  const label = RULE_LABELS[finding.rule.replace(/^record\./, '')] ?? finding.rule;
  const targets = [...new Set(finding.matched.map((match) => match.target))].join(', ');
  return `${label} \`${record.id}\` matches ${targets}: ${record.statement}`;
}

// The hook text for already-selected findings: `lead`, up to
// HOOK_GUARD_LIMITS.findings lines, and a "+N more" line, within
// HOOK_GUARD_LIMITS.chars. Returns { text, shown } where `shown` are the
// findings that got a line.
export function renderHookFindings(findings, records, lead) {
  const byId = new Map(records.map((record) => [record.id, record]));
  const shown = findings.slice(0, HOOK_GUARD_LIMITS.findings);
  const more = findings.length - shown.length;
  const tail = more > 0 ? `+${more} more (run ${cliName()} guard to list them all)` : '';
  // Characters left for the finding lines after the lead, the tail, and newlines.
  const room = HOOK_GUARD_LIMITS.chars - lead.length - (tail ? tail.length + 1 : 0) - shown.length;
  const each = Math.max(40, Math.floor(room / Math.max(shown.length, 1)));
  const lines = shown.map((finding) => oneLine(`- ${finding.outcome}: ${summarize(finding, byId)}`, each));
  return { text: [lead, ...lines, ...(tail ? [tail] : [])].join('\n'), shown };
}
