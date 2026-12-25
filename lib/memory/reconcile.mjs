// Doc reconciliation: `mnema reconcile [--doc <path>] [--dry-run]`, and
// the last step of `mnema import docs` (so upkeep's doc-import step runs
// it too).
//
// Freshness answers "do the lines this record cites still say what they said".
// That is not the same question as "does the document still say this". A doc
// edited so a value moves to a DIFFERENT line leaves the old record's own
// citation verbatim and correct, and the old value goes on being served as
// current with nothing marking it: on the pilot memory held a startup guard
// floor of 4.75 SOL and landing arms split three ways days after the document
// said 4.45 and one arm, and `freshness check` reported all 2,114 records
// fresh, because every one of those citations was still there (Phase 29
// defect D1).
//
// So, for each document, this compares the accepted facts that cite it with
// what the document says NOW:
//
//   quote gone       the record's quote is nowhere in the document any more
//                    (the Phase 24 re-anchor search, so a moved quote is not a
//                    missing one)
//   value contradicted  a current fact of the document gives a different value
//                    for the same labelled quantity, about the same subject
//                    (value-claims.mjs) and the same day (era.mjs)
//   doc moved on     the document dates a later line about the same
//                    configuration key, and the record claims to be current
//                    with no day of its own
//
// Two of Phase 33's rules live here, both from the pilot's nine false disputes.
// A fact the document DATES - a change-log row, a dated section - is about that
// day (era.mjs), so a later row does not contradict it and neither does a
// reading taken two days earlier; the day is served in front of the statement
// instead. And an entry that records a change as APPLIED outranks a line
// elsewhere marked PENDING, whichever is newer (change-log.mjs), which is the
// one case where an older statement supersedes a newer one.
//
// "What the document says now" is the set of facts extracted from its current
// content, which doc-coverage.json lists per doc. Those include the facts this
// very run extracted, because `import docs` appends candidates before it
// reconciles: the Phase 29 ordering left a re-import unable to see its own
// replacement and the whole class invisible.
//
// What it then does, and what it never does:
//
//   supersede  the machine is sure: the record was accepted by the automatic
//              reviewer, and exactly one current fact of the document replaces
//              it. A `retired` tombstone (reviewer `auto`) citing BOTH the old
//              and the new evidence is appended, and the record gets the
//              supersession backlink - the same auditable path the freshness
//              recheck uses.
//   retire     the same, for a quote the document no longer contains at all
//              and nothing to replace it with.
//   dispute    everything else, including every record a human or an agent
//              reviewed: an unreviewed `supersession` candidate naming the
//              record in `supersedes`, tagged `doc-reconciled`. That is what
//              puts the PENDING CORRECTION label on the record in boot,
//              search, tool lookup, guard output and projections, keeps it out
//              of the briefing, and counts it in `doctor` - without a machine
//              ever overruling a human's review.
//
// Nothing is ever silently kept on both sides, and nothing is deleted.
//
// The three checks above are lexical, and Phase 30 measured what happens when
// the comparator is loosened to reach the cross-document case: 3 of 5
// automatic retirements were then wrong. So the cross-document case is asked
// in language instead, by the live-state pass (reconcile-ai.mjs), which runs
// after these checks when `reconcile.ai` is `auto` and a provider is
// available. It changes memory only on a verbatim quote a machine verified,
// and it records the coverage gaps that let boot and search say memory has
// nothing on a topic.
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { createAiReviewer } from './ai-reviewer.mjs';
import { describeProviderSwitch } from './ai-health.mjs';
import { normalizeAutoReviewConfig } from './auto-review-config.mjs';
import { loadPolicy } from './policy.mjs';
import { normalizeReconcileConfig } from './reconcile-config.mjs';
import { emptyLiveState, runLiveStatePass } from './reconcile-ai.mjs';
import { readReconcileState, writeReconcileState } from './reconcile-state.mjs';
import { fileLines, normalizeText, parseFileRef, readRootFile } from './evidence-verify.mjs';
import { isAutoRetirable } from './freshness.mjs';
import { candidateRecord, isoNow, shortQuote, stableMemoryId } from './importers/common.mjs';
import { readDocCoverage, writeDocCoverage } from './doc-coverage.mjs';
import { isDocPlaceholder } from './doc-placeholder.mjs';
import { appendImportCandidates } from './operations.mjs';
import { DOC_RECONCILE_TAG, claimsToBeCurrent, isDocMetaFact } from './projections.mjs';
import { locateQuoteLines } from './reanchor.mjs';
import { projectReviewQueue, retireAcceptedRecord } from './review.mjs';
import { currentAcceptedRecords } from './search.mjs';
import { readMemoryCorpus } from './store.mjs';
import { appliedOutranksPending, changeLogVocabulary } from './change-log.mjs';
import { citedEraDate, recordEra } from './era.mjs';
import {
  addedValues,
  CLAIM_LIMITS,
  configKeys,
  contentWords,
  differentTools,
  numericDisagreements,
  quantityClaims,
  sameLeadSubject,
  sharedConfigKeys,
  sharedFocus,
  sharedHeadingLength,
  SIBLING_HEADING_WORDS,
  statementOverlap,
  subjectTerms,
  subjectWords,
} from './value-claims.mjs';
import { cliName } from './layout.mjs';

