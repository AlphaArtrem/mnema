// `mnema import docs` and the upkeep `doc-import` step: extract typed
// facts from docs (importers/docs.mjs), add them to the inbox as candidates,
// and record per-doc coverage (doc-coverage.mjs) so the next run continues
// where this one stopped.
//
// AI extraction uses the project's reviewer settings (`auto_review.ai`) and
// the same provider chain as auto-review; `doc_import.ai: off`, the `--ai off`
// flag, or a reviewer that resolves to `none` leave the deterministic rules
// only. Nothing here accepts memory: every fact is a candidate for review.
import { resolve } from 'node:path';
import { loadPolicy } from './policy.mjs';
import { normalizeAutoReviewConfig } from './auto-review-config.mjs';
import { createAiReviewer } from './ai-reviewer.mjs';
import { describeProviderSwitch } from './ai-health.mjs';
import { normalizeDocImportConfig } from './doc-import-config.mjs';
import { normalizeContextConfig } from './context-config.mjs';
import { refreshArchiveIndex } from './archive-index.mjs';
import { readDocCoverage, writeDocCoverage } from './doc-coverage.mjs';
import { docClass, selectDocFiles } from './doc-scan.mjs';
import { appendImportCandidates } from './operations.mjs';
import { readMemoryCorpus } from './store.mjs';
import { planSectionChanges } from './section-reanchor.mjs';
import { projectReviewQueue, setRecordSections } from './review.mjs';
import { collectFiles } from './importers/common.mjs';
import { DOC_EXTENSIONS, extractDocFacts, importDocPlaceholders, isDocPlaceholder } from './importers/docs.mjs';
import { retireCoveredPlaceholders } from './placeholder-retire.mjs';
import { demoteStaleTrusted, retireRestampedTrusted } from './trusted-restamp.mjs';
import { runReconcile } from './reconcile.mjs';
import { cliName } from './layout.mjs';

function failure(diagnostics) {
  return { ok: false, diagnostics };
}

// Pre-Phase-20 placeholder records still in memory, so the report can say
// how to retire them once facts replace them.
async function legacyPlaceholders(root) {
  const corpus = await readMemoryCorpus(root);
  if (corpus.diagnostics.length > 0) return { accepted: [], candidates: [] };
  const placeholders = corpus.records.filter(isDocPlaceholder);
  return {
    accepted: placeholders.filter((record) => record.status === 'accepted').map((record) => record.id),
    candidates: placeholders.filter((record) => record.status === 'candidate').map((record) => record.id),
  };
}

// The AI extractor for this run, or null. Returns { reviewer, aiOff, reason }.
async function extractorFor(root, policy, { ai, env, fetchImpl, context }) {
  if (ai === 'off') return { reviewer: null, aiOff: true, reason: 'AI extraction is off' };
  const reviewer = await createAiReviewer(normalizeAutoReviewConfig(policy.auto_review).ai, {
    root,
    env,
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(context ? { context } : {}),
  });
  if (reviewer.provider === 'none') return { reviewer: null, aiOff: false, reason: 'no AI provider is available (auto_review.ai); rules only' };
  return { reviewer, aiOff: false, reason: `AI extraction through ${reviewer.provider}` };
}

// After a doc is re-read, the records that cite it get their `section` brought
// up to date (section-reanchor.mjs). A renamed heading is re-anchored in place;
// a heading whose date or stamp changed is only reported. A dry run counts what
// it would change and writes nothing. Returns { ok, reanchored, restamped }.
async function refreshSections(root, docs, { dryRun }) {
  if (docs.length === 0) return { ok: true, reanchored: 0, restamped: [] };
  const corpus = await readMemoryCorpus(root);
  if (corpus.diagnostics.length > 0) return failure(corpus.diagnostics);
  const plan = await planSectionChanges(root, docs, corpus.records);
  if (dryRun || plan.updates.length === 0) return { ok: true, reanchored: plan.updates.length, restamped: plan.restamped };
  const written = await setRecordSections(projectReviewQueue(root), plan.updates);
  if (!written.ok) return written;
  return { ok: true, reanchored: written.applied.length, restamped: plan.restamped };
}

