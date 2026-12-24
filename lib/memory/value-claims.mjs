// What a statement claims numerically, and whether two statements claim
// different things about the same quantity.
//
// One home for the lexical tests three callers share:
//
//   projections.mjs  the accepted-vs-accepted dispute detector (DISPUTED)
//   reconcile.mjs    an accepted fact against what its source doc says now
//   doc-extract-ai.mjs   the extraction gate: does the statement's own claim
//                    live in the lines it cites?
//
// Everything here is pure, deterministic, and lexical. It never decides what a
// sentence means: it compares numbers that carry the same label, and it is
// tuned to stay quiet, because a false contradiction is noise on every boot
// and an agent that learns to ignore the label has lost the one case it was
// built for.
import { STOPWORDS, tokenize } from './lexical.mjs';

export const CLAIM_LIMITS = Object.freeze({
  // Words either side of a number that may name what it measures. Two is the
  // dispute detector's window; reconciliation opens it to `labelWindowWide`,
  // because a doc sentence puts more words between a value and its name than a
  // one-clause fact does.
  labelWindow: 2,
  labelWindowWide: 3,
  minLabelLength: 4,
  // Shared subject words that make two records about the same thing, and the
  // share of statement words they must also have in common.
  minSharedSubjectTerms: 2,
  minStatementOverlap: 0.4,
  minWordLength: 3,
  // Share of the shorter subject's terms the two must have in common before
  // they are about one thing (sharedFocus). Two shared words out of five is
  // two neighbours in one family, not one subject.
  minSubjectCoverage: 0.6,
  // An identifier length worth treating as a configuration key, and how many
  // of a record's keys are compared.
  minKeyLength: 6,
  keysPerRecord: 6,
});

const NUMBER_WORD = /^\d+(?:\.\d+)?%?$/;
const LABEL_WORD = /^[a-z][a-z-]+$/;
const DATE_OR_TIMESTAMP = /\d{4}-\d{2}-\d{2}(?:[t ][\d:.]+z?)?|\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?z?/gi;

// Words that sit next to a number without naming what it measures. The
// lexical stopword list covers the articles and prepositions; these are the
// adverbs, quantifiers, and bare verbs that a short window picks up.
const NOT_A_QUANTITY_LABEL = new Set([
  'about', 'above', 'across', 'again', 'against', 'almost', 'already', 'also', 'always', 'another', 'approximately',
  'around', 'because', 'been', 'being', 'below', 'between', 'both', 'each', 'either', 'else', 'estimated', 'even',
  'ever', 'every', 'exactly', 'first', 'gives', 'give', 'here', 'however', 'instead', 'just', 'last', 'least', 'less',
  'like', 'made', 'make', 'many', 'means', 'measured', 'more', 'most', 'much', 'must', 'near', 'nearly', 'needs',
  'never', 'next', 'often', 'once', 'other', 'over', 'past', 'reached', 'roughly', 'same', 'says', 'second', 'set',
  'sets', 'since', 'some', 'still', 'such', 'take', 'takes', 'than', 'them', 'they', 'those', 'three', 'through',
  'today', 'under', 'until', 'upon', 'very', 'were', 'when', 'where', 'whether', 'while', 'within', 'yet',
]);

export function isQuantityLabel(word) {
  return LABEL_WORD.test(word) && word.length >= CLAIM_LIMITS.minLabelLength
    && !STOPWORDS.has(word) && !NOT_A_QUANTITY_LABEL.has(word);
}

// A number's unit: the trailing `%` or nothing. Only values in the same unit
// can disagree.
export function unitOf(value) {
  return value.endsWith('%') ? '%' : '';
}

// Units a number can be stated in, in any project. A quantity in minutes and a
// quantity with no unit at all are not the same quantity, whatever word they
// share: on the pilot "rent residue of 0.013625 [SOL]" and "rent refunds ~70
// minutes after close" were read as one setting with two values. Only these
// words count, so a project's own nouns ("0.02 SOL ticket" against "0.30
// ticket") still compare as the same quantity, which is the case the detector
// exists for.
const UNIT_WORDS = new Set([
  'ms', 'msec', 'msecs', 'millisecond', 'milliseconds', 's', 'sec', 'secs', 'second', 'seconds',
  'min', 'mins', 'minute', 'minutes', 'hr', 'hrs', 'hour', 'hours', 'day', 'days', 'week', 'weeks',
  'month', 'months', 'year', 'years', 'b', 'kb', 'mb', 'gb', 'tb', 'kib', 'mib', 'gib', 'byte', 'bytes',
  'px', 'em', 'rem', 'ms.', 'am', 'pm',
]);