export const RECONCILE_LIMITS = Object.freeze({
  // Documents one run reconciles, newest coverage entry first.
  maxDocs: 100,
  // Accepted records checked against one document.
  maxRecordsPerDoc: 500,
  // Current facts of one document compared against one record.
  maxDocFacts: 500,
  // Lines scanned for "the document dates a later line about this key".
  maxLines: 20_000,
});

const ISO_DATE = /\d{4}-\d{2}-\d{2}/g;

function failure(diagnostics) {
  return { ok: false, diagnostics };
}

function oneLine(text, limit = 160) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > limit ? `${value.slice(0, limit - 3).trimEnd()}...` : value;
}

// ---------------------------------------------------------------------------
// Reading the ledger's view of one document

export function evidenceDocPath(ref) {
  const parsed = parseFileRef(ref);
  return parsed ? parsed.path : null;
}

// File evidence entries of `record` that cite `path`, with their line range.
function citations(record, path) {
  const found = [];
  for (const [index, entry] of (record.evidence ?? []).entries()) {
    if (entry.kind !== 'file' && entry.kind !== 'test') continue;
    const parsed = parseFileRef(entry.ref);
    if (!parsed || parsed.path !== path) continue;
    found.push({ index, entry, start: parsed.start, end: parsed.end });
  }
  return found;
}

// The newest day a record is about: its statement, its quotes, and the lines
// those quotes sit on today. `valid_from` is deliberately left out - it is when
// the importer read the file, which is the same day for every fact of one run
// and says nothing about when the fact was true.
function factDay(record, context = '') {
  let newest = '';
  const consider = (value) => {
    for (const match of String(value ?? '').matchAll(ISO_DATE)) if (match[0] > newest) newest = match[0];
  };
  consider(record.statement);
  for (const entry of record.evidence ?? []) consider(entry.quote);
  consider(context);
  return newest;
}

// Where this record's quotes sit in the document NOW: [{ start, end, found }]
// per line-anchored citation, located by the Phase 24 re-anchor search so a
// quote that moved is followed rather than lost. Stored refs go stale the
// moment a document is edited above them, so every check below reads the
// located lines, never the cited ones.
function locateCitations(record, path, lines) {
  return citations(record, path)
    .filter((item) => item.start !== null && typeof item.entry.quote === 'string' && item.entry.quote.trim() !== '')
    .map((item) => {
      const found = locateQuoteLines(lines, item.entry.quote, item.start);
      return { ...item, found, start: found?.start ?? item.start, end: found?.end ?? item.end };
    });
}

function citedText(located, lines) {
  return located.filter((item) => item.found).map((item) => lines.slice(item.start - 1, item.end).join('\n')).join('\n');
}

// ---------------------------------------------------------------------------
// The three checks (pure: text in, findings out)

// Is the record's quote still somewhere in the document? A quote that moved is
// not a quote that is gone, so this is the re-anchor search, not a line check.
// Only a line-anchored citation quotes the document. A record that cites a
// whole file carries a quote the importer wrote about it ("referenced by
// scripts/retire-wallet.sh"), which was never the document's own words and
// whose absence says nothing.
function quoteIsGone(located) {
  if (located.length === 0) return null;
  const missing = located.filter((item) => item.found === null);
  if (missing.length === 0 || missing.length < located.length) return null;
  return {
    kind: 'quote_gone',
    detail: `the document no longer contains the quoted text "${oneLine(missing[0].entry.quote, 80)}"`,
  };
}

