// Project memory health report. `buildMemoryReport` is pure: it takes the
// validated ledger and inbox, the normalized policy, a docs-drift result, the
// set of missing evidence files, and a reference time, and returns a
// deterministic report. The renderers turn it into Markdown for stdout and a
// self-contained static HTML page. operations.mjs gathers the inputs.
//
// Sections: growth, stale facts, unresolved candidates, high-risk guards,
// retired or inactive records still referenced, open questions aging, evidence
// gaps, evidence freshness, and compaction candidates, followed by action
// items. Record text is
// untrusted data: Markdown output keeps it on one line, and HTML output
// escapes every value.
import { MEMORY_STATUSES, MEMORY_TYPES } from './schema.mjs';
import { DISPUTE_REPORT_LIMIT, MEMORY_DATA_NOTICE, describeDisputeEras, findDisputedFacts, findDocContradictions, findMemoryConflicts, findStaleMemory, pendingCorrections } from './projections.mjs';
import { isLatestWinsRecord } from './store.mjs';
import { currentAcceptedRecords, sortMemoryRecords } from './search.mjs';
import { analyzeDocsDrift } from './docs-drift.mjs';
import { policyRuleOutcome, recordGuardOutcome } from './guard.mjs';
import { planCompaction } from './compaction.mjs';
import { cliName, storeDirPosix } from './layout.mjs';

export const REPORT_FORMAT = 'mnema.report.v1';
export const REPORT_HTML_FILENAME = 'report.html';

const DAY_MS = 86_400_000;
const HIGH_RISK_OUTCOMES = new Set(['block', 'needs_human']);
const REFERENCE_CATEGORIES = new Set(['inactive_reference', 'retired_script_path']);

function compareText(left, right) {
  return left < right ? -1 : Number(left > right);
}