// Docs to process. With `resumeOnly` it is exactly the docs coverage already
// knows (upkeep never starts on new docs by itself). Otherwise doc-scan.mjs
// decides: the named paths, or the project's tracked doc set, never a nested
// checkout or an archive directory. Returns { ok, files, selection } or
// { ok: false, diagnostics }.
export async function docFiles(root, paths, coverage, { resumeOnly, skip, include, exclude, globs, classes, maxNewDocs }) {
  const skipped = new Set(skip.map((path) => path.replace(/\\/g, '/')));
  const clean = (files) => files.map((file) => file.replace(/\\/g, '/')).filter((file) => !skipped.has(file));

  if (resumeOnly) {
    const known = Object.keys(coverage.docs);
    const files = (await collectFiles(root, known, DOC_EXTENSIONS)).filter((file) => known.includes(file));
    const kept = clean(files);
    return { ok: true, files: kept, classes: Object.fromEntries(kept.map((file) => [file, docClass(file, classes)])), selection: { source: 'coverage', excluded: {}, skipped_dirs: [], new_docs: 0 } };
  }

  const covered = new Set(Object.keys(coverage.docs));
  const selection = await selectDocFiles(root, {
    paths,
    extensions: DOC_EXTENSIONS,
    include,
    exclude,
    globs,
    covered,
    classes,
    maxNewDocs,
  });
  if (!selection.ok) return selection;
  const kept = clean(selection.files);
  return {
    ok: true,
    files: kept,
    classes: Object.fromEntries(kept.map((file) => [file, selection.classes[file]])),
    selection: {
      source: paths.length > 0 ? 'paths' : 'tracked-docs',
      excluded: selection.excluded,
      skipped_dirs: selection.skipped_dirs,
      new_docs: selection.new_docs,
    },
  };
}