// Same subject? The dispute detector's test: the same configuration key, or
// subjects that name the same thing, and then most of the same statement words.
// A looser test was tried against the pilot's real store and it read two
// measurements from two different studies in one analysis document as a
// contradiction - the cost of a false contradiction is a good fact struck out
// of the briefing, so this keeps the false-positive discipline of Phase 28 and
// adds Phase 33's: a shared number word is not a shared subject, and two
// records about two eras are both true (value-claims.mjs sharedFocus,
// findDocContradictions).
//
// One pair needs no word overlap at all: the same key written as code, where
// one side records the change as applied and the other only stages it. A
// live-config table row and the dated change-log row that superseded it are
// worded nothing alike, and comparing exactly those two is what the precedence
// rule is for. Outside that pair a shared key is not enough - a key beside its
// value is quoted by every record that mentions the setting.
function aboutTheSameThing(left, right, changeLog) {
  if (differentTools(left.record, right.record)) return false;
  if (sharedConfigKeys(left.record, right.record).length > 0
    && (appliedOutranksPending(left.record, right.record, changeLog) || appliedOutranksPending(right.record, left.record, changeLog))) {
    return true;
  }
  if (sharedHeadingLength(left.heading, right.heading) >= SIBLING_HEADING_WORDS) return false;
  if (!sameLeadSubject(left.heading, right.heading)) return false;
  return sharedFocus(left.record, right.record)
    && statementOverlap(left.words, right.words) >= CLAIM_LIMITS.minStatementOverlap;
}

function prepare(record, { window = CLAIM_LIMITS.labelWindow } = {}) {
  return {
    record,
    terms: subjectTerms(record),
    heading: subjectWords(record),
    words: contentWords(record.statement),
    claims: quantityClaims(record.statement, { window }),
  };
}

// A current fact of the document that gives a different value for one of the
// record's own labelled quantities. `hard` disagreements (neither side mentions
// the other's number) are what may retire a record on their own; a `soft` one
// is the document restating the old number beside the new ("= 4.45 SOL (4.75
// while both wallets were on)"), which contradicts nobody in words and
// supersedes the old fact all the same.
function valueContradiction(target, candidates, { era = '', changeLog } = {}) {
  const hard = [];
  const soft = [];
  for (const other of candidates) {
    if (other.record.id === target.record.id) continue;
    // Only a fact about NOW may correct another, or one about the same day as
    // this record (a dated row whose own value was edited). A fact about some
    // other day contradicts nothing: two dated reads of one thing, or a dated
    // diagnosis beside a current setting, are both true, and four of the
    // pilot's nine false disputes were exactly that (Phase 33 finding b).
    // `era` is the day the document gives this record; the other side's day is
    // read from the record itself (era.mjs recordEra: its stored `as_of`, or
    // the day its subject or quoted row names).
    //
    // The one exception is the precedence rule: a dated entry that records a
    // change as APPLIED where this record only stages it is the one era fact
    // that does correct today's line, because the change log is what actually
    // happened (change-log.mjs).
    const otherEra = recordEra(other.record);
    if (otherEra !== '' && otherEra !== era && !appliedOutranksPending(other.record, target.record, changeLog)) continue;
    if (!aboutTheSameThing(target, other, changeLog)) continue;
    const clashes = numericDisagreements(target.claims, other.claims);
    if (clashes.length > 0) {
      hard.push({ other, clashes });
      continue;
    }
    const added = addedValues(target.claims, other.claims);
    if (added.length > 0) soft.push({ other, clashes: added });
  }
  return { hard, soft };
}

function describeClash(clash, oldId, newId) {
  return `${clash.label} is ${clash.left.join('/')} in \`${oldId}\` and ${clash.right.join('/')} in \`${newId}\``;
}

// The document dates a later line about the same key. Changelogs, era tables,
// and dated runbook rows all say what changed and when; a fact taken from an
// older row of one of them and worded as the current state ("orders now split
// a third each") is exactly what the document has moved past. Whether a
// record claims to be current is projections.mjs claimsToBeCurrent, shared
// with the live-state pass.
//
// A fact the document itself dates is NOT such a fact, however present-tense
// its wording (`era`, from era.mjs): it is served with its day in front of it,
// so nothing has to be disputed for a reader to see that a later row exists.
// Four of the pilot's nine false disputes were dated rows of one era table
// being corrected by later rows of the same table (Phase 33 finding b).
function docMovedOn(record, path, lines, located, day, era) {
  if (era !== '') return null;
  if (!claimsToBeCurrent(record)) return null;
  if (day === '') return null;
  const keys = configKeys(record);
  if (keys.length === 0) return null;
  const inCitation = (number) => located.some((item) => number >= item.start && number <= item.end);
  let best = null;
  const limit = Math.min(lines.length, RECONCILE_LIMITS.maxLines);
  for (let index = 0; index < limit; index += 1) {
    const line = lines[index];
    if (!/\d{4}-\d{2}-\d{2}/.test(line)) continue;
    if (inCitation(index + 1)) continue;
    const lower = line.toLowerCase();
    const key = keys.find((item) => lower.includes(item));
    if (!key) continue;
    let newest = '';
    for (const match of line.matchAll(ISO_DATE)) if (match[0] > newest) newest = match[0];
    if (newest <= day) continue;
    if (best === null || newest > best.day) best = { day: newest, line: index + 1, key, text: line };
  }
  if (best === null) return null;
  return {
    kind: 'doc_moved_on',
    detail: `\`${path}\` line ${best.line} is dated ${best.day} and is about \`${best.key}\`, later than the ${day} this record states as current`,
    newer: { ref: `${path}:${best.line}`, quote: shortQuote(best.text) },
  };
}