// Numbers in a statement, each with the content words near it. Dates, clock
// times, and thousands separators are normalised away first: "since
// 2026-09-20" is not a quantity and "52,002" is one number, not two.
export function quantityClaims(text, { window = CLAIM_LIMITS.labelWindow } = {}) {
  const words = String(text ?? '').toLowerCase()
    .replace(DATE_OR_TIMESTAMP, ' ')
    .replace(/(\d),(\d{3})\b/g, '$1$2')
    .split(/[^a-z0-9.%-]+/)
    .filter(Boolean);
  const labels = new Map();
  const values = new Set();
  const units = new Map();
  words.forEach((word, index) => {
    if (!NUMBER_WORD.test(word)) return;
    values.add(word);
    const next = words[index + 1];
    const unit = next !== undefined && UNIT_WORDS.has(next) ? next : '';
    const seen = units.get(word) ?? new Set();
    seen.add(unit);
    units.set(word, seen);
    for (let step = 1; step <= window; step += 1) {
      for (const at of [index - step, index + step]) {
        if (at < 0 || at >= words.length || !isQuantityLabel(words[at])) continue;
        const bucket = labels.get(words[at]) ?? new Set();
        bucket.add(word);
        labels.set(words[at], bucket);
      }
    }
  });
  return { labels, values, units };
}

// Do these two sides state their numbers in the same unit? Both sides with no
// unit word is the ordinary case and counts as the same.
function unitsAgree(left, right, leftValues, rightValues) {
  const of = (claims, list) => {
    const found = new Set();
    for (const value of list) for (const unit of claims.units?.get(value) ?? ['']) found.add(unit);
    return found;
  };
  const here = of(left, leftValues);
  const there = of(right, rightValues);
  for (const unit of here) if (there.has(unit)) return true;
  return false;
}

// Every labelled quantity the two statements give different values for, most
// specific label first (fewest values on either side). A statement that also
// mentions the other's value is describing a change, not contradicting it, so
// values the other side mentions anywhere are dropped from both.
export function numericDisagreements(left, right) {
  const found = [];
  for (const label of [...left.labels.keys()].sort()) {
    const leftValues = left.labels.get(label);
    const rightValues = right.labels.get(label);
    if (!rightValues) continue;
    for (const unit of ['', '%']) {
      const leftOnly = [...leftValues].filter((value) => unitOf(value) === unit && !right.values.has(value)).sort();
      const rightOnly = [...rightValues].filter((value) => unitOf(value) === unit && !left.values.has(value)).sort();
      if (leftOnly.length > 0 && rightOnly.length > 0 && unitsAgree(left, right, leftOnly, rightOnly)) {
        found.push({ label, left: leftOnly, right: rightOnly });
      }
    }
  }
  return found.sort((a, b) => (a.left.length + a.right.length) - (b.left.length + b.right.length) || a.label.localeCompare(b.label));
}

// Labelled quantities where `right` carries a value `left` does not. Weaker
// than a disagreement and directional: it is what a doc sentence looks like
// when it restates the old number and gives the new one in the same breath
// ("= 4.45 SOL (4.75 while both wallets were on)"), which reads as a
// contradiction to nobody and supersedes the old fact all the same.
export function addedValues(left, right) {
  const found = [];
  for (const label of [...right.labels.keys()].sort()) {
    const leftValues = left.labels.get(label);
    if (!leftValues) continue;
    for (const unit of ['', '%']) {
      const added = [...right.labels.get(label)].filter((value) => unitOf(value) === unit && !left.values.has(value)).sort();
      const had = [...leftValues].filter((value) => unitOf(value) === unit).sort();
      if (added.length > 0 && had.length > 0 && unitsAgree(left, right, had, added)) {
        found.push({ label, left: had, right: added });
      }
    }
  }
  return found.sort((a, b) => (a.left.length + a.right.length) - (b.left.length + b.right.length) || a.label.localeCompare(b.label));
}

// The unit each number is WRITTEN in: the `%` suffix or the word right after
// it, whatever that word is. Stricter than `UNIT_WORDS` above on purpose, and
// used only where a wrong match is expensive: the live-state gate
// (reconcile-ai.mjs), which must not read "2,074,080 lamports" and "0.00204
// SOL" - the same rent, twice - as a value that changed. The dispute detector
// keeps the generic list, because there "0.02 SOL ticket" and "0.30 ticket"
// have to compare.
const NUMBER_WITH_UNIT = /(\d+(?:[.,]\d+)*)\s*(%|[a-z]{2,12})?/gi;