function isoSeconds(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function ageInDays(timestamp, now) {
  const parsed = Date.parse(timestamp ?? '');
  if (Number.isNaN(parsed)) return null;
  return Math.max(0, Math.floor((now.getTime() - parsed) / DAY_MS));
}

function countBy(records, key, keys) {
  const counts = Object.fromEntries(keys.map((name) => [name, 0]));
  for (const record of records) counts[record[key]] = (counts[record[key]] ?? 0) + 1;
  return counts;
}

function nonZero(counts) {
  return Object.fromEntries(Object.entries(counts).filter(([, count]) => count > 0));
}

function brief(record) {
  return { id: record.id, type: record.type, status: record.status, subject: record.subject };
}

// Records added per month (by created_at), with a running total.
function growthSection(ledger, inbox) {
  const months = new Map();
  for (const record of [...ledger, ...inbox]) {
    const month = String(record.created_at).slice(0, 7);
    if (!months.has(month)) months.set(month, []);
    months.get(month).push(record);
  }
  let cumulative = 0;
  const byMonth = [...months.keys()].sort(compareText).map((month) => {
    const records = months.get(month);
    cumulative += records.length;
    return {
      month,
      added: records.length,
      cumulative,
      by_status: nonZero(countBy(records, 'status', MEMORY_STATUSES)),
      by_type: nonZero(countBy(records, 'type', MEMORY_TYPES)),
    };
  });
  return {
    ledger_records: ledger.length,
    inbox_records: inbox.length,
    by_status: countBy([...ledger, ...inbox], 'status', MEMORY_STATUSES),
    by_type: countBy([...ledger, ...inbox], 'type', MEMORY_TYPES),
    by_month: byMonth,
  };
}

// Staleness is judged on the ledger plus the inbox: an accepted record an
// unreviewed candidate retires or contradicts is stale, and counting only
// fingerprint drift and supersession links is how the pilot's report said
// "No conflicts or stale accepted records" while four records were wrong
// (defect D6).
function staleSection(ledger, inbox) {
  const corpus = [...ledger, ...inbox];
  const corrections = pendingCorrections(corpus);
  return {
    conflicts: findMemoryConflicts(ledger).map((conflict) => ({
      type: conflict.type,
      scope: conflict.scope,
      subject: conflict.subject,
      record_ids: conflict.records.map((record) => record.id),
    })),
    // Two accepted records giving the same quantity different values, which
    // `conflicts` misses because their types and subjects differ (defect D3).
    disputed: findDisputedFacts(ledger).map((dispute) => ({
      label: dispute.label,
      detail: dispute.detail,
      // The day each side is about, so an era mismatch shows in the report.
      eras: dispute.eras ?? [],
      record_ids: dispute.records.map((record) => record.id),
    })),
    // Accepted facts their own source document now contradicts, filed by
    // `mnema reconcile` and still unreviewed.
    contradicted_by_doc: findDocContradictions(corpus).map((item) => ({
      record_id: item.record.id,
      candidate_id: item.candidate.id,
      subject: item.record.subject,
      detail: item.detail,
    })),
    records: findStaleMemory(ledger, corrections).map((record) => ({
      ...brief(record),
      reason: record.superseded_by?.length > 0
        ? 'superseded_link'
        : (record.pending_correction ? 'pending_correction' : 'expired'),
      ...(record.pending_correction ? { corrected_by: record.pending_correction.candidates } : {}),
    })),
  };
}

// Candidates in the inbox and any candidate lines in the ledger, oldest first.
function candidatesSection(ledger, inbox, now, config) {
  const items = [
    ...ledger.filter((record) => record.status === 'candidate').map((record) => ({ record, location: 'ledger' })),
    ...inbox.map((record) => ({ record, location: 'inbox' })),
  ].map(({ record, location }) => {
    const age = ageInDays(record.created_at, now);
    return {
      ...brief(record),
      location,
      created_by: record.created_by,
      created_at: record.created_at,
      review_state: record.review?.state ?? null,
      age_days: age,
      aging: age !== null && age >= config.candidate_age_days,
    };
  });
  return items.sort((left, right) => compareText(left.created_at, right.created_at) || compareText(left.id, right.id));
}

function guardsSection(ledger, policy, policySource) {
  const domains = policy.domains.map((domain) => ({
    name: domain.name,
    outcome: domain.outcome,
    effective_outcome: policyRuleOutcome(domain.outcome, policy),
    reason: domain.reason,
    commands: domain.commands,
    paths: domain.paths,
    tags: domain.tags,
  }));
  const records = [];
  for (const record of sortMemoryRecords(ledger)) {
    const guard = recordGuardOutcome(record, policy);
    if (!guard || !(HIGH_RISK_OUTCOMES.has(guard.outcome) || HIGH_RISK_OUTCOMES.has(guard.configured))) continue;
    records.push({ ...brief(record), rule: guard.rule, configured: guard.configured, outcome: guard.outcome, adjusted: guard.adjusted });
  }
  return {
    mode: policy.mode,
    policy_source: policySource,
    blocked_commands: policy.blocked_commands.map((pattern) => ({ pattern, effective_outcome: policyRuleOutcome('block', policy) })),
    human_only_commands: policy.human_only_commands.map((pattern) => ({ pattern, effective_outcome: 'needs_human' })),
    domains,
    records,
  };
}

// Current accepted records that name a retired script path or an inactive
// record id, found with the docs-drift matcher (each statement is checked as
// a one-line doc). A record's own `supersedes` targets are not findings.
function memoryReferenceFindings(ledger) {
  const current = currentAcceptedRecords(ledger);
  const docs = current.map((record) => ({ path: record.id, contents: String(record.statement).replace(/\r?\n/g, ' ') }));
  const byId = new Map(current.map((record) => [record.id, record]));
  return analyzeDocsDrift(ledger, docs).findings
    .filter((item) => REFERENCE_CATEGORIES.has(item.category))
    .filter((item) => !item.record_ids.every((id) => byId.get(item.path)?.supersedes?.includes(id)))
    .map((item) => ({
      record_id: item.path,
      category: item.category,
      referenced_ids: item.record_ids,
      script_path: item.script_path ?? null,
      reason: item.reason ?? null,
    }));
}

function referencesSection(ledger, drift) {
  return {
    docs_checked: drift.docs,
    docs: drift.findings
      .filter((item) => REFERENCE_CATEGORIES.has(item.category))
      .map((item) => ({
        path: item.path,
        line: item.line,
        category: item.category,
        referenced_ids: item.record_ids,
        script_path: item.script_path ?? null,
        reason: item.reason ?? null,
      })),
    records: memoryReferenceFindings(ledger),
  };
}

function openQuestionsSection(ledger, now, config) {
  return currentAcceptedRecords(ledger)
    .filter((record) => record.type === 'open_question')
    .map((record) => {
      const since = record.valid_from ?? record.created_at;
      const age = ageInDays(since, now);
      return { ...brief(record), since, age_days: age, aging: age !== null && age >= config.open_question_age_days };
    })
    .sort((left, right) => compareText(left.since, right.since) || compareText(left.id, right.id));
}

// Normalizes a file evidence ref to a checkable project path, or null when it
// cannot be checked cheaply and safely (URLs, absolute paths, `..`).
export function evidenceFilePath(ref) {
  const path = String(ref).replace(/#.*$/, '').replace(/:\d+(?:-\d+)?$/, '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (path === '' || path.includes('://') || path.includes('\0') || path.startsWith('/') || /^[A-Za-z]:/.test(path)) return null;
  if (path.split('/').includes('..')) return null;
  return path;
}

// Evidence gaps listed in the Markdown report; the JSON has all of them.
const EVIDENCE_GAP_LIMIT = 50;

// Current accepted records with weak or unverifiable evidence.
function evidenceGapsSection(ledger, missingFiles) {
  const gaps = [];
  for (const record of currentAcceptedRecords(ledger)) {
    const issues = [];
    const missing = record.evidence
      .filter((item) => item.kind === 'file')
      .map((item) => evidenceFilePath(item.ref))
      .filter((path) => path !== null && missingFiles.has(path));
    if (missing.length > 0) issues.push('missing_file');
    // A stage, handoff or attempt is an agent's own note: one conversation
    // entry is all it ever has, so that is not a gap.
    if (!isLatestWinsRecord(record)) {
      if (record.evidence.every((item) => item.kind === 'conversation')) issues.push('conversation_only');
      if (record.confidence === 'low') issues.push('low_confidence');
      if (record.evidence.length === 1) issues.push('single_evidence');
    }
    if (issues.length === 0) continue;
    gaps.push({ ...brief(record), confidence: record.confidence, evidence_count: record.evidence.length, issues, missing_files: [...new Set(missing)].sort(compareText) });
  }
  return gaps;
}

function actionItems(report) {
  const items = [];
  const add = (severity, code, count, message) => {
    if (count > 0) items.push({ severity, code, count, message });
  };
  add('problem', 'conflicts', report.stale.conflicts.length, 'accepted current records disagree about the same subject; supersede one of each pair');
  add('problem', 'disputed_records', report.stale.disputed.length, 'two accepted current records give the same quantity different values; both are served to agents until one is superseded');
  add('problem', 'doc_contradictions', report.stale.contradicted_by_doc.length, 'accepted facts are contradicted by the document they cite; review the reconciliation candidates that label them');
  add('problem', 'stale_records', report.stale.records.length, 'accepted records are expired, superseded, or contradicted by an unreviewed candidate; review or retire them');
  add('problem', 'docs_drift', report.docs_drift.drift_findings, `hand-written docs drift from memory; run ${cliName()} docs drift for details`);
  add('info', 'aging_candidates', report.candidates.filter((item) => item.aging).length, `candidates are ${report.thresholds.candidate_age_days}+ days old; review, merge, or reject them`);
  add('info', 'aging_open_questions', report.open_questions.filter((item) => item.aging).length, `open questions are ${report.thresholds.open_question_age_days}+ days old; answer them or record why they stay open`);
  add('info', 'memory_references', report.retired_references.records.length, 'current records name retired script paths or inactive record ids');
  add('info', 'missing_evidence_files', report.evidence_gaps.filter((item) => item.issues.includes('missing_file')).length, 'accepted records cite files that no longer exist; re-cite or supersede them');
  add('info', 'weak_evidence', report.evidence_gaps.filter((item) => item.issues.includes('conversation_only') || item.issues.includes('low_confidence')).length, 'accepted records rest on conversation-only or low-confidence evidence');
  add('problem', 'possibly_stale', report.freshness.possibly_stale.length, `accepted records may be stale (cited evidence changed after review); run ${cliName()} freshness recheck`);
  add('info', 'compactable_records', report.compaction.eligible_records, `records have been inactive ${report.thresholds.compact_after_days}+ days; run ${cliName()} compact --dry-run`);
  return items;
}

export function reportStatus(items) {
  if (items.some((item) => item.severity === 'problem')) return 'problems';
  return items.length > 0 ? 'attention' : 'healthy';
}

export function buildMemoryReport({
  ledger,
  inbox,
  policy,
  policySource = 'default',
  config,
  drift,
  missingFiles = new Set(),
  checkedFiles = 0,
  freshness = null,
  answeredQuestions = [],
  now,
}) {
  const compaction = planCompaction(ledger, { now, afterDays: config.compact_after_days });
  const report = {
    format: REPORT_FORMAT,
    notice: MEMORY_DATA_NOTICE,
    generated_at: isoSeconds(now),
    thresholds: {
      candidate_age_days: config.candidate_age_days,
      open_question_age_days: config.open_question_age_days,
      compact_after_days: config.compact_after_days,
    },
    growth: growthSection(ledger, inbox),
    stale: staleSection(ledger, inbox),
    candidates: candidatesSection(ledger, inbox, now, config),
    guards: guardsSection(ledger, policy, policySource),
    docs_drift: {
      docs: drift.docs,
      drift: drift.drift,
      drift_findings: drift.findings.filter((item) => item.severity === 'drift').length,
      counts: drift.counts,
    },
    retired_references: referencesSection(ledger, drift),
    open_questions: openQuestionsSection(ledger, now, config),
    // Suggestions only (lexical reasons and semantic scores); nothing is closed.
    possibly_answered_questions: answeredQuestions,
    evidence_gaps: evidenceGapsSection(ledger, missingFiles),
    evidence_files_checked: checkedFiles,
    freshness: freshness ?? { current: 0, possibly_stale: [], escalated: [], unverified: 0, overdue: 0, max_age_days: null, last_check_at: null },
    compaction: {
      after_days: compaction.after_days,
      cutoff: compaction.cutoff,
      eligible_records: compaction.eligible_records,
      groups: compaction.summaries.length,
    },
  };
  report.action_items = actionItems(report);
  report.status = reportStatus(report.action_items);
  return report;
}

// ---------------------------------------------------------------------------
// Markdown

function oneLine(value) {
  return String(value ?? '').replace(/\s*\r?\n\s*/g, ' ');
}

function idList(ids) {
  return ids.map((id) => `\`${id}\``).join(', ');
}

function mdItem(item) {
  return `\`${item.id}\` [${item.type}/${item.status}] ${oneLine(item.subject)}`;
}

const POLICY_SOURCE_LABELS = Object.freeze({
  get file() { return `${storeDirPosix()}/policy.yaml`; },
  empty: 'defaults (policy file has only comments)',
  default: 'defaults (no policy file)',
});

function policyLabel(source) {
  return POLICY_SOURCE_LABELS[source] ?? source;
}

// Lists at most `limit` items and says how many were left out.
function mdSection(lines, title, items, empty, render, limit = Infinity) {
  lines.push(`## ${title}`, '');
  if (items.length === 0) lines.push(empty);
  else lines.push(...items.slice(0, limit).map((item) => `- ${render(item)}`));
  if (items.length > limit) lines.push(`- ${items.length - limit} more not listed; \`--json\` has them all.`);
  lines.push('');
}

function referenceLine(item) {
  const where = item.path ? `${item.path}:${item.line}` : `record \`${item.record_id}\``;
  const target = item.category === 'retired_script_path'
    ? `retired script path ${oneLine(item.script_path)} (${idList(item.referenced_ids)})`
    : `${item.reason} record ${idList(item.referenced_ids)}`;
  return `${where} names ${target}`;
}

export function renderReportMarkdown(report) {
  const lines = ['# Project Memory Health Report', '', report.notice, ''];
  lines.push(`Generated: ${report.generated_at}. Status: ${report.status}.`, '');

  lines.push('## Action Items', '');
  if (report.action_items.length === 0) lines.push('No action items.');
  for (const item of report.action_items) lines.push(`- ${item.severity}: ${item.count} ${item.message} (\`${item.code}\`).`);
  lines.push('');

  const { growth } = report;
  lines.push('## Memory Growth', '');
  lines.push(`Ledger: ${growth.ledger_records} record(s). Inbox: ${growth.inbox_records} candidate(s).`);
  lines.push(`By status: ${Object.entries(nonZero(growth.by_status)).map(([key, count]) => `${key} ${count}`).join(', ') || 'none'}.`);
  lines.push(`By type: ${Object.entries(nonZero(growth.by_type)).map(([key, count]) => `${key} ${count}`).join(', ') || 'none'}.`, '');
  if (growth.by_month.length > 0) {
    lines.push('| Month | Added | Total | Statuses |', '| --- | --- | --- | --- |');
    for (const row of growth.by_month) {
      lines.push(`| ${row.month} | ${row.added} | ${row.cumulative} | ${Object.entries(row.by_status).map(([key, count]) => `${key} ${count}`).join(', ')} |`);
    }
    lines.push('');
  }

  lines.push('## Stale Facts', '');
  if (report.stale.conflicts.length === 0 && report.stale.disputed.length === 0 && report.stale.records.length === 0 && report.stale.contradicted_by_doc.length === 0) lines.push('No conflicts or stale accepted records.');
  for (const conflict of report.stale.conflicts) {
    lines.push(`- conflict ${oneLine(`${conflict.type}/${conflict.scope}/${conflict.subject}`)}: ${idList(conflict.record_ids)}`);
  }
  for (const dispute of report.stale.disputed.slice(0, DISPUTE_REPORT_LIMIT)) lines.push(`- disputed: ${oneLine(dispute.detail)}${describeDisputeEras(dispute.eras)}`);
  if (report.stale.disputed.length > DISPUTE_REPORT_LIMIT) lines.push(`- disputed: ${report.stale.disputed.length - DISPUTE_REPORT_LIMIT} more pair(s) not shown`);
  for (const item of report.stale.contradicted_by_doc.slice(0, DISPUTE_REPORT_LIMIT)) lines.push(`- contradicted by its doc: ${item.record_id} (${oneLine(item.detail)})`);
  if (report.stale.contradicted_by_doc.length > DISPUTE_REPORT_LIMIT) lines.push(`- contradicted by their doc: ${report.stale.contradicted_by_doc.length - DISPUTE_REPORT_LIMIT} more not shown`);
  for (const item of report.stale.records) lines.push(`- stale (${item.reason}): ${mdItem(item)}`);
  lines.push('');

  mdSection(lines, 'Unresolved Candidates', report.candidates, 'No candidates awaiting review.',
    (item) => `${mdItem(item)}, ${item.location}, ${item.age_days} day(s) old${item.aging ? ' (aging)' : ''}`);

  const { guards } = report;
  lines.push('## High-Risk Guards', '');
  lines.push(`Policy: ${policyLabel(guards.policy_source)}, mode ${guards.mode}.`);
  lines.push(`Blocked commands: ${guards.blocked_commands.map((item) => `\`${oneLine(item.pattern)}\` (${item.effective_outcome})`).join(', ') || 'none'}.`);
  lines.push(`Human-only commands: ${guards.human_only_commands.map((item) => `\`${oneLine(item.pattern)}\``).join(', ') || 'none'}.`);
  lines.push(`Domains: ${guards.domains.map((item) => `${item.name} (${item.outcome}${item.effective_outcome === item.outcome ? '' : `, effective ${item.effective_outcome}`})`).join(', ') || 'none'}.`, '');
  if (guards.records.length === 0) lines.push('No accepted records guard with block or needs_human.');
  for (const item of guards.records) {
    const adjusted = item.adjusted ? ` (configured ${item.configured}; ${item.adjusted})` : '';
    lines.push(`- ${item.outcome}${adjusted} via ${item.rule}: ${mdItem(item)}`);
  }
  lines.push('');

  const refs = report.retired_references;
  lines.push('## Retired Or Inactive Records Still Referenced', '');
  lines.push(`Docs checked: ${refs.docs_checked.join(', ') || 'none'}.`, '');
  if (refs.docs.length === 0 && refs.records.length === 0) lines.push('No references found.');
  for (const item of [...refs.docs, ...refs.records]) lines.push(`- ${referenceLine(item)}`);
  lines.push('');

  mdSection(lines, 'Open Questions Aging', report.open_questions, 'No accepted open questions.',
    (item) => `${mdItem(item)}, open ${item.age_days} day(s)${item.aging ? ' (aging)' : ''}`);
  if ((report.possibly_answered_questions ?? []).length > 0) {
    mdSection(lines, 'Possibly Answered Open Questions (suggestions)', report.possibly_answered_questions, '',
      (item) => `\`${item.question_id}\` may be answered by \`${item.answer_id}\` [${item.answer_type}]: ${item.reasons.map(oneLine).join('; ')}`);
  }

  mdSection(lines, 'Evidence Gaps', report.evidence_gaps, 'No evidence gaps in current accepted records.',
    (item) => `${mdItem(item)}: ${item.issues.join(', ')}${item.missing_files.length > 0 ? `; missing ${item.missing_files.map(oneLine).join(', ')}` : ''}`, EVIDENCE_GAP_LIMIT);

  const { freshness } = report;
  lines.push('## Evidence Freshness', '');
  lines.push(`${freshness.possibly_stale.length} of ${freshness.current} current record(s) may be stale (${freshness.escalated.length} escalated to a human). ${freshness.unverified} never verified; ${freshness.overdue} last verified more than ${freshness.max_age_days ?? 'the configured'} days ago. Last check: ${freshness.last_check_at ?? 'never'}.`);
  if (freshness.possibly_stale.length > 0) lines.push('');
  for (const item of freshness.possibly_stale) lines.push(`- possibly stale since ${item.since}: ${mdItem(item)}: ${oneLine(item.reason)}`);
  lines.push('');

  const { compaction } = report;
  lines.push('## Compaction', '');
  lines.push(`${compaction.eligible_records} record(s) in ${compaction.groups} group(s) have been inactive since ${compaction.cutoff} or earlier (${compaction.after_days} days).`, '');

  return `${lines.join('\n').trimEnd()}\n`;
}