// Every finding for one document. `citing` are the current accepted records
// that cite it; `facts` are the records extracted from its current content.
// `changeLog` is the project's applied/pending vocabulary (change-log.mjs).
export function findDocContradictions(path, lines, citing, facts, { changeLog } = {}) {
  const vocabulary = changeLog ?? changeLogVocabulary();
  const prepared = facts.slice(0, RECONCILE_LIMITS.maxDocFacts)
    .filter((record) => !isDocPlaceholder(record) && !isDocMetaFact(record) && /\d/.test(String(record.statement ?? '')))
    .map((record) => prepare(record, { window: CLAIM_LIMITS.labelWindowWide }));
  const findings = [];
  for (const record of citing.slice(0, RECONCILE_LIMITS.maxRecordsPerDoc)) {
    if (isDocPlaceholder(record) || isDocMetaFact(record)) continue;
    const located = locateCitations(record, path, lines);
    const gone = quoteIsGone(located);
    if (gone) {
      findings.push({ record, doc: path, ...gone, replacements: [] });
      continue;
    }
    const day = factDay(record, citedText(located, lines));
    // The day this record is ABOUT, if the document dates it: its own `as_of`,
    // or the dated row, dated heading, or "written <date>" note its citation
    // sits in (era.mjs). Records imported before Phase 33 carry no `as_of`, so
    // the citation is read for them and they are protected without a
    // re-import.
    const era = recordEra(record) || citedEraDate(lines, located.filter((item) => item.found));
    if (/\d/.test(String(record.statement ?? ''))) {
      const target = prepare(record, { window: CLAIM_LIMITS.labelWindowWide });
      // Only a fact that can be NEWER than this one may correct it: one the
      // document's current content produced and review has not seen, an
      // accepted fact about a later day, or - whatever the dates say - a dated
      // entry that records as applied what this record only stages
      // (change-log.mjs). Two accepted facts of the same age that disagree are
      // a dispute between peers, which findDisputedFacts labels; calling
      // either one superseded would be a coin toss, and on the pilot it
      // retired both sides of the same pair.
      const newer = prepared.filter((item) => item.record.status === 'candidate'
        || factDay(item.record) > day
        || appliedOutranksPending(item.record, record, vocabulary));
      const { hard, soft } = valueContradiction(target, newer, { era, changeLog: vocabulary });
      const chosen = hard.length > 0 ? hard : soft;
      if (chosen.length > 0) {
        const replacements = chosen.map((item) => item.other.record);
        const applied = replacements.some((replacement) => appliedOutranksPending(replacement, record, vocabulary));
        findings.push({
          record,
          doc: path,
          kind: 'value_contradicted',
          certain: hard.length > 0 || applied,
          applied_precedence: applied,
          detail: `\`${path}\` now states ${chosen.slice(0, 2).map((item) => describeClash(item.clashes[0], record.id, item.other.record.id)).join('; ')}${applied ? ', and records that change as applied where this record has it pending' : ''}`,
          replacements,
        });
        continue;
      }
    }
    const moved = docMovedOn(record, path, lines, located, day, era);
    if (moved) findings.push({ record, doc: path, ...moved, replacements: [] });
  }
  return findings;
}

// ---------------------------------------------------------------------------
// What to do with a finding

