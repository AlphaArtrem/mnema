// Deterministic drift checks between project memory and hand-written docs.
// Pure: it takes validated ledger records and `{ path, contents }` docs and
// returns cited findings. No model, network, or file access happens here.
//
// Categories (see project-memory-model.md, Docs Drift):
// - marker_error: a malformed mnema marker (drift)
// - stale_block: a generated block that differs from memory (drift)
// - inactive_reference: prose naming the id of a superseded, expired, retired,
//   or rejected record with no qualifier nearby (drift)
// - retired_script_path: prose naming a path from a retired script or workflow
//   record with no qualifier nearby (drift)
// - unmentioned_record: an accepted current trap or script that no checked doc
//   mentions (informational; never fails the check)
//
// "Nearby" is lexical: the same line, the line before or after, or the nearest
// heading above. Text inside generated blocks is not scanned as prose.
//
// Paraphrased stale claims (prose restating a superseded record in other
// words) need embeddings, so they are found in semantic.mjs over the passages
// prosePassages returns, and reported here as scored suggestions that never
// set `drift`.
import { MEMORY_DATA_NOTICE, recordLine } from './projections.mjs';
import { parseDocBlocks, renderBlockInner, splitLines } from './doc-blocks.mjs';
import { extractPathTokens } from './guard.mjs';
import { currentAcceptedRecords, hasNoSupersession, isStillValid, sortMemoryRecords } from './search.mjs';
import { cliName } from './layout.mjs';

export const DRIFT_CATEGORIES = Object.freeze([
  'marker_error',
  'stale_block',
  'inactive_reference',
  'retired_script_path',
  'unmentioned_record',
]);

const INFORMATIONAL = new Set(['unmentioned_record']);

// CLI exit code when drift is found (1 stays "error").
export const DOCS_DRIFT_EXIT_CODE = 2;

