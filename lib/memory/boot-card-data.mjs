// Loads what the session card needs: current stage and handoff plus the
// accepted traps and decisions in the boot's own priority order
// (projections.mjs rankBootRecords: traps by severity, decisions by recency).
import { stat } from 'node:fs/promises';
import { coverageFragment, coverageNote } from './human-docs.mjs';
import { createBranchMergeCache } from './evidence-verify.mjs';
import { countPossiblyStale, loadValidatedLedger, memoryCoverage } from './operations.mjs';
import { projectionEligibleRecords } from './search.mjs';
import { byRecordWarning, rankBootRecords, severityRank } from './projections.mjs';
import { summarizeCurrent } from './stage-handoff.mjs';
import { memoryPaths } from './store.mjs';

function cardTitle(record) {
  if (record.type === 'decision') return record.subject || record.statement || record.id;
  if (record.subject && record.statement) return `${record.subject}: ${record.statement}`;
  return record.statement || record.subject || record.id;
}

// The newest trap without a warning label takes the second place. Severe wording
// decides the order otherwise, and a few old severe traps would keep every new
// one off the card.
function moveNewestSecond(traps) {
  const newest = traps.filter((trap) => byRecordWarning(trap, {}) === 0)
    .reduce((best, trap) => (best === null || String(trap.created_at) > String(best.created_at) ? trap : best), null);
  const from = traps.indexOf(newest);
  if (from > 1) traps.splice(1, 0, ...traps.splice(from, 1));
}

function items(groups, titlePrefix, type) {
  const group = groups.find((entry) => entry.title.startsWith(titlePrefix));
  const records = (group?.records ?? []).filter((record) => record.type === type);
  if (type === 'trap') {
    records.sort((left, right) => severityRank(left) - severityRank(right) || byRecordWarning(left, right));
    moveNewestSecond(records);
  }
  return records.map((record) => ({
    id: record.id,
    title: cardTitle(record),
    created_at: record.created_at,
    ...(record.origin_branch ? { origin_branch: record.origin_branch } : {}),
    ...(record.freshness ? { freshness: record.freshness } : {}),
    ...(record.pending_correction ? { pending_correction: record.pending_correction } : {}),
    ...(record.disputed ? { disputed: record.disputed } : {}),
  }));
}

async function annotateBranchOnly(item, branchMergeCache) {
  if (!item?.origin_branch) return item;
  const state = await branchMergeCache(item.origin_branch);
  return state.branchOnly ? { ...item, branchOnly: true } : item;
}

// One line per trusted section that is stale because of change rows, derived
// from the accepted change-row records (`trusted.row_day`), so the boot reads
// no doc. The identity is the heading without its "verified ..." stamp.
export function staleLiveStateNotes(records) {
  const sections = new Map();
  for (const { trusted } of records) {
    if (!trusted?.row_day) continue;
    const key = JSON.stringify([trusted.doc, trusted.heading, trusted.stamp]);
    const seen = sections.get(key);
    if (!seen) sections.set(key, { trusted, newest: trusted.row_day });
    else if (trusted.row_day > seen.newest) seen.newest = trusted.row_day;
  }
  return [...sections.values()].map(({ trusted, newest }) => {
    const identity = trusted.heading.replace(/[\s—–:|,(-]*verified\b.*$/i, '').trim() || trusted.heading;
    return `Live-state section "${identity}" in ${trusted.doc} is stale since ${newest} (stamp ${trusted.verified_at.slice(0, 10)}): change rows after the stamp are served as current; re-verify.`;
  });
}

// Accepted traps in boot priority order, with their card labels.
function rankedTraps(records) {
  const { groups } = rankBootRecords(projectionEligibleRecords(records, { includeCandidates: false }), { dropDisputed: false, preferUnflagged: true });
  return items(groups, 'Traps', 'trap');
}

// What a subagent card needs and nothing else: stage, traps and the loaded
// records (for its attempts part). No doc coverage, decisions, live-state
// notes or staleness count: the card never shows them and they cost ~0.5 s.
export async function loadSubagentInputs(root, { checkoutRoot = root, branchMergeCache = createBranchMergeCache(checkoutRoot ?? root) } = {}) {
  const ledger = await loadValidatedLedger(root);
  if (!ledger.ok) return ledger;
  const rawStage = summarizeCurrent(ledger.records, 'state');
  const rawTraps = rankedTraps(ledger.records);
  return {
    ok: true,
    records: ledger.records,
    stage: await annotateBranchOnly(rawStage, branchMergeCache),
    traps: await Promise.all(rawTraps.map((trap) => annotateBranchOnly(trap, branchMergeCache))),
  };
}

async function isZeroByteInbox(root) {
  try {
    const info = await stat(memoryPaths(root).inbox);
    return info.size === 0;
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  }
}

export async function loadBootCardInputs(root, { includeCoverage = true, checkoutRoot = root, branchMergeCache = createBranchMergeCache(checkoutRoot ?? root) } = {}) {
  const ledger = await loadValidatedLedger(root);
  if (!ledger.ok) return ledger;
  const empty = ledger.records.length === 0 && await isZeroByteInbox(root);
  const eligible = projectionEligibleRecords(ledger.records, { includeCandidates: false });
  const { groups } = rankBootRecords(eligible, { dropDisputed: false, preferUnflagged: true });
  const rawTraps = items(groups, 'Traps', 'trap');
  const rawDecisions = items(groups, 'Recent Decisions', 'decision')
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  const [stage, handoff, traps, decisions, coverage] = await Promise.all([
    annotateBranchOnly(summarizeCurrent(ledger.records, 'state'), branchMergeCache),
    annotateBranchOnly(summarizeCurrent(ledger.records, 'handoff'), branchMergeCache),
    Promise.all(rawTraps.map((trap) => annotateBranchOnly(trap, branchMergeCache))),
    Promise.all(rawDecisions.map((decision) => annotateBranchOnly(decision, branchMergeCache))),
    includeCoverage ? memoryCoverage(root) : null,
  ]);
  return {
    ok: true,
    empty,
    // The validated ledger, so the hook's attempts card does not load it again.
    records: ledger.records,
    stage,
    handoff,
    traps,
    decisions,
    coverage,
    coverageNote: coverage ? coverageNote(coverage) : null,
    coverageFragment: coverage ? coverageFragment(coverage) : null,
    coverageIncomplete: Boolean(coverage && !coverage.retired && (coverage.missing.length + coverage.changed.length + coverage.incomplete.length > 0)),
    liveStateNotes: staleLiveStateNotes(eligible),
    possiblyStale: countPossiblyStale(ledger.records),
    counts: { traps: traps.length, decisions: decisions.length },
  };
}