// A record the automatic reviewer accepted may be retired automatically; one a
// human or an agent reviewed is only ever disputed, so automation never undoes
// a person's decision (the freshness recheck's rule, isAutoRetirable).
//
// Superseding one fact by another writes the ledger, so it asks for more than
// the label does: the replacement must state the SAME SUBJECT, word for word
// after normalisation. Against the pilot's real store, a numeric
// disagreement about a related subject was right about the subject and wrong
// about the fact three times out of five - a rent residue in SOL against a
// rent sweep in minutes, a 0.02 ticket row against the 0.20 row of the same
// table, one wallet's replay against another's. Each would have retired a good
// record. With the same subject required, a machine writes only what a
// re-import of one changed value produces, and everything else is labelled and
// left for a reviewer.
function sameSubject(left, right) {
  return normalizeText(left.subject ?? '').toLowerCase() === normalizeText(right.subject ?? '').toLowerCase()
    && left.scope === right.scope;
}

export function decideFinding(finding) {
  const auto = isAutoRetirable(finding.record);
  if (finding.kind === 'quote_gone') {
    return auto ? { action: 'retire', reason: finding.detail } : { action: 'dispute', reason: finding.detail };
  }
  const replacement = finding.replacements?.length === 1 ? finding.replacements[0] : null;
  // The same subject word for word, or - as strong and not a matter of wording
  // - the same configuration key where one side records the change as applied
  // and this record only stages it (change-log.mjs). A live-config table row
  // and the change-log row that superseded it never share a subject line.
  const sameThing = replacement !== null
    && (sameSubject(finding.record, replacement) || finding.applied_precedence === true);
  if (finding.kind === 'value_contradicted' && auto && finding.certain && sameThing) {
    return { action: 'supersede', reason: finding.detail, replacement };
  }
  return { action: 'dispute', reason: finding.detail };
}

function reconcileEvidence(record, finding, at) {
  const evidence = (record.evidence ?? []).slice(0, 2).map((entry) => ({
    kind: entry.kind,
    ref: entry.ref,
    ...(entry.quote ? { quote: entry.quote } : {}),
    observed_at: at,
  }));
  const replacement = finding.replacements?.[0];
  const newer = replacement?.evidence?.[0] ?? finding.newer;
  if (newer) {
    evidence.push({
      kind: newer.kind ?? 'file',
      ref: newer.ref,
      ...(newer.quote ? { quote: newer.quote } : {}),
      observed_at: at,
    });
  }
  return evidence;
}

const RETIRABLE_TYPES = new Set(['script', 'workflow']);

// The `retired` tombstone for a record its own document contradicts. Same
// shape as the freshness recheck's (freshness.mjs buildRetirement), so one
// audit path covers both.
export function buildReconcileTombstone(record, finding, decision, now) {
  const at = isoNow(now);
  const replacement = decision.replacement;
  const statement = replacement
    ? `Retired by doc reconciliation: ${decision.reason}, so ${record.id} no longer holds; \`${replacement.id}\` states what \`${finding.doc}\` says now. Previously: ${record.statement}`
    : `Retired by doc reconciliation: ${decision.reason}, so ${record.id} no longer holds. Previously: ${record.statement}`;
  return {
    schema_version: record.schema_version,
    id: stableMemoryId('doc_reconcile', [record.id, finding.doc, decision.reason]),
    type: RETIRABLE_TYPES.has(record.type) ? record.type : 'supersession',
    scope: record.scope,
    subject: record.subject,
    statement: oneLine(statement, 900),
    status: 'retired',
    valid_from: at,
    valid_until: null,
    supersedes: [record.id],
    superseded_by: [],
    evidence: reconcileEvidence(record, finding, at),
    confidence: record.confidence ?? 'medium',
    review: {
      state: 'reviewed',
      reviewed_by: 'auto',
      reviewed_at: at,
      auto_review: {
        decision: 'retire',
        tier: null,
        reason: decision.reason,
        stages: [{ stage: 'evidence', status: 'fail', detail: `doc reconciliation of ${finding.doc}: ${finding.kind}` }],
        model: null,
        ai: null,
        input_hash: `sha256:${createHash('sha256').update(`${record.id}\n${finding.doc}\n${decision.reason}`, 'utf8').digest('hex')}`,
      },
    },
    tags: [...new Set([...(record.tags ?? []), DOC_RECONCILE_TAG])].slice(0, 20),
    created_by: 'agent',
    created_at: at,
  };
}