// Options: paths, ai ('auto' | 'off'; default doc_import.ai), placeholder
// (the old per-file mode), dryRun (plan only: no model call, no write),
// resumeOnly, skip (paths never imported,
// e.g. scaffold placeholders), deadline (epoch ms), now, env, fetchImpl,
// context (a machineContext, tests). Returns { ok, mode, provider, docs,
// totals, appended, duplicates, invalid, legacy_placeholders, text }.
export async function runDocImport(root, {
  paths = [],
  include = [],
  exclude = [],
  ai,
  placeholder = false,
  dryRun = false,
  resumeOnly = false,
  skip = [],
  deadline = null,
  now = new Date(),
  env = process.env,
  fetchImpl,
  context,
} = {}) {
  const projectRoot = resolve(root);
  const policy = await loadPolicy(projectRoot);
  if (!policy.ok) return policy;
  const config = normalizeDocImportConfig(policy.policy.doc_import);
  const coverage = await readDocCoverage(projectRoot);
  const chosen = await docFiles(projectRoot, paths, coverage, {
    resumeOnly,
    skip,
    include,
    exclude,
    globs: normalizeContextConfig(policy.policy.context).human_docs,
    classes: config.classes,
    maxNewDocs: config.max_new_docs,
  });
  if (!chosen.ok) return chosen;
  const { files, selection } = chosen;
  // Doc classes are reported only when the policy configures some, so a
  // project without them sees the same report as before Phase 35.
  const classesConfigured = config.classes.archive.length + config.classes.transient.length > 0;
  const classes = classesConfigured ? chosen.classes : null;

  if (placeholder || config.mode === 'placeholder') {
    // Only default docs get a placeholder: archive and transient docs are not reviewed.
    const importable = files.filter((file) => (chosen.classes[file] ?? 'default') === 'default');
    const records = await importDocPlaceholders(projectRoot, importable, { now });
    const archive = await refreshArchiveIndex(projectRoot, files.filter((file) => chosen.classes[file] === 'archive'), { classes: config.classes, dryRun });
    if (!archive.ok) return archive;
    const added = await appendImportCandidates(projectRoot, records, { dryRun });
    if (!added.ok) return added;
    const result = { ok: true, mode: 'placeholder', dry_run: dryRun, provider: 'none', selection, docs: importable.map((path) => ({ path, state: 'placeholder' })), totals: { docs: importable.length, facts: records.length }, ...archiveReport(archive), appended: added.appended, duplicates: added.duplicates, invalid: added.invalid, legacy_placeholders: { accepted: [], candidates: [] } };
    return { ...result, text: renderDocImport(result) };
  }

  const extractor = await extractorFor(projectRoot, policy.policy, { ai: ai ?? config.ai, env, fetchImpl, context });
  const extracted = await extractDocFacts(projectRoot, files, {
    config,
    reviewer: extractor.reviewer,
    aiOff: extractor.aiOff,
    coverage,
    budget: { remaining: config.max_ai_calls_per_run },
    deadline,
    // A dry run plans: the deterministic rules run (they are free and their
    // output is what a real run would add from rules), the model is never
    // called, and the report says how many calls a real run would spend.
    plan: dryRun,
    classes,
    now,
  });
  // Archive docs are indexed as dated chunks, never extracted or reviewed
  // (archive-index.mjs). Done before anything is appended, so a failure leaves
  // the inbox as it was. The index also drops chunks of docs that are no longer
  // archive-class, so it runs when the policy names no archive docs too.
  const archive = await refreshArchiveIndex(projectRoot, extracted.archive_docs, { classes: config.classes, dryRun });
  if (!archive.ok) return archive;
  const added = await appendImportCandidates(projectRoot, extracted.records, { dryRun });
  if (!added.ok) return added;
  // A fact that fails schema or redaction checks is not a candidate, so it
  // does not count toward a doc's coverage.
  const invalidIds = new Set(added.invalid.map((item) => item.id));
  const next = { docs: { ...extracted.coverage.docs }, ...(coverage.retired_from_loop ? { retired_from_loop: true } : {}) };
  for (const path of Object.keys(extracted.entries)) {
    next.docs[path] = { ...next.docs[path], fact_ids: next.docs[path].fact_ids.filter((id) => !invalidIds.has(id)) };
  }
  if (!dryRun && Object.keys(extracted.entries).length > 0) await writeDocCoverage(projectRoot, next);
  const extractedPaths = extracted.docs.filter((doc) => doc.state === 'extracted').map((doc) => doc.path);
  // A trusted section whose stamp changed takes back everything the old stamp
  // vouched for, before the section refresh looks at what is left
  // (trusted-restamp.mjs). The new stamp's facts were appended above.
  const restamped = await retireRestampedTrusted(projectRoot, extractedPaths, { trustedSections: config.trusted_sections, now, dryRun });
  if (!restamped.ok) return restamped;
  // A trusted section made stale by a newer applied change, with no new stamp,
  // stops vouching for its facts: they are demoted in place, never retired.
  const demoted = await demoteStaleTrusted(projectRoot, extractedPaths, { trustedSections: config.trusted_sections, dryRun });
  if (!demoted.ok) return demoted;
  const sections = await refreshSections(projectRoot, extractedPaths, { dryRun });
  if (!sections.ok) return sections;
  // Placeholders whose doc is now fully covered are retired (accepted) or
  // rejected (candidates) with an auditable auto-review record.
  const retirement = await retireCoveredPlaceholders(projectRoot, { now, dryRun });
  if (!retirement.ok) return retirement;
  // Reconciliation runs last, over the docs this run re-read, so it sees the
  // candidates this run appended: a value that moved to another line of the
  // doc is caught by the same run that imported its replacement. Before
  // Phase 30 the replacement arrived after the check that would have used it,
  // which is what made the whole class invisible (defect D1).
  const reconciled = await runReconcile(projectRoot, {
    paths: extracted.docs.filter((doc) => doc.state === 'extracted').map((doc) => doc.path),
    dryRun,
    now,
    deadline,
    env,
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(context ? { context } : {}),
    // `--ai off`, or no provider, means this command makes no model call at
    // all: the live-state pass is part of the same budget as extraction.
    ...(extractor.reviewer ? {} : { ai: 'off' }),
  });
  if (!reconciled.ok) return reconciled;

  const result = {
    ok: true,
    mode: 'facts',
    dry_run: dryRun,
    provider: extractor.reviewer ? extractor.reviewer.provider : 'none',
    ai: extractor.reason,
    selection,
    docs: extracted.docs,
    ...(classes ? { archive_docs: extracted.archive_docs } : {}),
    ...archiveReport(archive),
    totals: extracted.totals,
    appended: added.appended,
    duplicates: added.duplicates,
    invalid: added.invalid,
    sections_reanchored: sections.reanchored,
    sections_restamped: sections.restamped,
    trusted_retired: restamped.trusted_retired,
    trusted_demoted: demoted.trusted_demoted,
    placeholders: { retired: retirement.retired, rejected: retirement.rejected, failed: retirement.failed },
    reconcile: reconciled.totals,
    legacy_placeholders: await legacyPlaceholders(projectRoot),
    ai_calls: extracted.totals.ai_calls,
    ai_failures: extracted.totals.ai_failures,
    ...(extracted.totals.ai_providers ? { ai_providers: extracted.totals.ai_providers } : {}),
    ...(extracted.totals.ai_switch ? { ai_switch: extracted.totals.ai_switch } : {}),
    ...(extracted.totals.ai_unavailable ? { ai_unavailable: extracted.totals.ai_unavailable } : {}),
  };
  return { ...result, text: renderDocImport(result) };
}