// ---------------------------------------------------------------------------
// HTML

const HTML_ESCAPES = Object.freeze({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' });

// Every interpolated value goes through this; record text is untrusted.
export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]);
}

function htmlTable(headers, rows, empty) {
  if (rows.length === 0) return `<p class="empty">${escapeHtml(empty)}</p>`;
  const head = headers.map((header) => `<th scope="col">${escapeHtml(header)}</th>`).join('');
  const body = rows.map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`).join('\n');
  return `<div class="scroll"><table><thead><tr>${head}</tr></thead><tbody>\n${body}\n</tbody></table></div>`;
}

function htmlSection(id, title, body) {
  return `<section aria-labelledby="${id}"><h2 id="${id}">${escapeHtml(title)}</h2>\n${body}\n</section>`;
}

const STYLE = `
:root { --bg: #ffffff; --fg: #1d2330; --muted: #5b6475; --border: #d9dde5; --panel: #f5f7fa; --problem: #a3261b; --info: #245a9e; --ok: #1f7a3f; }
@media (prefers-color-scheme: dark) {
  :root { --bg: #14171d; --fg: #e4e7ec; --muted: #9aa3b2; --border: #2e3440; --panel: #1c2028; --problem: #ff8a7a; --info: #8ab8ff; --ok: #7ad69a; }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 72rem; margin: 0 auto; padding: 24px 16px 48px; }
h1 { font-size: 1.6rem; margin: 0 0 4px; }
h2 { font-size: 1.15rem; margin: 32px 0 8px; padding-bottom: 4px; border-bottom: 1px solid var(--border); }
p { margin: 8px 0; }
.muted, .empty { color: var(--muted); }
.status { display: inline-block; padding: 2px 10px; border-radius: 999px; border: 1px solid currentColor; font-weight: 600; }
.status-healthy { color: var(--ok); } .status-attention { color: var(--info); } .status-problems { color: var(--problem); }
.problem { color: var(--problem); font-weight: 600; } .info { color: var(--info); font-weight: 600; }
ul { padding-left: 20px; }
.scroll { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; margin: 8px 0; font-size: 0.92rem; }
th, td { text-align: left; vertical-align: top; padding: 6px 8px; border-bottom: 1px solid var(--border); overflow-wrap: anywhere; }
th { background: var(--panel); font-weight: 600; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.88em; }
`;

function statusText(record) {
  return `${record.type}/${record.status}`;
}

export function renderReportHtml(report) {
  const items = report.action_items.length === 0
    ? '<p class="empty">No action items.</p>'
    : `<ul>${report.action_items.map((item) => `<li><span class="${item.severity === 'problem' ? 'problem' : 'info'}">${escapeHtml(item.severity)}</span>: ${escapeHtml(`${item.count} ${item.message}`)} (<code>${escapeHtml(item.code)}</code>)</li>`).join('\n')}</ul>`;

  const { growth, guards, compaction } = report;
  const statusCounts = Object.entries(nonZero(growth.by_status)).map(([key, count]) => `${key} ${count}`).join(', ') || 'none';
  const typeCounts = Object.entries(nonZero(growth.by_type)).map(([key, count]) => `${key} ${count}`).join(', ') || 'none';
  const refs = report.retired_references;

  const sections = [
    htmlSection('actions', 'Action items', items),
    htmlSection('growth', 'Memory growth', [
      `<p>Ledger: ${escapeHtml(growth.ledger_records)} record(s). Inbox: ${escapeHtml(growth.inbox_records)} candidate(s).</p>`,
      `<p>By status: ${escapeHtml(statusCounts)}.<br>By type: ${escapeHtml(typeCounts)}.</p>`,
      htmlTable(['Month', 'Added', 'Total', 'Statuses', 'Types'], growth.by_month.map((row) => [
        row.month,
        row.added,
        row.cumulative,
        Object.entries(row.by_status).map(([key, count]) => `${key} ${count}`).join(', '),
        Object.entries(row.by_type).map(([key, count]) => `${key} ${count}`).join(', '),
      ]), 'No records yet.'),
    ].join('\n')),
    htmlSection('stale', 'Stale facts', [
      htmlTable(['Conflict', 'Records'], report.stale.conflicts.map((item) => [`${item.type}/${item.scope}/${item.subject}`, item.record_ids.join(', ')]), 'No conflicting accepted records.'),
      htmlTable(['Disputed quantity', 'As of', 'Records'], report.stale.disputed.map((item) => [item.detail, (item.eras ?? []).map((era) => (era === '' ? 'undated' : era)).join(' / '), item.record_ids.join(', ')]), 'No disputed accepted records.'),
      htmlTable(['Contradicted by its document', 'Review candidate'], report.stale.contradicted_by_doc.map((item) => [`${item.record_id}: ${item.detail}`, item.candidate_id]), 'No accepted fact is contradicted by its own document.'),
      htmlTable(['Record', 'Kind', 'Subject', 'Reason'], report.stale.records.map((item) => [item.id, statusText(item), item.subject, item.reason]), 'No stale accepted records.'),
    ].join('\n')),
    htmlSection('candidates', 'Unresolved candidates', htmlTable(
      ['Record', 'Kind', 'Subject', 'Where', 'Created by', 'Age (days)'],
      report.candidates.map((item) => [item.id, statusText(item), item.subject, item.location, item.created_by, `${item.age_days}${item.aging ? ' (aging)' : ''}`]),
      'No candidates awaiting review.',
    )),
    htmlSection('guards', 'High-risk guards', [
      `<p>Policy: ${escapeHtml(policyLabel(guards.policy_source))}, mode <code>${escapeHtml(guards.mode)}</code>.</p>`,
      htmlTable(['Rule', 'Pattern or domain', 'Configured', 'Effective', 'Reason'], [
        ...guards.blocked_commands.map((item) => ['blocked command', item.pattern, 'block', item.effective_outcome, '']),
        ...guards.human_only_commands.map((item) => ['human-only command', item.pattern, 'needs_human', item.effective_outcome, '']),
        ...guards.domains.map((item) => [`domain ${item.name}`, [...item.commands, ...item.paths, ...item.tags.map((tag) => `tag:${tag}`)].join(', '), item.outcome, item.effective_outcome, item.reason]),
      ], 'No policy command lists or domains.'),
      htmlTable(['Record', 'Kind', 'Subject', 'Rule', 'Configured', 'Effective'],
        guards.records.map((item) => [item.id, statusText(item), item.subject, item.rule, item.configured, item.outcome]),
        'No accepted records guard with block or needs_human.'),
    ].join('\n')),
    htmlSection('references', 'Retired or inactive records still referenced', [
      `<p class="muted">Docs checked: ${escapeHtml(refs.docs_checked.join(', ') || 'none')}.</p>`,
      htmlTable(['Where', 'Category', 'Referenced', 'Script path or reason'], [
        ...refs.docs.map((item) => [`${item.path}:${item.line}`, item.category, item.referenced_ids.join(', '), item.script_path ?? item.reason ?? '']),
        ...refs.records.map((item) => [`record ${item.record_id}`, item.category, item.referenced_ids.join(', '), item.script_path ?? item.reason ?? '']),
      ], 'No references found.'),
    ].join('\n')),
    htmlSection('questions', 'Open questions aging', htmlTable(
      ['Record', 'Subject', 'Open since', 'Age (days)'],
      report.open_questions.map((item) => [item.id, item.subject, item.since, `${item.age_days}${item.aging ? ' (aging)' : ''}`]),
      'No accepted open questions.',
    )),
    htmlSection('evidence', 'Evidence gaps', htmlTable(
      ['Record', 'Kind', 'Subject', 'Issues', 'Missing files'],
      report.evidence_gaps.map((item) => [item.id, statusText(item), item.subject, item.issues.join(', '), item.missing_files.join(', ')]),
      'No evidence gaps in current accepted records.',
    )),
    htmlSection('freshness', 'Evidence freshness', [
      `<p>${escapeHtml(`${report.freshness.possibly_stale.length} of ${report.freshness.current} current record(s) may be stale (${report.freshness.escalated.length} escalated to a human). ${report.freshness.unverified} never verified; ${report.freshness.overdue} due for re-verification. Last check: ${report.freshness.last_check_at ?? 'never'}.`)}</p>`,
      htmlTable(['Record', 'Kind', 'Subject', 'Since', 'Why'],
        report.freshness.possibly_stale.map((item) => [item.id, statusText(item), item.subject, item.since, item.reason]),
        'No possibly stale records.'),
    ].join('\n')),
    htmlSection('compaction', 'Compaction', `<p>${escapeHtml(`${compaction.eligible_records} record(s) in ${compaction.groups} group(s) have been inactive since ${compaction.cutoff} or earlier (${compaction.after_days} days).`)}</p>`),
  ];

  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="color-scheme" content="light dark">',
    '<title>Project Memory Health</title>',
    `<style>${STYLE}</style>`,
    '</head>',
    '<body>',
    '<main>',
    '<h1>Project memory health</h1>',
    `<p>Generated ${escapeHtml(report.generated_at)}. Status: <span class="status status-${escapeHtml(report.status)}">${escapeHtml(report.status)}</span></p>`,
    `<p class="muted">${escapeHtml(report.notice)}</p>`,
    ...sections,
    '</main>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}