// The unreviewed candidate that labels a record its document disagrees with.
// It supersedes the record on purpose: `pendingCorrections` reads `supersedes`
// on a candidate, which is what carries the PENDING CORRECTION label into
// every read path.
export function buildDisputeCandidate(record, finding, decision, now) {
  const replacement = finding.replacements?.[0];
  const statement = `\`${finding.doc}\` no longer supports \`${record.id}\`: ${decision.reason}.${replacement ? ` The document's current wording is in \`${replacement.id}\`.` : ''} Check which is current before acting on: ${record.statement}`;
  return candidateRecord({
    id: stableMemoryId('doc_reconcile', [record.id, finding.doc, finding.kind, decision.reason]),
    type: 'supersession',
    scope: record.scope,
    subject: record.subject,
    statement: oneLine(statement, 900),
    evidence: reconcileEvidence(record, finding, isoNow(now)),
    supersedes: [record.id],
    tags: [...new Set([...(record.tags ?? []).slice(0, 5), DOC_RECONCILE_TAG, 'reconcile'])].slice(0, 8),
    confidence: 'low',
    now,
  });
}

// ---------------------------------------------------------------------------
// The run

// Named documents are always reconciled; without names, every document whose
// content has changed since its last reconciliation, and every one that has
// never had one. Coverage carries the marker (`reconciled`), so a nightly
// upkeep run over an unchanged project costs one hash comparison per document.
function docsToReconcile(coverage, paths) {
  const wanted = new Set(paths.map((path) => String(path).replace(/\\/g, '/')));
  const chosen = Object.entries(coverage.docs)
    .filter(([path, entry]) => (wanted.size > 0 ? wanted.has(path) : entry.reconciled?.sha256 !== entry.sha256));
  return chosen.map(([path, entry]) => ({ path, entry }))
    .sort((left, right) => left.path.localeCompare(right.path))
    .slice(0, RECONCILE_LIMITS.maxDocs);
}

// The live-state pass, or a stated no-op. Every reason a pass does not run -
// policy off, no provider, nothing selected - is reported rather than
// silently skipped, so "nothing was checked" never reads as "nothing was
// wrong". `disputed` are records this run already labelled, which need no
// model call.
async function runAiPass(projectRoot, {
  ai, config, policy, corpus, accepted, coverage, citingDoc, disputed, state, queue, docs, facts,
  dryRun, deadline, now, env, fetchImpl, context,
}) {
  if (ai === 'off') return emptyLiveState('the live-state pass is off (reconcile.ai)');
  const reviewer = await createAiReviewer(normalizeAutoReviewConfig(policy.auto_review).ai, {
    root: projectRoot,
    env,
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(context ? { context } : {}),
  });
  if (reviewer.provider === 'none') {
    return emptyLiveState('no AI provider is available (auto_review.ai), so live values were not checked against the documents');
  }
  const labelled = new Set(disputed);
  for (const record of corpus) {
    if (record.status !== 'candidate' || !(record.tags ?? []).includes(DOC_RECONCILE_TAG)) continue;
    for (const id of record.supersedes ?? []) labelled.add(id);
  }
  const cache = new Map();
  const readDoc = async (path) => {
    if (cache.has(path)) return cache.get(path);
    const file = await readRootFile(projectRoot, path);
    const lines = file.problem ? null : fileLines(file.text);
    cache.set(path, lines);
    return lines;
  };
  return runLiveStatePass(projectRoot, {
    reviewer,
    config,
    corpus,
    accepted,
    coverage,
    citingDoc,
    labelled,
    state,
    readDoc,
    queue,
    buildTombstone: buildReconcileTombstone,
    docs,
    facts,
    dryRun,
    deadline,
    now,
  });
}

function renderLiveState(live) {
  if (!live) return [];
  const lines = ['## Live state', ''];
  if (!live.ran) return [...lines, `${live.reason}.`, ''];
  if (live.selected === 0) return [...lines, `${live.reason}: no live-value fact to check.`, ''];
  if (live.ai_unavailable && live.calls === 0) {
    const { provider, class: failureClass, until } = live.ai_unavailable;
    return [...lines, `AI reviewer unavailable: ${provider} until ${until} (${failureClass}); ${live.deferred} check(s) deferred to a later run. Nothing was decided.`, ''];
  }
  if (live.calls === 0 && !live.dry_run) {
    return [...lines, `${live.reason}: ${live.selected} live-value fact(s) selected, all already confirmed against unchanged document text.`, ''];
  }
  lines.push(
    `${live.reason}: ${live.selected} live-value fact(s) selected, ${live.calls} checked (${live.skipped_confirmed} already confirmed against unchanged text).`,
    `${live.confirmed} still current, ${live.superseded} superseded, ${live.disputed} filed for review, ${live.escalated} escalated, ${live.unchanged} left alone, ${live.failed} call(s) failed. ${live.elapsed_ms} ms.`,
    '',
  );
  for (const item of live.items) {
    if (item.action === 'confirm') continue;
    lines.push(`- ${item.action} \`${item.record_id}\`: ${item.reason}`);
  }
  if (live.items.some((item) => item.action !== 'confirm')) lines.push('');
  if (live.ai_switch) lines.push(`${describeProviderSwitch(live.ai_switch)}.`, '');
  if (live.ai_unavailable) {
    const { provider, class: failureClass, until } = live.ai_unavailable;
    lines.push(`AI reviewer unavailable: ${provider} until ${until} (${failureClass}); ${live.deferred} check(s) or extraction(s) deferred to a later run.`, '');
  }
  if (live.escalated > 0) {
    lines.push(`${live.escalated} item(s) escalated: the model could not settle the question, claimed a change without a line that shows it, or answered in a way this pass could not read. Nothing was written on its word; check them by hand.`, '');
  }
  if (live.gaps > 0) {
    lines.push(`${live.gaps} part(s) of the documents' "current state" sections have no accepted fact citing them; ${live.gap_calls} were extracted this run (${live.gap_facts} verified fact(s), ${live.candidates ?? 0} candidate(s) added). Session start and search now say memory has nothing on those topics.`, '');
  }
  return lines;
}