export function writtenUnits(text) {
  const units = new Map();
  for (const match of String(text ?? '').matchAll(NUMBER_WITH_UNIT)) {
    const value = Number.parseFloat(match[1].replace(/,/g, ''));
    if (!Number.isFinite(value)) continue;
    const key = String(value);
    const seen = units.get(key) ?? new Set();
    seen.add((match[2] ?? '').toLowerCase());
    units.set(key, seen);
  }
  return units;
}

// ---------------------------------------------------------------------------
// Is this the same subject?

// The content words of a subject. A bare number is not one of them: a subject
// that carries a date or a value ("... the read 2026-09-15", "ticket 0.30")
// yields "2026" and "30", and two records sharing nothing but those were being
// read as two claims about one thing (Phase 33 finding c).
export function subjectTerms(record) {
  return new Set(String(record?.subject ?? '').toLowerCase().split(/[^a-z0-9]+/)
    .filter((word) => word.length >= CLAIM_LIMITS.minWordLength && !STOPWORDS.has(word) && !/^\d+$/.test(word)));
}

export function subjectWords(record) {
  return String(record?.subject ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

export function contentWords(text) {
  return new Set(tokenize(text).filter((word) => word.length >= CLAIM_LIMITS.minWordLength && !STOPWORDS.has(word)));
}

// Share of distinct content words the two statements have in common, as a
// fraction of the smaller one. Two records about the same live setting say
// most of the same things about it; two records that merely share a word in
// their subjects do not.
export function statementOverlap(left, right) {
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return shared / Math.min(left.size, right.size);
}

export function sharedWords(left, right) {
  return [...left].filter((word) => right.has(word));
}

// Two subjects that open with the same several words are rows of one table,
// not two claims about one thing: "3. era boundaries - newest first: <one
// timestamp>" beside the same heading with another timestamp, or two lines of
// a doc's operator checklist. Their numbers differ because they are different
// rows.
export const SIBLING_HEADING_WORDS = 3;

// Do the two subjects lead with the same word? A subject that opens with the
// thing it is about - a component, a wallet, a table, a host - names it there,
// and two different leads are two different things however much of the rest
// they share: "host alpha: replay pass ... 313 legs" and "host beta: replay
// pass ... 300 legs" share four subject words and disagree about nothing.
export function sameLeadSubject(left, right) {
  if (left.length === 0 || right.length === 0) return true;
  return left[0] === right[0];
}

export function sharedHeadingLength(left, right) {
  let length = 0;
  while (length < left.length && length < right.length && left[length] === right[length]) length += 1;
  return length;
}

// ---------------------------------------------------------------------------
// The same subject, or the same configuration key
//
// Two shared subject words are not a shared subject. On the pilot they paired a
// crash-loop rule with a table of bucket values, a verdict rule at 600 closed
// positions with the checkpoint rule at 300, and two timeout readings of one
// socket that differ in a decimal place - all true, none of them disagreeing
// with anything (Phase 33 finding c). Before two records may be called
// disputed, one of these has to hold:
//
//   the same configuration key   both write the same dotted key, flag, or
//                                environment name as code, which is as
//                                unambiguous as a shared subject gets;
//   the same subject             the words they share cover most of the
//                                shorter subject, so what is left over is
//                                wording rather than a second thing.
//
// A shared bare number is never enough (subjectTerms drops them).

// Configuration keys a record commits to: `landing.shares.d`, `--apply`,
// `DATABASE_URL`. Only what it writes AS CODE, because a dotted word in prose
// is a venue or a host, not a setting, and a document mentions those on every
// other line.
const FILE_SUFFIX = /\.(?:md|mdx|txt|json|ya?ml|toml|ini|env|mjs|cjs|jsx?|tsx?|py|rb|go|rs|java|kt|sh|bash|zsh|sql|html?|css|lock)$/i;

export function configKeys(record) {
  const text = `${record?.statement ?? ''} ${(record?.evidence ?? []).map((entry) => entry.quote ?? '').join(' ')}`;
  const keys = new Set();
  const structured = (identifier) => identifier.length >= CLAIM_LIMITS.minKeyLength
    // A plain word in backticks is not a setting either. `processed` names a
    // consistency level in one project and a column in another, and the
    // documents that mention it mention it everywhere; a key has structure -
    // a dot, a slash, a dash, an underscore, or a leading flag.
    && /[./_-]/.test(identifier)
    // A key has no spaces. `stopLossExitReturn 0.4` is a key AND its value, and
    // treating the pair as one key made two records that merely quote the same
    // setting-with-value read as claims about one thing.
    && !/\s/.test(identifier)
    // A file name is not a setting. Every document names its neighbours, and
    // "this document names `traps.md` on a later line" says nothing about
    // whether the fact still holds.
    && !FILE_SUFFIX.test(identifier);
  for (const identifier of codeTerms(text)) {
    if (!structured(identifier)) continue;
    keys.add(identifier);
    // A document writes `landing.shares` where the record wrote
    // `landing.shares.d`, so the parent counts as the same key.
    const parent = identifier.replace(/\.[^.]+$/, '');
    if (parent !== identifier && structured(parent)) keys.add(parent);
  }
  return [...keys].sort().slice(0, CLAIM_LIMITS.keysPerRecord);
}

// The keys that NAME a setting: a dotted path or an underscored environment
// name. A bare flag is not one. `--apply` is written by every script a runbook
// documents, and two records that share nothing but that flag are not two
// claims about one setting - on the pilot it paired a wallet's seed change with
// a bidding policy. Flags stay in `configKeys`, where the question is only
// whether a document dates a later line mentioning them.
export function settingKeys(record) {
  return configKeys(record).filter((key) => /[._]/.test(key) && !key.startsWith('--'));
}

export function sharedConfigKeys(left, right) {
  const keys = new Set(settingKeys(right));
  return settingKeys(left).filter((key) => keys.has(key));
}

// Do the two subjects name the same thing? The shared terms must cover
// `minSubjectCoverage` of the shorter subject.
export function sameSubjectFocus(leftTerms, rightTerms) {
  const shared = sharedWords(leftTerms, rightTerms).length;
  if (shared < CLAIM_LIMITS.minSharedSubjectTerms) return false;
  const smaller = Math.min(leftTerms.size, rightTerms.size);
  return smaller > 0 && shared / smaller >= CLAIM_LIMITS.minSubjectCoverage;
}

// The same setting, by either route. `left` and `right` are records.
export function sharedFocus(left, right) {
  if (sharedConfigKeys(left, right).length > 0) return true;
  return sameSubjectFocus(subjectTerms(left), subjectTerms(right));
}

// Two records about two different tools. A `script` or `workflow` record states
// what ONE file does; two of them citing different files and quoting different
// numbers are two tools, not a disagreement. On the pilot the deploy scripts of
// two different wallets were reported as disputing each other's ticket size.
const COMMAND_TYPES = new Set(['script', 'workflow']);

function citedFiles(record) {
  return new Set((record?.evidence ?? [])
    .filter((entry) => entry.kind === 'file' || entry.kind === 'test')
    .map((entry) => String(entry.ref ?? '').replace(/(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)$/, ''))
    .filter(Boolean));
}

// Each names a file the other does not. Both also cite the document that
// mentions them, which is why "no file in common" is the wrong test: two deploy
// scripts described by one runbook share the runbook and nothing else.
export function differentTools(left, right) {
  if (!COMMAND_TYPES.has(left?.type) || !COMMAND_TYPES.has(right?.type)) return false;
  const here = citedFiles(left);
  const there = citedFiles(right);
  if (here.size === 0 || there.size === 0) return false;
  return [...here].some((path) => !there.has(path)) && [...there].some((path) => !here.has(path));
}

// ---------------------------------------------------------------------------
// Claim terms: what a statement commits to that a quote must carry
//
// The extraction gate (doc-extract-ai.mjs). A model that quotes one sentence
// faithfully and then adds "...for all 8 wallets, since 2026-08-18" has
// written a fact the project cannot check: the quote verifies, the trailer is
// invented. These are the terms an engineer would check a claim by - numbers,
// dates, identifiers, flags, and paths - and every one of them must appear in
// the lines the fact cites.
const CODE_SPAN = /`([^`]+)`/g;
const FLAG = /(?:^|[\s("'])(--[a-z][\w-]*)/gi;
const ENV_NAME = /\b([A-Z][A-Z0-9]*_[A-Z0-9_]+)\b/g;
const NUMBER = /(?<![\w.-])(\d+(?:[.,]\d+)*%?)(?![\w-])/g;
// Words a number can be spelled as, so "three routes" in the source covers "3"
// in the statement - and only that number. Matching any spelled word against
// any small number let an invented "8" through on a line that said "one".
const SPELLED_NUMBERS = new Map([
  ['one', 1], ['two', 2], ['three', 3], ['four', 4], ['five', 5], ['six', 6],
  ['seven', 7], ['eight', 8], ['nine', 9], ['ten', 10], ['eleven', 11], ['twelve', 12],
  ['twice', 2], ['double', 2], ['half', 0.5], ['third', 3], ['quarter', 4],
]);

export const CLAIM_TERM_LIMITS = Object.freeze({
  maxTerms: 24,
  minIdentifierLength: 4,
});

function normalizeNumber(value) {
  const bare = value.replace(/,/g, '');
  if (!/^\d+(?:\.\d+)?%?$/.test(bare)) return bare;
  const percent = bare.endsWith('%');
  const numeric = Number.parseFloat(bare);
  if (!Number.isFinite(numeric)) return bare;
  // 0.30 and 0.3 are one claim; 170,000 and 170000 are one number.
  return `${numeric}${percent ? '%' : ''}`;
}

function collect(text, pattern, transform = (value) => value) {
  const found = [];
  for (const match of String(text ?? '').matchAll(pattern)) found.push(transform(match[1]));
  return found;
}

// The checkable terms of a statement: the dates and the numbers it commits to.
// Dates are their own class and are taken out of the text before the numbers
// are read, so "2026-08-18T18:41:12Z" is one claim rather than the numbers 41
// and 12.
export function claimTerms(statement) {
  const raw = String(statement ?? '');
  const dates = new Set(collect(raw, /(\d{4}-\d{2}-\d{2})/g));
  const numbers = new Set(collect(raw.replace(DATE_OR_TIMESTAMP, ' '), NUMBER, normalizeNumber));
  return {
    dates: [...dates].sort(),
    numbers: [...numbers].sort().slice(0, CLAIM_TERM_LIMITS.maxTerms),
  };
}

// The identifiers a text writes AS CODE: a backticked span, a flag, or an
// environment variable name. A configuration key is written as code; a dotted
// word in prose (a venue, a host, "example.com") is usually a name, not a setting,
// which is the difference reconciliation needs when it asks whether a document
// dates a later line about the same key.
export function codeTerms(text) {
  const found = new Set();
  for (const value of [...collect(text, CODE_SPAN), ...collect(text, FLAG), ...collect(text, ENV_NAME)]) {
    const term = String(value).trim().toLowerCase();
    if (term.length >= CLAIM_TERM_LIMITS.minIdentifierLength) found.add(term);
  }
  return [...found].sort();
}

// Claim terms of `statement` that `span` (the text of the lines the fact
// cites) does not carry: the numbers and dates it commits to, each present
// when the span states it in any equivalent spelling.
//
// Identifiers are deliberately NOT part of the gate. Measured against the
// 1,606 accepted AI-extracted facts of the pilot, with every quote re-anchored
// first, gating on them rejected 9.5% of facts and almost all of that was the
// model naming the column, file, or flag the section is about while quoting
// the sentence that states the rule. Numbers and dates alone reject 6.4%, and
// spot checks of those are unambiguous: "change it from 15 to 1" and "the
// 2026-09-11 consolidation" cited to lines that carry neither number nor date.
// The span is the cited LINES, not the 25-word quote inside them, because the
// lines are what evidence verification checks and what the reviewer reads.
// Gating on the quote alone rejects 11.3%, including facts whose cited lines
// state every number they claim.
export function unsupportedClaimTerms(statement, span) {
  const text = String(span ?? '');
  const haystack = ` ${text.toLowerCase()} `;
  const compact = haystack.replace(/[^a-z0-9]+/g, '');
  const words = haystack.replace(/[^a-z0-9]+/g, ' ');
  const spanNumbers = new Set(collect(text.replace(DATE_OR_TIMESTAMP, ' '), NUMBER, normalizeNumber));
  for (const [word, value] of SPELLED_NUMBERS) {
    if (words.includes(` ${word} `) || words.includes(` ${word}s `)) spanNumbers.add(String(value));
  }
  const { dates, numbers } = claimTerms(statement);
  const missing = [];
  // A date counts as stated however the span punctuates it: `2026-09-19` and a
  // tag named `docs-pre-sweep-20260919` are the same day.
  for (const date of dates) if (!text.includes(date) && !compact.includes(date.replace(/-/g, ''))) missing.push(date);
  for (const number of numbers) if (!spanNumbers.has(number)) missing.push(number);
  return missing;
}