// The report fields for the archive index refresh; absent when the run had no
// archive docs to index, drop, or skip.
function archiveReport(archive) {
  if (archive.docs === 0 && archive.dropped.length === 0 && archive.skipped.length === 0) return {};
  return { archive_chunks: archive.chunks, archive_index: { docs: archive.docs, chunks: archive.chunks, dropped: archive.dropped, skipped: archive.skipped } };
}

function describeDoc(doc) {
  if (doc.class === 'transient') return `- \`${doc.path}\`: ${doc.reason}`;
  if (doc.class === 'archive') return `- \`${doc.path}\`: ${doc.reason}`;
  if (doc.state === 'placeholder') return `- \`${doc.path}\`: one placeholder artifact`;
  if (doc.state === 'unchanged') return `- \`${doc.path}\`: unchanged since the last import (${doc.facts} fact(s), AI ${doc.ai})`;
  if (doc.state === 'pending' || doc.state === 'skipped') return `- \`${doc.path}\`: ${doc.state}, ${doc.reason}`;
  const ai = doc.ai;
  // Facts the rules left out (the fact cap) or folded together (near-duplicates).
  const notes = [];
  if (doc.truncated) notes.push(`truncated at line ${doc.truncated.at_line} (cap ${doc.truncated.cap})`);
  if (doc.near_duplicates_merged > 0) notes.push(`${doc.near_duplicates_merged} near-duplicate(s) merged`);
  const noted = notes.length > 0 ? `; ${notes.join('; ')}` : '';
  // One line per trusted live-state section (Phase 35.4).
  const trusted = (doc.trusted_sections ?? []).map((item) => `\n  - trusted section "${item.heading}": ${item.state}, stamp ${item.stamp}, ${item.facts} fact(s)${item.state === 'stale' ? ' (dated by the stamp; ordinary review)' : ' (accepted without AI review)'}${item.change_row_facts > 0 ? `, ${item.change_row_facts} change-row fact(s) served as current` : ''}${item.carried_facts > 0 ? `, ${item.carried_facts} value(s) carried forward as current, ${item.touched_facts} touched by later rows` : ''}`).join('');
  if (ai.state === 'planned') {
    return `- \`${doc.path}\`: ${doc.facts} fact(s) from rules; a real run would make ${ai.planned_calls} AI call(s) over ${ai.sections_total} section(s) through ${ai.provider}${noted}${trusted}`;
  }
  let aiText = `AI ${ai.state}`;
  if (ai.calls > 0) aiText += `: ${ai.calls} call(s), ${ai.facts} verified, ${ai.dropped} dropped (quote not at the cited lines)${ai.malformed > 0 ? `, ${ai.malformed} malformed` : ''}${ai.failed > 0 ? `, ${ai.failed} failed call(s)` : ''}`;
  if (ai.stopped) aiText += `; stopped: ${ai.stopped}`;
  return `- \`${doc.path}\`: ${doc.facts} fact(s) (${doc.rule_facts} from rules); ${aiText}${noted}${trusted}`;
}