function renderReconcile(result) {
  const lines = [`# Doc Reconciliation${result.dry_run ? ' (dry run)' : ''}`, ''];
  lines.push(
    `${result.totals.docs} document(s) checked against ${result.totals.records} accepted fact(s) that cite them.`,
    `${result.totals.findings} contradiction(s): ${result.totals.retired} retired, ${result.totals.superseded} superseded, ${result.totals.disputed} filed for review, ${result.totals.unchanged} left alone.`,
    '',
  );
  for (const doc of result.docs) {
    if (doc.findings.length === 0) continue;
    lines.push(`## \`${doc.path}\``, '');
    for (const finding of doc.findings) {
      lines.push(`- ${finding.action} \`${finding.record_id}\` (${finding.kind}): ${finding.reason}`);
    }
    lines.push('');
  }
  if (result.totals.findings === 0) lines.push('Every accepted fact is still supported by the document it cites.', '');
  if (result.failed.length > 0) {
    for (const item of result.failed) lines.push(`Could not reconcile \`${item.record_id}\`: ${item.codes.join(', ')}.`);
    lines.push('');
  }
  if (result.totals.disputed > 0) {
    lines.push(`${result.totals.disputed} record(s) now carry a PENDING CORRECTION label until the filed candidate is reviewed (\`${cliName()} review list\`).`, '');
  }
  lines.push(...renderLiveState(result.live_state));
  if (result.dry_run) lines.push('Dry run: nothing was written.', '');
  return lines.join('\n');
}