const QUALIFIER = /\b(supersed\w*|retir\w*|reject\w*|replaced|obsolete|deprecated|historical(?:ly)?|formerly|previously|no longer|legacy|removed|do not use|don't use)\b/i;
const MEMORY_ID = /\bmem_[a-z0-9_]+/g;
const HEADING = /^[ \t]{0,3}#{1,6}[ \t]+(.*)$/;
const FENCE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const PATH_CHAR = /[A-Za-z0-9_\-/.]/;
const RETIRABLE_TYPES = new Set(['script', 'workflow']);

// Why a record is not current, or null when it is current (or a candidate).
export function inactiveReason(record) {
  if (record.status === 'rejected') return 'rejected';
  if (record.status === 'retired') return 'retired';
  if (record.status === 'superseded' || !hasNoSupersession(record)) return 'superseded';
  if (record.status === 'accepted' && !isStillValid(record)) return 'expired';
  return null;
}

// True when `path` appears in `text` as a whole path token (an optional `./`
// prefix and a trailing sentence period are allowed).
export function mentionsPath(text, path) {
  let from = 0;
  for (;;) {
    const index = text.indexOf(path, from);
    if (index === -1) return false;
    const before = text.slice(0, index);
    const after = text[index + path.length] ?? '';
    const cleanBefore = before === '' || !PATH_CHAR.test(before.at(-1)) || (before.endsWith('./') && !PATH_CHAR.test(before.at(-3) ?? ''));
    const cleanAfter = after === '' || !PATH_CHAR.test(after) || (after === '.' && !PATH_CHAR.test(text[index + path.length + 1] ?? ''));
    if (cleanBefore && cleanAfter) return true;
    from = index + 1;
  }
}

// Per-line context for one doc: whether the line is inside a generated block,
// and the nearest heading above it (headings inside fenced code are ignored).
function lineContext(contents, blocks) {
  const lines = splitLines(contents).map((line) => line.text);
  const inBlock = new Array(lines.length).fill(false);
  for (const block of blocks) {
    for (let index = block.line - 1; index <= block.endLine - 1; index += 1) inBlock[index] = true;
  }

  const headings = [];
  let heading = '';
  let fence = null;
  lines.forEach((text) => {
    const match = FENCE.exec(text);
    if (match) {
      if (fence === null) fence = match[1];
      else if (match[1][0] === fence[0] && match[1].length >= fence.length) fence = null;
    } else if (fence === null) {
      const found = HEADING.exec(text);
      if (found) heading = found[1];
    }
    headings.push(heading);
  });

  return { lines, inBlock, headings };
}

// Qualifiers count only in words, not inside code spans, paths, file names, or
// ids, so `legacy-export.mjs` or `scripts/retired/x.sh` do not qualify a line.
function hasQualifier(text) {
  const words = text
    .replace(/`[^`]*`/g, ' ')
    .replace(/\S*[/_]\S*/g, ' ')
    .replace(/[\w-]+\.[A-Za-z]\w{0,7}\b/g, ' ');
  return QUALIFIER.test(words);
}

function isQualified(context, index) {
  const nearby = [index - 1, index, index + 1]
    .filter((line) => line >= 0 && line < context.lines.length && !context.inBlock[line])
    .map((line) => context.lines[line]);
  return nearby.some(hasQualifier) || hasQualifier(context.headings[index]);
}

const MIN_PASSAGE_WORDS = 6;

// Prose lines worth comparing by meaning: outside generated blocks and fenced
// code, not headings, not already qualified as historical, and at least
// MIN_PASSAGE_WORDS words. Returns [{ path, line, text }].
export function prosePassages(doc) {
  const parsed = parseDocBlocks(doc.contents);
  const context = lineContext(doc.contents, parsed.blocks);
  const passages = [];
  let fence = null;
  context.lines.forEach((text, index) => {
    const match = FENCE.exec(text);
    if (match) {
      if (fence === null) fence = match[1];
      else if (match[1][0] === fence[0] && match[1].length >= fence.length) fence = null;
      return;
    }
    if (fence !== null || context.inBlock[index] || HEADING.test(text)) return;
    const words = text.trim().split(/\s+/).filter((word) => /[A-Za-z]/.test(word));
    if (words.length < MIN_PASSAGE_WORDS || isQualified(context, index)) return;
    passages.push({ path: doc.path, line: index + 1, text: text.trim() });
  });
  return passages;
}

function finding(category, fields) {
  return { category, severity: INFORMATIONAL.has(category) ? 'info' : 'drift', ...fields };
}

function idsIn(text) {
  return [...new Set(text.match(MEMORY_ID) ?? [])].sort();
}

function blockFindings(doc, parsed, records) {
  const findings = parsed.diagnostics.map((item) => finding('marker_error', {
    path: doc.path,
    line: item.line,
    code: item.code,
    record_ids: [],
    message: item.message,
  }));

  for (const block of parsed.blocks) {
    const expected = renderBlockInner(block.name, records, block.eol);
    const current = doc.contents.slice(block.innerStart, block.innerEnd);
    if (current === expected) continue;
    const expectedIds = idsIn(expected);
    const currentIds = idsIn(current);
    findings.push(finding('stale_block', {
      path: doc.path,
      line: block.line,
      block: block.name,
      record_ids: expectedIds.filter((id) => !currentIds.includes(id)),
      removed_ids: currentIds.filter((id) => !expectedIds.includes(id)),
      message: `generated "${block.name}" block differs from memory; run ${cliName()} project docs --sync-blocks ${doc.path}`,
    }));
  }
  return findings;
}

function proseFindings(doc, context, inactive, retiredPaths) {
  const findings = [];
  context.lines.forEach((text, index) => {
    if (context.inBlock[index] || isQualified(context, index)) return;
    const namedIds = idsIn(text);

    for (const id of namedIds) {
      const entry = inactive.get(id);
      if (!entry) continue;
      findings.push(finding('inactive_reference', {
        path: doc.path,
        line: index + 1,
        record_ids: [id],
        reason: entry.reason,
        replaced_by: entry.record.superseded_by ?? [],
        message: `names ${entry.reason} record ${id} as if current`,
      }));
    }

    for (const { path, record } of retiredPaths) {
      if (namedIds.includes(record.id) || !mentionsPath(text, path)) continue;
      findings.push(finding('retired_script_path', {
        path: doc.path,
        line: index + 1,
        record_ids: [record.id],
        script_path: path,
        message: `names ${path} from retired ${record.type} ${record.id} with no retired or superseded qualifier nearby`,
      }));
    }
  });
  return findings;
}

// Paths named in retired script or workflow statements, minus paths that a
// current script or workflow also names (a statement naming its replacement
// must not flag the replacement).
function retiredScriptPaths(records) {
  const currentPaths = new Set(currentAcceptedRecords(records)
    .filter((record) => RETIRABLE_TYPES.has(record.type))
    .flatMap((record) => extractPathTokens(record.statement)));
  return sortMemoryRecords(records)
    .filter((record) => record.status === 'retired' && RETIRABLE_TYPES.has(record.type))
    .flatMap((record) => extractPathTokens(record.statement)
      .filter((path) => !currentPaths.has(path))
      .map((path) => ({ path, record })));
}

function unmentionedFindings(records, docs) {
  const corpus = docs.map((doc) => doc.contents).join('\n');
  const lowered = corpus.toLowerCase();
  return currentAcceptedRecords(records)
    .filter((record) => record.type === 'trap' || record.type === 'script')
    .filter((record) => {
      if (corpus.includes(record.id) || lowered.includes(record.subject.toLowerCase())) return false;
      return record.type !== 'script' || !extractPathTokens(record.statement).some((path) => mentionsPath(corpus, path));
    })
    .map((record) => finding('unmentioned_record', {
      path: null,
      line: null,
      record_ids: [record.id],
      message: `accepted ${record.type} ${record.id} (${record.subject}) is not mentioned in the checked docs`,
    }));
}

function compareText(left, right) {
  return left < right ? -1 : Number(left > right);
}

// Code-point order throughout, so output does not depend on the locale.
function sortFindings(findings) {
  const order = (category) => DRIFT_CATEGORIES.indexOf(category);
  return findings.sort((left, right) => order(left.category) - order(right.category)
    || compareText(String(left.path ?? ''), String(right.path ?? ''))
    || (left.line ?? 0) - (right.line ?? 0)
    || compareText(left.record_ids.join(), right.record_ids.join())
    || compareText(String(left.script_path ?? ''), String(right.script_path ?? '')));
}

export function analyzeDocsDrift(records, docs) {
  const inactive = new Map();
  for (const record of records) {
    const reason = inactiveReason(record);
    if (reason) inactive.set(record.id, { record, reason });
  }
  const retiredPaths = retiredScriptPaths(records);

  const findings = [];
  for (const doc of docs) {
    const parsed = parseDocBlocks(doc.contents);
    findings.push(...blockFindings(doc, parsed, records));
    findings.push(...proseFindings(doc, lineContext(doc.contents, parsed.blocks), inactive, retiredPaths));
  }
  if (docs.length > 0) findings.push(...unmentionedFindings(records, docs));
  sortFindings(findings);

  const citedIds = new Set(findings.flatMap((item) => [...item.record_ids, ...(item.replaced_by ?? [])]));
  const counts = Object.fromEntries(DRIFT_CATEGORIES.map((category) => [
    category,
    findings.filter((item) => item.category === category).length,
  ]));

  return {
    notice: MEMORY_DATA_NOTICE,
    docs: docs.map((doc) => doc.path),
    drift: findings.some((item) => item.severity === 'drift'),
    counts,
    findings,
    records: sortMemoryRecords(records.filter((record) => citedIds.has(record.id))),
  };
}

const SECTION_TITLES = Object.freeze({
  marker_error: 'Malformed Markers',
  stale_block: 'Stale Generated Blocks',
  inactive_reference: 'References To Inactive Records',
  retired_script_path: 'Retired Script Paths',
  unmentioned_record: 'Accepted Traps And Scripts Not Mentioned (informational)',
});

function findingLine(item) {
  const where = item.path ? `${item.path}:${item.line} ` : '';
  const replaced = item.replaced_by?.length ? ` Replaced by ${item.replaced_by.map((id) => `\`${id}\``).join(', ')}.` : '';
  const added = item.category === 'stale_block' && (item.record_ids.length > 0 || item.removed_ids.length > 0)
    ? ` Missing: ${item.record_ids.join(', ') || 'none'}; should no longer list: ${item.removed_ids.join(', ') || 'none'}.`
    : '';
  return `- ${where}${item.message}.${replaced}${added}`;
}

export function renderDocsDrift(report) {
  const lines = ['# Project Memory Docs Drift', '', report.notice, ''];
  if (report.docs.length === 0) {
    lines.push('No docs were checked. Pass doc paths, or add README.md, AGENTS.md, CLAUDE.md, or docs/.', '');
  } else {
    lines.push(`Checked ${report.docs.length} doc file(s): ${report.docs.join(', ')}.`, '');
  }

  const driftCount = report.findings.filter((item) => item.severity === 'drift').length;
  const infoCount = report.findings.length - driftCount;
  lines.push(`Result: ${report.drift ? 'drift found' : 'no drift'} (${driftCount} drift, ${infoCount} informational).`, '');

  for (const category of DRIFT_CATEGORIES) {
    const items = report.findings.filter((item) => item.category === category);
    if (items.length === 0) continue;
    lines.push(`## ${SECTION_TITLES[category]}`, '', ...items.map(findingLine), '');
  }

  if ((report.suggestions ?? []).length > 0) {
    lines.push('## Possibly Paraphrased Stale Claims (suggestions)', '');
    lines.push(`Found by meaning (${report.semantic}), not by id or path; they do not count as drift. Check each line and update it or mark it historical.`, '');
    for (const item of report.suggestions) {
      const replaced = item.replaced_by.length > 0 ? ` Replaced by ${item.replaced_by.map((id) => `\`${id}\``).join(', ')}.` : '';
      const ai = item.ai ? ` AI: ${item.ai.verdict} ${item.ai.confidence}.` : '';
      lines.push(`- ${item.path}:${item.line} ${item.message}.${replaced}${ai}`);
    }
    lines.push('');
  }

  if (report.records.length > 0) {
    lines.push('## Cited Records', '', ...report.records.map(recordLine), '');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}
