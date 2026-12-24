// Doc importer: turns documentation into typed, line-cited fact candidates.
//
// Default (`doc_import.mode: facts`): for each doc, the deterministic rules
// (doc-rules.mjs) and, when a reviewer provider is available, AI extraction
// (doc-extract-ai.mjs) produce fact drafts; each becomes a candidate whose
// evidence is `file:<start>-<end>` with a verbatim quote of at most 25 words.
// When an AI fact and a rule fact cite overlapping lines (prose with prose,
// commands with commands), the AI fact (better worded) is kept; it takes the
// rule's type when the rule's own wording marks that type ("Always",
// "Never", "only the operator runs"), which the rules detect more reliably. Candidate ids come from type and statement, so a
// re-run, or the same fact in two docs, never adds a duplicate. Within one
// section of one doc, near-identical statements of one type become a single
// candidate that cites all of them (mergeNearDuplicates). A doc whose rule
// facts hit the fact cap is reported as truncated and stays incomplete.
//
// `placeholder` mode is the pre-Phase-20 import: one `artifact` per file that
// only points at the doc. It is kept for projects that want it.
import { createHash } from 'node:crypto';
import { normalizeText } from '../evidence-verify.mjs';
import { docEraDate } from '../era.mjs';
import { extractChunk, buildChunks, sectionHash, UNSUPPORTED_STATEMENT } from '../doc-extract-ai.mjs';
import { summarizeProviders, summarizeUnavailable } from '../ai-health.mjs';
import { trustedEntriesFor } from '../trusted-sections.mjs';
import { isDocPlaceholder, PLACEHOLDER_STATEMENT_PREFIX } from '../doc-placeholder.mjs';
import { sectionLabelAt } from './doc-parse.mjs';
import { extractRuleFacts, phraseType } from './doc-rules.mjs';
import {
  candidateRecord,
  firstUsefulLine,
  isoNow,
  readProjectFile,
  shortQuote,
  stableMemoryId,
  subjectFromQualifiedPath,
} from './common.mjs';

export const DOC_EXTENSIONS = new Set(['.md', '.mdx', '.txt']);
const MAX_EVIDENCE = 3;
// Statements of one type in one section whose word sets overlap this much are
// the same fact said twice.
const NEAR_DUPLICATE_JACCARD = 0.85;
const MAX_DOC_BYTES = 2 * 1024 * 1024;
const COMMAND_TYPES = new Set(['script', 'workflow']);