// Reconciles the accepted facts of each document against what it says now.
// Options: paths (documents to reconcile; default every document in coverage),
// dryRun, now. Returns { ok, docs, totals, failed, text }.
export async function runReconcile(root, {
  paths = [],
  facts = [],
  dryRun = false,
  ai,
  now = new Date(),
  deadline = null,
  env = process.env,
  fetchImpl,
  context,
} = {}) {
  const projectRoot = resolve(root);
  const corpus = await readMemoryCorpus(projectRoot);
  if (corpus.diagnostics.length > 0) return failure(corpus.diagnostics);
  const policy = await loadPolicy(projectRoot);
  if (!policy.ok) return policy;
  const config = normalizeReconcileConfig(policy.policy.reconcile);
  // The project's applied/pending vocabulary, compiled once for the run.
  const changeLog = changeLogVocabulary(config);
  const coverage = await readDocCoverage(projectRoot);
  const chosen = docsToReconcile(coverage, paths);

  const byId = new Map(corpus.records.map((record) => [record.id, record]));
  const accepted = currentAcceptedRecords(corpus.records);
  const citingDoc = new Map();
  for (const record of accepted) {
    for (const entry of record.evidence ?? []) {
      if (entry.kind !== 'file' && entry.kind !== 'test') continue;
      const path = evidenceDocPath(entry.ref);
      if (path === null) continue;
      const bucket = citingDoc.get(path) ?? [];
      if (!bucket.includes(record)) bucket.push(record);
      citingDoc.set(path, bucket);
    }
  }

  const docs = [];
  const queue = projectReviewQueue(projectRoot);
  const disputes = [];
  const failed = [];
  const totals = { docs: 0, records: 0, findings: 0, retired: 0, superseded: 0, disputed: 0, unchanged: 0 };

  for (const { path, entry } of chosen) {
    const file = await readRootFile(projectRoot, path);
    if (file.problem) {
      docs.push({ path, state: 'unreadable', reason: file.problem, findings: [] });
      continue;
    }
    const lines = fileLines(file.text);
    const citing = citingDoc.get(path) ?? [];
    const facts = (entry.fact_ids ?? []).map((id) => byId.get(id)).filter(Boolean);
    totals.docs += 1;
    totals.records += citing.length;
    const findings = findDocContradictions(path, lines, citing, facts, { changeLog });
    const reported = [];
    for (const finding of findings) {
      const decision = decideFinding(finding);
      totals.findings += 1;
      reported.push({ record_id: finding.record.id, kind: finding.kind, action: decision.action, reason: decision.reason });
      if (decision.action === 'dispute') {
        disputes.push(buildDisputeCandidate(finding.record, finding, decision, now));
        totals.disputed += 1;
        continue;
      }
      const tombstone = buildReconcileTombstone(finding.record, finding, decision, now);
      if (dryRun) {
        totals[decision.action === 'retire' ? 'retired' : 'superseded'] += 1;
        continue;
      }
      const written = await retireAcceptedRecord(queue, finding.record.id, tombstone, { now });
      if (!written.ok) {
        failed.push({ record_id: finding.record.id, codes: written.diagnostics.map((item) => item.code) });
        continue;
      }
      totals[decision.action === 'retire' ? 'retired' : 'superseded'] += 1;
    }
    docs.push({ path, state: 'checked', records: citing.length, facts: facts.length, findings: reported });
  }

  // The live-state pass: the cross-document and same-value-different-wording
  // cases the lexical checks above cannot reach, asked in language and acted
  // on only with a verified quote (reconcile-ai.mjs).
  const state = await readReconcileState(projectRoot);
  const live = await runAiPass(projectRoot, {
    ai: ai ?? config.ai,
    config,
    policy: policy.policy,
    corpus: corpus.records,
    accepted,
    coverage,
    citingDoc,
    disputed: new Set(disputes.flatMap((candidate) => candidate.supersedes ?? [])),
    state,
    queue,
    docs: paths.map((path) => String(path).replace(/\\/g, '/')),
    facts,
    dryRun,
    deadline,
    now,
    env,
    fetchImpl,
    context,
  });
  if (live.diagnostics) return failure(live.diagnostics);
  for (const dispute of live.disputes ?? []) disputes.push(buildDisputeCandidate(dispute.finding.record, dispute.finding, dispute.decision, now));

  // Filed disputes are ordinary inbox candidates, so a re-run adds nothing new
  // (their ids come from their content) and review handles them as usual.
  const added = disputes.length > 0
    ? await appendImportCandidates(projectRoot, disputes, { dryRun, reanchor: false })
    : { ok: true, appended: 0, duplicates: 0, invalid: [] };
  if (!added.ok) return added;
  totals.disputed = added.appended;
  totals.unchanged = Math.max(0, totals.records - totals.findings);

  if (!dryRun && chosen.length > 0) {
    const next = { docs: { ...coverage.docs }, ...(coverage.retired_from_loop ? { retired_from_loop: true } : {}) };
    const at = isoNow(now);
    for (const doc of docs) {
      if (doc.state !== 'checked') continue;
      next.docs[doc.path] = { ...next.docs[doc.path], reconciled: { sha256: next.docs[doc.path].sha256, at } };
    }
    await writeDocCoverage(projectRoot, next);
  }
  // Written after every pass that ran, so a gap that closed is cleared at zero too. A
  // run limited to some documents keeps the gaps of the others still in coverage.
  if (!dryRun && live.ran) {
    const scanned = new Set(docs.map((doc) => doc.path));
    const others = state.gaps.filter((gap) => !scanned.has(gap.doc) && coverage.docs[gap.doc]);
    await writeReconcileState(projectRoot, { facts: live.facts ?? state.facts, gaps: live.gap_list ? [...others, ...live.gap_list] : state.gaps });
  }

  const { items, failures, gap_list: gapList, disputes: _disputes, facts: _facts, ...liveTotals } = live;
  const result = {
    ok: true,
    dry_run: dryRun,
    docs,
    totals: { ...totals, duplicates: added.duplicates },
    live_state: { ...liveTotals, items: items ?? [], failures: failures ?? [], gap_list: gapList ?? [] },
    failed,
  };
  return { ...result, text: renderReconcile(result) };
}

export function reconcilePayload(result) {
  const { ok: _ok, text: _text, ...payload } = result;
  return payload;
}