// Which files the run chose and what it left out. A dry run lists every file
// by name, because "show me exactly what this would import" is the question a
// dry run exists to answer (defect D6).
function describeSelection(result) {
  const selection = result.selection;
  if (!selection) return [];
  const source = {
    coverage: 'docs already in coverage (resume)',
    paths: 'the paths named on the command line',
    'tracked-docs': 'the project\'s tracked doc set (context.human_docs, docs already imported, and the root project docs)',
  }[selection.source] ?? selection.source;
  const dropped = Object.entries(selection.excluded ?? {}).filter(([, count]) => count > 0);
  const lines = ['', `Docs chosen from ${source}: ${result.totals.docs}, of which ${selection.new_docs} memory has not seen before.`];
  if (dropped.length > 0) lines.push(`Left out: ${dropped.map(([reason, count]) => `${count} ${reason.replace(/_/g, ' ')}`).join(', ')}.`);
  if ((selection.skipped_dirs ?? []).length > 0) {
    const shown = selection.skipped_dirs.slice(0, 10);
    lines.push(`Directories not entered (nested checkout, tool, build, or archive): ${shown.map((path) => `\`${path}\``).join(', ')}${selection.skipped_dirs.length > shown.length ? `, and ${selection.skipped_dirs.length - shown.length} more` : ''}.`);
  }
  if (result.dry_run) lines.push('', 'Would import:', ...result.docs.map((doc) => `- \`${doc.path}\`${doc.class && doc.class !== 'default' ? ` (${doc.class})` : ''}`));
  return lines;
}

function describeArchive(result) {
  if (!result.archive_index) return [];
  const { docs, chunks, dropped, skipped } = result.archive_index;
  const lines = [];
  if (docs > 0) lines.push(`Archive: ${docs} doc(s) indexed as ${chunks} dated chunk(s) (not reviewed). \`${cliName()} search\` returns them as \`AS OF <date> (archive)\`; \`--no-archive\` leaves them out.`);
  for (const item of skipped) lines.push(`Archive doc \`${item.doc}\` not indexed: ${item.reason}.`);
  if (dropped.length > 0) lines.push(`${result.dry_run ? 'Would drop' : 'Dropped'} the archive chunks of ${dropped.length} doc(s) no longer in the archive class or no longer on disk.`);
  return lines;
}