export function sha256Text(text) {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

// A pre-Phase-20 placeholder record (one artifact per doc file).
export { isDocPlaceholder, PLACEHOLDER_STATEMENT_PREFIX };

// ---------------------------------------------------------------------------
// Placeholder mode

export async function importDocPlaceholders(root, files, { now = new Date() } = {}) {
  const records = [];
  for (const file of files) {
    const quote = firstUsefulLine(await readProjectFile(root, file));
    records.push(candidateRecord({
      id: stableMemoryId('import_doc', [file, quote]),
      type: 'artifact',
      scope: 'file',
      // Path-qualified, so README.md and docs/README.md never collide.
      subject: subjectFromQualifiedPath(file),
      statement: `${PLACEHOLDER_STATEMENT_PREFIX}${file}: ${shortQuote(quote)}.`,
      evidence: [{ kind: 'file', ref: file, quote: shortQuote(quote), observed_at: isoNow(now) }],
      tags: ['imported', 'docs'],
      now,
    }));
  }
  return records;
}

// ---------------------------------------------------------------------------
// Fact mode

// The report field naming a doc's class; absent when no class is configured.
function classTag(className) {
  return className ? { class: className } : {};
}

function overlaps(left, right) {
  return left.start <= right.end && right.start <= left.end;
}

// Commands and prose are deduplicated only against their own kind, so a
// procedure is not lost to a trap stated in one of its steps.
function sameKind(left, right) {
  return COMMAND_TYPES.has(left.type) === COMMAND_TYPES.has(right.type);
}

// A rule type backed by the text's own wording ("Always", "Never", "only the
// operator", "we decided") is more reliable than a model's label: in the live
// eval the model typed "Always run X" as an operator action and a trap as an
// invariant.
function explicitRuleType(rule) {
  return !COMMAND_TYPES.has(rule.type) && phraseType(rule.statement) === rule.type ? rule.type : null;
}

// AI drafts and the rule drafts they do not duplicate. An AI fact that
// overlaps a rule fact of explicit wording takes the rule's type.
function mergeDrafts(aiDrafts, ruleDrafts) {
  const ai = aiDrafts.map((fact) => {
    const rule = ruleDrafts.find((item) => explicitRuleType(item) && sameKind(item, fact) && overlaps(item, fact));
    return rule && rule.type !== fact.type ? { ...fact, type: rule.type } : fact;
  });
  // A live value read from a trusted section is the rule's: an AI fact that
  // overlaps one is dropped, so the value keeps its stamp and its short wording.
  const trusted = ruleDrafts.filter(isTrustedDraft);
  const aiKept = ai.filter((fact) => !trusted.some((rule) => overlaps(rule, fact)));
  const rules = ruleDrafts.filter((rule) => isTrustedDraft(rule) || !aiKept.some((fact) => sameKind(rule, fact) && overlaps(rule, fact)));
  return { ai: aiKept, rules };
}

// A draft read from a trusted section's live value or from a change row after its stamp.
const isTrustedDraft = (draft) => Boolean(draft.trusted_section || draft.trusted_row);

// { carried_facts, touched_facts } for the import report when a stale section has carried or touched values.
function carriedCounts(drafts, info) {
  const own = drafts.filter((draft) => draft.trusted_section === info && info.state === 'stale' && !draft.trusted_row);
  const carried = own.filter((draft) => draft.carried).length;
  const touched = own.filter((draft) => draft.touched_by).length;
  return carried + touched > 0 ? { carried_facts: carried, touched_facts: touched } : {};
}

// { change_row_facts } for the import report when a section has any, else nothing.
function changeRowCount(drafts, info) {
  const count = drafts.filter((draft) => draft.trusted_row?.info === info).length;
  return count > 0 ? { change_row_facts: count } : {};
}

// The version of the deterministic extraction rules (doc-rules.mjs and the
// importers it calls). Raise it when a rules change can find facts in a doc
// that has not changed: every doc recorded at an older version is read again
// once, by rules only. 41: change rows after a stale trusted section's stamp.
// 42: untouched values of a stale trusted section carried forward as current.
// 43: bold-led sentences inside paragraphs.
// 44: undated records citing a stale trusted section get the carry-forward test.
// 45: section entities touch a value only through a field both name (Phase 41.1d).
export const RULES_VERSION = 45;

function wordSet(statement) {
  return new Set(normalizeText(statement).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

function jaccard(left, right) {
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return shared / (left.size + right.size - shared);
}

const citationOf = (draft) => ({ start: draft.start, end: draft.end, quote: draft.quote });

// Folds near-identical drafts of one doc into one: same type, same section,
// word sets with Jaccard >= NEAR_DUPLICATE_JACCARD. The longer statement is
// kept; the others' citations become `also` (so the record cites all of them,
// up to MAX_EVIDENCE entries in all). Returns { drafts, merged } with `merged`
// the number of drafts folded away. Drafts keep their order.
export function mergeNearDuplicates(drafts) {
  const kept = [];
  let merged = 0;
  for (const draft of drafts) {
    const words = wordSet(draft.statement);
    // Each row of a trusted section is its own live value: "Limit A: 5" and
    // "Limit B: 5" are not one fact said twice.
    if (isTrustedDraft(draft)) {
      kept.push({ draft, words });
      continue;
    }
    const index = kept.findIndex((item) => !isTrustedDraft(item.draft) && item.draft.type === draft.type && (item.draft.section ?? '') === (draft.section ?? '') && jaccard(item.words, words) >= NEAR_DUPLICATE_JACCARD);
    if (index < 0) {
      kept.push({ draft, words });
      continue;
    }
    merged += 1;
    const current = kept[index];
    const winner = draft.statement.length > current.draft.statement.length ? draft : current.draft;
    const loser = winner === draft ? current.draft : draft;
    const seen = new Set();
    const also = [...(winner.also ?? []), citationOf(loser), ...(loser.also ?? [])].filter((item) => {
      const key = `${item.start}-${item.end}`;
      if (seen.has(key) || key === `${winner.start}-${winner.end}`) return false;
      seen.add(key);
      return true;
    });
    kept[index] = { draft: { ...winner, also: also.slice(0, MAX_EVIDENCE - 1) }, words: winner === draft ? words : current.words };
  }
  return { drafts: kept.map((item) => item.draft), merged };
}

function factKey(draft, file) {
  const section = draft.trusted_section?.state === 'current' || draft.carried ? draft.trusted_section : draft.trusted_row?.info;
  const row = draft.trusted_row ? `\u0000${draft.trusted_row.day}` : draft.carried ? '\u0000carried' : '';
  const stamp = section ? `\u0000${file}\u0000${section.stamp}\u0000${section.verified_at}${row}` : '';
  return `${draft.type}\u0000${normalizeText(draft.statement).toLowerCase()}${stamp}`;
}

function evidenceRef(file, draft) {
  return draft.start === draft.end ? `${file}:${draft.start}` : `${file}:${draft.start}-${draft.end}`;
}

// One doc fact as an inbox candidate. Exported because the live-state
// reconciliation pass (reconcile-ai.mjs) builds the replacement it extracts
// from a document in exactly this shape: same id rule, tags, and evidence
// ref, so review, retrieval, and the next import all treat it as one fact.
//
// `draft.as_of`, when the lines it cites are dated (see eraFor below), is what
// keeps a fact lifted out of a change-log row or a dated analysis section from
// being served as the present state (era.mjs). `draft.section` is the heading
// path the fact was read under, stored as metadata (doc-parse.mjs).
// `draft.trusted_section` (a live value read from a trusted section,
// doc-rules.mjs) makes the record `trusted` when the section is current.
// `draft.also` lists further citations of the same fact (near-duplicates
// folded into it, mergeNearDuplicates); the record cites them too.
export function docFactRecord(file, draft, now) {
  const tags = ['imported', 'docs', 'doc-fact', draft.method === 'ai' ? 'ai-extract' : 'rule-extract', ...(draft.tags ?? [])];
  // A fact read from a current trusted section carries its stamp (and the id
  // does too: the same value under a new stamp is a new record, so a re-stamp
  // is not swallowed as a duplicate of the record it retires).
  // A change-row draft (change-rows.mjs) is trusted too, with the row's day.
  const live = draft.trusted_section?.state === 'current' ? draft.trusted_section : draft.carried ? draft.trusted_section : draft.trusted_row?.info ?? null;
  const trusted = live ? { doc: file, heading: live.heading, stamp: live.stamp, verified_at: live.verified_at, ...(draft.trusted_row ? { row_day: draft.trusted_row.day } : {}), ...(draft.carried ? { carried: true } : {}) } : null;
  return candidateRecord({
    id: stableMemoryId('import_doc', [draft.type, normalizeText(draft.statement).toLowerCase(), ...(trusted ? [file, trusted.stamp, trusted.verified_at, ...(trusted.row_day ? [trusted.row_day] : []), ...(trusted.carried ? ['carried'] : [])] : [])]),
    type: draft.type,
    scope: COMMAND_TYPES.has(draft.type) ? 'command' : 'project',
    // Never the section heading: that is `section`, metadata (Phase 34.9).
    subject: draft.subject || subjectFromQualifiedPath(file),
    statement: draft.statement,
    evidence: [draft, ...(draft.also ?? [])].slice(0, MAX_EVIDENCE).map((item) => ({ kind: 'file', ref: evidenceRef(file, item), quote: item.quote, observed_at: isoNow(now) })),
    tags: [...new Set(tags)].slice(0, 8),
    confidence: 'medium',
    asOf: draft.as_of ?? '',
    section: draft.section ?? '',
    trusted,
    now,
  });
}

// The era of one draft: the day the document dates the lines it cites, whether
// those lines came from the deterministic rules or from the model. Both kinds
// of draft carry `start` and `end`, so one pass over the parsed lines dates
// every fact of a document (era.mjs docEraDate).
export function eraFor(lines, draft) {
  return docEraDate(lines, { start: draft.start, end: draft.end });
}

// Runs AI extraction over the sections of one doc not yet done, within the
// shared call budget and deadline. Returns the AI part of the coverage entry
// and the verified drafts.
async function extractWithAi(file, parsed, previous, { reviewer, budget, deadline, config, aiState, plan = false }) {
  const allHashes = parsed.sections.map((section) => sectionHash(file, section, parsed.lines));
  const done = new Set((previous?.ai?.sections_done ?? []).filter((hash) => allHashes.includes(hash)));
  const { chunks, empty } = buildChunks(file, parsed.sections, parsed.lines, { done, maxChars: config.max_chunk_chars });
  for (const hash of empty) done.add(hash);
  const ai = { calls: 0, facts: 0, dropped: 0, malformed: 0, failed: 0, skipped_chunks: 0, error: null, drop_reasons: {} };
  const drafts = [];
  let stopped = null;
  // A plan run (`import docs --dry-run`) costs nothing: it reports how many
  // calls a real run would make and returns the rule facts only. Before
  // Phase 24 a dry run built the extractor and called the model for every
  // chunk, then threw the answers away - seven minutes of a paid model for
  // nothing (bug B14).
  if (plan) {
    return {
      drafts,
      ai: {
        state: 'planned',
        sections_total: allHashes.length,
        sections_done: [...done],
        facts: 0,
        dropped: 0,
        malformed: 0,
        calls: 0,
        planned_calls: Math.min(chunks.length, config.max_chunks_per_doc),
        provider: reviewer.provider,
      },
    };
  }
  for (const [index, chunk] of chunks.entries()) {
    if (index >= config.max_chunks_per_doc) {
      stopped = `doc_import.max_chunks_per_doc (${config.max_chunks_per_doc}) reached`;
      break;
    }
    // The provider already said it is unavailable in this run: the rest of
    // the chunks are left undone (not marked done) for a run that can ask.
    if (aiState.unavailable) {
      stopped = `AI provider unavailable until ${aiState.unavailable.until} (${aiState.unavailable.class})`;
      ai.skipped_chunks += chunks.length - index;
      break;
    }
    if (budget.remaining <= 0) {
      stopped = `doc_import.max_ai_calls_per_run (${config.max_ai_calls_per_run}) used up`;
      break;
    }
    if (deadline !== null && Date.now() >= deadline) {
      stopped = 'time budget used up';
      break;
    }
    budget.remaining -= 1;
    ai.calls += 1;
    const callsBefore = reviewer.calls;
    const result = await extractChunk(reviewer, file, parsed.lines, chunk, { deadline, timeoutMs: config.ai_timeout_ms });
    if (!result.ok) {
      ai.error ??= result.error;
      if (result.unavailable) {
        aiState.unavailable ??= summarizeUnavailable(result.unavailable);
        // Whether the call that found the provider unavailable was a real one
        // (it failed) or the gate answering (no call, no budget spent).
        const made = reviewer.calls > callsBefore;
        if (made) ai.failed += 1;
        else {
          ai.calls -= 1;
          budget.remaining += 1;
        }
        stopped = `AI provider unavailable until ${result.unavailable.until} (${result.unavailable.class})`;
        ai.skipped_chunks += chunks.length - index - (made ? 1 : 0);
        break;
      }
      ai.failed += 1;
      continue;
    }
    for (const hash of chunk.sections) done.add(hash);
    ai.facts += result.facts.length;
    ai.dropped += result.dropped.length;
    ai.malformed += result.malformed;
    for (const item of result.dropped) ai.drop_reasons[item.reason] = (ai.drop_reasons[item.reason] ?? 0) + 1;
    ai.model = result.model;
    // The heading path the fact's first cited line sits under, so an AI
    // fact carries `section` exactly as a rule fact does.
    drafts.push(...result.facts.map((fact) => ({ ...fact, method: 'ai', section: sectionLabelAt(parsed.sections, fact.start) })));
  }
  const complete = allHashes.every((hash) => done.has(hash));
  let state = 'partial';
  if (complete) state = 'complete';
  else if (ai.failed > 0 && ai.failed === ai.calls) state = 'failed';
  return {
    drafts,
    ai: {
      state,
      sections_total: allHashes.length,
      sections_done: [...done],
      facts: ai.facts,
      dropped: ai.dropped,
      malformed: ai.malformed,
      calls: ai.calls,
      failed: ai.failed,
      provider: reviewer.provider,
      ...(ai.skipped_chunks > 0 ? { skipped_chunks: ai.skipped_chunks } : {}),
      ...(ai.skipped_chunks > 0 && aiState.unavailable ? { unavailable: aiState.unavailable } : {}),
      ...(ai.model ? { model: ai.model } : {}),
      ...(Object.keys(ai.drop_reasons).length > 0 ? { drop_reasons: ai.drop_reasons } : {}),
      ...(ai.error ? { error: String(ai.error).slice(0, 200) } : {}),
      ...(stopped ? { stopped } : {}),
    },
  };
}

// Extracts fact drafts from `files` without writing anything. Options:
// config (normalized doc_import), reviewer (from createAiReviewer, or null
// for rules only), aiOff (AI turned off on purpose: state `off`), coverage
// (from readDocCoverage), budget ({ remaining } AI calls), deadline, plan
// (count the AI calls a real run would make without making any), classes (a
// path -> 'default' | 'archive' | 'transient' map from doc-scan.mjs; absent
// means no class is configured), now.
// Returns { records, docs, coverage, totals, archive_docs }: `records`
// deduplicated across docs, `docs` one report per file, `coverage` the updated
// entries (fact_ids filled), `totals` the counts for the run, `archive_docs`
// the archive-class paths (selected, never extracted: the hook for the archive
// chunk index). Transient and archive docs add no candidates and no coverage
// entry; what earlier runs recorded for them is left alone.
export async function extractDocFacts(root, files, { config, reviewer = null, aiOff = false, coverage = { docs: {} }, budget = { remaining: 0 }, deadline = null, plan = false, classes = null, now = new Date() }) {
  const started = Date.now();
  const byKey = new Map();
  const docs = [];
  const entries = {};
  const docKeys = new Map();
  // Shared by every doc of the run: set by the first call that finds the
  // provider unavailable, so no later chunk is sent.
  const aiState = { unavailable: null };
  const archiveDocs = [];
  let processed = 0;

  for (const file of files) {
    const docClassName = classes?.[file];
    if (docClassName === 'transient') {
      docs.push({ path: file, class: 'transient', state: 'skipped', reason: 'skipped: transient' });
      continue;
    }
    if (docClassName === 'archive') {
      archiveDocs.push(file);
      docs.push({ path: file, class: 'archive', state: 'skipped', reason: 'archive (indexed, not reviewed)' });
      continue;
    }
    const text = await readProjectFile(root, file);
    if (Buffer.byteLength(text) > MAX_DOC_BYTES) {
      docs.push({ path: file, ...classTag(docClassName), state: 'skipped', reason: `larger than ${MAX_DOC_BYTES} bytes` });
      continue;
    }
    const hash = sha256Text(text);
    const previous = coverage.docs[file];
    const aiWanted = reviewer !== null;
    // A doc cut off at the fact cap is read again even when nothing changed
    // (the cap may have been raised), and so is one the rules read at an older
    // RULES_VERSION (they may now find facts they missed); its candidates have
    // stable ids, so a read that finds the same facts appends nothing, and AI
    // sections already done are never sent again.
    if (previous && previous.sha256 === hash && !previous.rules?.truncated && previous.rules?.version === RULES_VERSION && (previous.complete || (!aiWanted && ['unavailable', 'off'].includes(previous.ai.state)))) {
      docs.push({ path: file, ...classTag(docClassName), state: 'unchanged', facts: previous.fact_ids.length, ai: previous.ai.state });
      continue;
    }
    if (processed >= config.max_docs_per_run) {
      docs.push({ path: file, ...classTag(docClassName), state: 'pending', reason: `doc_import.max_docs_per_run (${config.max_docs_per_run}) reached` });
      continue;
    }
    processed += 1;

    const rules = extractRuleFacts(text, { hints: config.heading_hints, maxFacts: config.max_facts_per_doc, trustedEntries: trustedEntriesFor(file, config.trusted_sections) });
    let aiResult;
    if (aiWanted) aiResult = await extractWithAi(file, rules, previous, { reviewer, budget, deadline, config, aiState, plan });
    else aiResult = { drafts: [], ai: { state: aiOff ? 'off' : 'unavailable', sections_total: rules.sections.length, sections_done: previous?.ai?.sections_done ?? [], facts: 0, dropped: 0, malformed: 0, calls: 0 } };

    const overlapMerged = mergeDrafts(aiResult.drafts, rules.drafts.map((draft) => ({ ...draft, method: 'rules' })));
    const folded = mergeNearDuplicates([...overlapMerged.ai, ...overlapMerged.rules]);
    const merged = { ai: folded.drafts.filter((draft) => draft.method === 'ai'), rules: folded.drafts.filter((draft) => draft.method !== 'ai') };
    // Every draft is dated by the lines it cites before it becomes a record, so
    // a fact from a change-log row or a dated section is stored as a fact about
    // that day rather than about now (era.mjs).
    const dated = (drafts) => drafts.map((draft) => ({ ...draft, as_of: draft.as_of ?? eraFor(rules.lines, draft) }));
    const aiDrafts = dated(merged.ai);
    const ruleDrafts = dated(merged.rules);
    const keys = new Set();
    for (const draft of [...aiDrafts, ...ruleDrafts]) {
      const key = factKey(draft, file);
      keys.add(key);
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, docFactRecord(file, draft, now));
      } else if (existing.evidence.length < MAX_EVIDENCE && !existing.evidence.some((entry) => entry.ref.startsWith(`${file}:`))) {
        existing.evidence.push(docFactRecord(file, draft, now).evidence[0]);
      }
    }
    docKeys.set(file, keys);
    const trustedReport = rules.trusted.map((info) => ({
      heading: info.heading,
      state: info.state,
      stamp: info.stamp,
      facts: [...aiDrafts, ...ruleDrafts].filter((draft) => draft.trusted_section === info).length,
      ...changeRowCount(ruleDrafts, info),
      ...carriedCounts(ruleDrafts, info),
    }));
    entries[file] = {
      sha256: hash,
      lines: rules.lines.length,
      rules: { version: RULES_VERSION, facts: rules.drafts.length, ...(rules.truncated ? { truncated: rules.truncated } : {}) },
      ai: aiResult.ai,
      fact_ids: [],
      // A truncated doc has facts the rules did not read: not complete.
      complete: !rules.truncated && (aiResult.ai.state === 'complete' || aiResult.ai.state === 'off'),
      ...(aiResult.ai.state === 'planned' ? { planned: true } : {}),
      updated_at: isoNow(now),
    };
    docs.push({
      path: file,
      ...classTag(docClassName),
      state: 'extracted',
      facts: keys.size,
      rule_facts: ruleDrafts.length,
      ai: aiResult.ai,
      ...(rules.truncated ? { truncated: rules.truncated } : {}),
      ...(folded.merged > 0 ? { near_duplicates_merged: folded.merged } : {}),
      ...(trustedReport.length > 0 ? { trusted_sections: trustedReport } : {}),
    });
  }

  const records = [...byKey.values()];
  for (const [file, keys] of docKeys) {
    entries[file].fact_ids = [...keys].map((key) => byKey.get(key).id);
  }
  const extracted = docs.filter((doc) => doc.state === 'extracted');
  const totals = {
    docs: files.length,
    ...(classes ? { skipped_transient: docs.filter((doc) => doc.class === 'transient').length, archive_docs: archiveDocs.length } : {}),
    extracted: extracted.length,
    unchanged: docs.filter((doc) => doc.state === 'unchanged').length,
    pending: docs.filter((doc) => doc.state === 'pending').length,
    ai_incomplete: extracted.filter((doc) => ['partial', 'failed'].includes(entries[doc.path].ai.state)).length,
    facts: records.length,
    rule_facts: extracted.reduce((sum, doc) => sum + doc.rule_facts, 0),
    truncated_docs: extracted.filter((doc) => doc.truncated).length,
    near_duplicates_merged: extracted.reduce((sum, doc) => sum + (doc.near_duplicates_merged ?? 0), 0),
    ai_facts: extracted.reduce((sum, doc) => sum + doc.ai.facts, 0),
    ai_calls: extracted.reduce((sum, doc) => sum + doc.ai.calls, 0),
    ai_failed_calls: extracted.reduce((sum, doc) => sum + (doc.ai.failed ?? 0), 0),
    ai_dropped: extracted.reduce((sum, doc) => sum + doc.ai.dropped, 0),
    // The share of the drops that were a faithful quote under an unfaithful
    // statement, which is the one class no downstream check can see.
    ai_unsupported: extracted.reduce((sum, doc) => sum + (doc.ai.drop_reasons?.[UNSUPPORTED_STATEMENT] ?? 0), 0),
    ai_malformed: extracted.reduce((sum, doc) => sum + doc.ai.malformed, 0),
    ai_planned_calls: extracted.reduce((sum, doc) => sum + (doc.ai.planned_calls ?? 0), 0),
    // The provider calls that failed this run, by class, and the chunks left
    // undone because it stopped being asked (ai-health.mjs).
    ai_failures: reviewer?.failures ?? {},
    ...(reviewer ? summarizeProviders(reviewer) : {}),
    ai_skipped_chunks: extracted.reduce((sum, doc) => sum + (doc.ai.skipped_chunks ?? 0), 0),
    ...(aiState.unavailable ? { ai_unavailable: aiState.unavailable } : {}),
    elapsed_ms: Date.now() - started,
  };
  return { records, docs, coverage: { docs: { ...coverage.docs, ...entries } }, entries, totals, archive_docs: archiveDocs };
}