export function renderDocImport(result) {
  const lines = [`# Doc Import${result.dry_run ? ' (dry run)' : ''}`, ''];
  if (result.mode === 'placeholder') {
    lines.push(`Placeholder mode: ${result.totals.docs} doc(s), one artifact each.`);
    lines.push(...describeArchive(result));
  } else {
    const totals = result.totals;
    const offered = totals.ai_facts + totals.ai_dropped;
    // The drop rate is the anti-hallucination gate's own measurement. A run
    // -level figure makes a provider regression visible without reading the
    // per-doc lines or the JSON (bug B18).
    const dropRate = offered > 0 ? ` ${(100 * totals.ai_dropped / offered).toFixed(1)}% of AI facts dropped by verification, ${totals.ai_unsupported ?? 0} of them for claiming more than the cited lines state.` : '';
    lines.push(
      `${result.ai}.`,
      `${totals.docs} doc(s): ${totals.extracted} extracted, ${totals.unchanged} unchanged, ${totals.pending} pending. ${totals.facts} fact(s): ${totals.rule_facts} from rules, ${totals.ai_facts} from AI (${totals.ai_calls} call(s), ${totals.ai_dropped} dropped by quote verification, ${totals.ai_malformed} malformed).${dropRate} ${totals.elapsed_ms} ms.`,
    );
    if (totals.skipped_transient > 0 || totals.archive_docs > 0) {
      lines.push(`Doc classes: ${totals.skipped_transient} transient doc(s) skipped (not imported); ${totals.archive_docs} archive doc(s) (indexed, not reviewed): no candidates from either.`);
    }
    lines.push(...describeArchive(result));
    if (totals.truncated_docs > 0) {
      const cut = result.docs.filter((doc) => doc.truncated).map((doc) => `\`${doc.path}\` (line ${doc.truncated.at_line})`);
      lines.push(`${totals.truncated_docs} doc(s) truncated by the fact cap, so facts after the cut were not read: ${cut.join(', ')}. The cap is \`doc_import.max_facts_per_doc\` (raised automatically to one fact per 25 lines, at most 500); raise it and import again to read the rest.`);
    }
    if (result.dry_run) {
      lines.push(`Plan only: no model call was made. A real run would spend about ${totals.ai_planned_calls} AI call(s).`);
    }
    if (result.ai_switch) lines.push(`${describeProviderSwitch(result.ai_switch)}.`);
    if (result.ai_unavailable) {
      const { provider, class: failureClass, until } = result.ai_unavailable;
      lines.push(`AI extraction stopped: ${provider} unavailable until ${until} (${failureClass}). ${totals.ai_skipped_chunks} chunk(s) skipped; they stay undone and are retried by a later run once the provider is available (\`${cliName()} ai status\`).`);
    } else if (Object.keys(result.ai_failures ?? {}).length > 0) {
      lines.push(`AI calls failed: ${Object.entries(result.ai_failures).map(([failureClass, count]) => `${failureClass} ${count}`).join(', ')}.`);
    }
  }
  lines.push(...describeSelection(result));
  lines.push('', ...result.docs.map(describeDoc), '');
  const verb = result.dry_run ? 'Would add' : 'Added';
  lines.push(`${verb} ${result.appended} candidate(s); ${result.duplicates} already in memory.`);
  for (const item of result.invalid) lines.push(`Skipped invalid candidate ${item.id}: ${item.codes.join(', ')}.`);
  if (result.sections_reanchored > 0) {
    lines.push(`${result.dry_run ? 'Would re-anchor' : 'Re-anchored'} the section of ${result.sections_reanchored} fact(s) whose heading was renamed or never recorded (metadata only; the facts are unchanged).`);
  }
  for (const item of result.sections_restamped ?? []) {
    lines.push(`${item.facts.length} fact(s) cite an older version of ${item.doc} § ${item.to} (the heading's date changed from ${item.from}); review them against the doc.`);
  }
  for (const item of result.trusted_retired ?? []) {
    lines.push(`${result.dry_run ? 'Would retire' : 'Retired'} ${item.retired.length} accepted fact(s) and ${result.dry_run ? 'reject' : 'rejected'} ${item.rejected.length} candidate(s) of the trusted section "${item.heading}" in ${item.doc}: it was re-stamped (${item.from} \u2192 ${item.to}); the new stamp's facts are imported as new candidates.${item.kept?.length > 0 ? ` Kept ${item.kept.length} fact(s) a person reviewed, compare them with the new stamp: ${item.kept.join(', ')}.` : ''}`);
  }
  for (const item of result.trusted_demoted ?? []) {
    lines.push(`${item.facts.length} fact(s) from ${item.doc} \u00a7 ${item.heading} ${result.dry_run ? 'would no longer be' : 'are no longer'} trusted: a change applied on ${item.newest_applied} is newer than the stamp (dated by the stamp now; a new stamp trusts them again).`);
  }
  if (result.totals.pending > 0 || result.totals.ai_incomplete > 0) lines.push(`Run \`${cliName()} import docs\` again (or let upkeep run) to continue where this run stopped.`);
  const done = result.placeholders;
  if (done && done.retired.length + done.rejected.length > 0) {
    const verb = result.dry_run ? 'Would retire' : 'Retired';
    lines.push('', `${verb} ${done.retired.length} accepted and ${result.dry_run ? 'reject' : 'rejected'} ${done.rejected.length} candidate pre-Phase-20 placeholder record(s): their docs are fully covered by extracted facts (reviewer auto, recorded in the ledger).`);
  }
  for (const item of done?.failed ?? []) lines.push(`Could not retire placeholder ${item.id}: ${item.codes.join(', ')}.`);
  const reconcile = result.reconcile;
  if (reconcile && reconcile.findings > 0) {
    lines.push('', `Reconciled ${reconcile.docs} re-read doc(s) against the facts that cite them: ${reconcile.findings} contradiction(s) - ${reconcile.retired} retired, ${reconcile.superseded} superseded, ${reconcile.disputed} filed for review (\`${cliName()} reconcile\` explains each).`);
  }
  const legacy = result.legacy_placeholders;
  if (legacy.accepted.length + legacy.candidates.length > 0) {
    lines.push('', `${legacy.accepted.length + legacy.candidates.length} pre-Phase-20 placeholder doc record(s) are still in memory; they hold no facts and stay out of boot context. Each is retired automatically once its doc is fully covered by extracted facts (run \`${cliName()} import docs\` until its extraction completes): ${[...legacy.candidates, ...legacy.accepted].slice(0, 20).join(', ')}${legacy.accepted.length + legacy.candidates.length > 20 ? ', ...' : ''}.`);
  }
  lines.push('');
  return lines.join('\n');
}

export function docImportPayload(result) {
  const { ok: _ok, text: _text, ...payload } = result;
  return payload;
}
