// Deterministic record ordering and lexical scoring. This is a leaf module so
// search.mjs (filters and entry points), the sqlite-fts retrieval adapter, and
// the embeddings adapter can share one tokenizer, one stemmer, and one scorer
// without an import cycle.
//
// Scoring is BM25F over the record's fields. The previous scorer added a fixed
// bonus for every query token found anywhere in the record as a *substring*,
// which has two failure modes that the pilot hit hard once the ledger passed a
// thousand records (Phase 28, defect D1):
//
//   * no IDF — "what", "is", "the", "live" and "value" each scored as much as
//     `dailyTipCeilingSol`, so a long record that happened to contain many
//     common words outranked the short precise fact that answered the question;
//   * no length normalization — a long statement has more substrings, so long
//     records won by being long, and the effect grew with the corpus.
//
// BM25F fixes both: a term's weight is its inverse document frequency in the
// candidate set, and each field's term frequency is divided by that field's
// length relative to the average. Rare identifiers dominate, stopwords are
// worth nothing, and a short exact fact beats a long loosely related one.
//
// Length normalization has a cost for the opposite shape (Phase 36.2): a record
// that bundles many facts in one statement (a table rendered as one line, a
// multi-sentence summary) is "long", so a short query for one of its facts lost
// to a short record that merely mentioned a word. The statement therefore
// scores as the better of the whole field and its best part; see
// `bestStatementPart`.
//
// Phase 42.7b: documents can be served from the persistent lexical store
// (lexical-store.mjs) instead of being tokenized again in every process; see
// `StoredDocument`.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lexicalStoreKey } from './lexical-store.mjs';

export function recordSortKey(record) {
  return `${record.created_at ?? ''}\0${record.id ?? ''}`;
}

// Code-point order, not localeCompare: the keys are ISO timestamps and ASCII
// ids, where both orders agree (checked on a store of 11,103 records), and
// locale collation made sorting a large ledger a visible share of every hook.
export function compareRecords(left, right) {
  const leftKey = recordSortKey(left);
  const rightKey = recordSortKey(right);
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}

// Each key is built once rather than twice per comparison: building them in
// the comparator was a visible share of every search on a large store (Phase
// 42.6). Same keys, same stable sort, so the same order as compareRecords.
export function sortMemoryRecords(records) {
  const keyed = records.map((record) => ({ key: recordSortKey(record), record }));
  keyed.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  return keyed.map((entry) => entry.record);
}

export const STOPWORDS = new Set([
  'a', 'about', 'after', 'all', 'an', 'and', 'any', 'are', 'as', 'at', 'be', 'because', 'been', 'before', 'but', 'by',
  'can', 'could', 'did', 'do', 'does', 'doing', 'done', 'for', 'from', 'had', 'has', 'have', 'how', 'if', 'in', 'into',
  'is', 'it', 'its', 'not', 'of', 'on', 'only', 'or', 'our', 'should', 'so', 'than', 'that', 'the', 'their', 'then',
  'there', 'these', 'this', 'to', 'up', 'use', 'uses', 'used', 'was', 'we', 'were', 'what', 'when', 'where', 'whether',
  'which', 'while', 'who', 'whom', 'whose', 'why', 'will', 'with', 'without', 'would',
]);

// Longest suffix first, with what replaces it. Kept small and predictable so
// related forms meet: migration, migrations, migrating, migrate -> migrat.
// This is not a full stemmer.
const SUFFIXES = [
  ['ations', 'at'], ['ation', 'at'], ['ings', ''], ['ing', ''], ['ions', ''], ['ion', ''], ['ers', ''], ['er', ''],
  ['ies', 'y'], ['ied', 'y'], ['ed', ''], ['es', ''], ['ly', ''], ['s', ''],
];

export function stemWord(word) {
  for (const [suffix, replacement] of SUFFIXES) {
    if (word.endsWith(suffix) && word.length - suffix.length >= 3) {
      return `${word.slice(0, -suffix.length)}${replacement}`;
    }
  }
  return word.length > 4 && word.endsWith('e') ? word.slice(0, -1) : word;
}

// A stopword as it looks after tokenizing, because the stemmer changes some of
// them: "does" -> "doe", "this" -> "thi", "whose" -> "whos", "where" -> "wher".
// Checking the stem too keeps a question word from becoming a query term.
const STOPWORD_FORMS = new Set([...STOPWORDS, ...[...STOPWORDS].map(stemWord)]);

// Splits a run of letters and digits at camelCase and PascalCase boundaries:
// dailyTipCeilingSol -> daily, Tip, Ceiling, Sol; HTTPServer -> HTTP, Server.
const CAMEL_PART = /[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g;

// One whitespace-separated word, with apostrophes removed (so "wallet's" and
// "wallets" fold together) and surrounding punctuation trimmed. Keeping the
// whole word means `realised-round-trips.mjs`, `pump.fun` and
// `--reserves-concurrency` stay searchable as themselves, while the atoms
// below make them reachable by any of their parts.
function trimWord(word) {
  return word.replace(/['‘’]/g, '').replace(/^[^A-Za-z0-9]+/, '').replace(/[^A-Za-z0-9]+$/, '');
}

// A single letter carries no meaning and matches thousands of records ("s"
// left over from a possessive, "a", "x"); a single digit can be the fact
// ("a 0 rate means unmeasured"), so digits are kept.
function isUseful(token) {
  return token.length > 1 || /\d/.test(token);
}

// Tokens for one text: each whole word, each separator-delimited part, and
// each camelCase atom, all lowercased and stemmed. Order is preserved so
// callers can look for adjacent query terms.
//
// A word's tokens depend on the word alone, and a project corpus repeats its
// words (the pilot: 653k words, 84k distinct, Phase 42.6), so each distinct
// word is tokenized once per process. The cache is cleared when it grows past
// WORD_CACHE_MAX words, which bounds its memory on any corpus.
const WORD_CACHE_MAX = 200_000;
const wordTokenCache = new Map();

function pushWordTokens(raw, tokens) {
  let cached = wordTokenCache.get(raw);
  if (cached === undefined) {
    cached = wordTokens(raw);
    if (wordTokenCache.size >= WORD_CACHE_MAX) wordTokenCache.clear();
    wordTokenCache.set(raw, cached);
  }
  for (const token of cached) tokens.push(token);
}

function wordTokens(raw) {
  const tokens = [];
  const word = trimWord(raw);
  if (word === '') return tokens;
  const whole = word.toLowerCase();
  const wholeStem = stemWord(whole);
  if (isUseful(wholeStem)) tokens.push(wholeStem);
  for (const part of word.split(/[^A-Za-z0-9]+/)) {
    if (part === '') continue;
    const partStem = stemWord(part.toLowerCase());
    if (partStem !== wholeStem && isUseful(partStem)) tokens.push(partStem);
    for (const atom of part.match(CAMEL_PART) ?? []) {
      const stem = stemWord(atom.toLowerCase());
      if (stem !== partStem && isUseful(stem)) tokens.push(stem);
    }
  }
  return tokens;
}

export function tokenize(value) {
  const tokens = [];
  for (const raw of String(value ?? '').split(/\s+/)) pushWordTokens(raw, tokens);
  return tokens;
}

// BM25F parameters. k1 controls how fast term frequency saturates; b how hard
// field length is penalised. Field weights say where a match counts most: the
// subject is the fact's own name, tags are curated, the statement is the fact,
// and an evidence quote is supporting text that often repeats the statement.
const K1 = 1.2;
const B = 0.6;
const FIELD_WEIGHTS = Object.freeze({ subject: 4, tags: 3, statement: 2, quote: 1, meta: 1 });
const FIELDS = Object.freeze(Object.keys(FIELD_WEIGHTS));
// Token sequences per document in the lexical store, in FIELDS order.
export const LEXICAL_FIELD_COUNT = FIELDS.length;

// Version stamp for stored documents: a hash of this module and the store
// module, so any edit to the tokenizer, stemmer, or scorer discards every
// stored document instead of serving tokens the new code would not produce.
// Read once per process (the pattern of validationVersionOf).
let lexicalVersionValue = null;
export async function lexicalVersion() {
  if (lexicalVersionValue === null) {
    const dir = dirname(fileURLToPath(import.meta.url));
    const hash = createHash('sha256');
    for (const name of ['lexical.mjs', 'lexical-store.mjs']) hash.update(name).update('\0').update(await readFile(join(dir, name)));
    lexicalVersionValue = hash.digest('hex');
  }
  return lexicalVersionValue;
}

// Phase 36.2: a statement part (a sentence, a "; " clause, or a table-row
// segment between "|" cells) is scored with the statement's own formula but its
// own length, then discounted by PART_WEIGHT so a whole-field match with the
// same evidence still wins a tie. An internal constant, not a policy key: it
// only needs to keep a part from beating a record that matches the same words
// across its whole statement. Parts under three words are dropped (a fragment
// such as "300" or "yes" is not a fact) and at most MAX_PARTS are kept per
// record so a pasted table cannot make scoring unbounded.
const PART_WEIGHT = 0.9;
const MIN_PART_WORDS = 3;
const MAX_PARTS = 40;

// A part ends after a word that ends a sentence or a ";" clause, and at a
// table-cell "|" (a word that starts or ends with one). Working on whitespace
// words, as `tokenize` does, lets a part reuse the statement's own tokens
// instead of tokenizing the text a second time.
const PART_END = /[.!?;]$/;

// The word ranges ([from, to) over `words`) of a statement's parts: in order, at
// most MAX_PARTS, each with at least MIN_PART_WORDS words that are not bare
// separators. Fewer than two parts means none: the only part is the whole field.
function partRanges(words) {
  const ranges = [];
  let from = 0;
  let count = 0;
  const close = (to) => {
    if (count >= MIN_PART_WORDS) ranges.push([from, to]);
    from = to;
    count = 0;
  };
  for (let index = 0; index < words.length && ranges.length < MAX_PARTS; index += 1) {
    const word = words[index];
    const pipeBefore = word.startsWith('|');
    if (pipeBefore) close(index);
    if (/[A-Za-z0-9]/.test(word)) count += 1;
    if (word.endsWith('|') || PART_END.test(word)) close(index + 1);
  }
  if (ranges.length < MAX_PARTS) close(words.length);
  return ranges.length < 2 ? [] : ranges;
}

const wordsOf = (text) => String(text ?? '').split(/\s+/).filter((word) => word !== '');

// The statement's parts as text, for tests and callers that want to see them.
export function statementParts(statement) {
  const words = wordsOf(statement);
  return partRanges(words).map(([from, to]) => words.slice(from, to).join(' ').replace(/^[|\s]+|[;|\s]+$/g, ''));
}

// A record's text split by field. `meta` carries the id, type, and scope so an
// id or a type name still finds its record, and the heading path a document
// fact was read under (`section`): heading words help recall without
// outweighing the fact's own subject.
export function recordFields(record) {
  return {
    subject: String(record.subject ?? ''),
    statement: String(record.statement ?? ''),
    tags: (record.tags ?? []).join(' '),
    quote: (record.evidence ?? []).map((entry) => `${entry.ref ?? ''} ${entry.quote ?? ''}`).join(' '),
    meta: `${record.id ?? ''} ${record.type ?? ''} ${record.scope ?? ''} ${record.section ?? ''}`,
  };
}

// Documents built for a record object, keyed by the exact field text they
// were built from. Auto-review ranks the whole corpus once per candidate
// (the duplicate check), and re-tokenizing every record each time made a
// review of a few thousand candidates run for many minutes. A record changed
// in place gets new field text and so a new document; a record that is no
// longer referenced is collected with its entry.
const documentCache = new WeakMap();

// With a `store`, a record not cached in this process is looked up by a hash
// of its field text; a miss is built as always and added to the store, which
// the caller persists. A stored document answers exactly like a built one.
const fieldKeyOf = (fields) => FIELDS.map((field) => fields[field]).join('\u0001');

// The store key documentOf uses for a record, so callers can mark its row used.
export const lexicalStoreKeyOf = (record) => lexicalStoreKey(fieldKeyOf(recordFields(record)));

function documentOf(record, store = null) {
  const fields = recordFields(record);
  const key = fieldKeyOf(fields);
  const cached = documentCache.get(record);
  if (cached && cached.key === key) return cached.document;
  let document;
  if (store) {
    const storeKey = lexicalStoreKey(key);
    const found = store.lookup(storeKey);
    if (found) {
      document = new StoredDocument(store, found);
    } else {
      const { tokensByField, parts } = tokenizeFields(fields);
      document = documentFrom(tokensByField, parts);
      store.add(storeKey, FIELDS.map((field) => tokensByField[field]), parts.flat());
    }
  } else {
    document = buildDocument(fields);
  }
  documentCache.set(record, { key, document });
  return document;
}

// Tokens per field and the statement's part ranges ([start, end) token
// indexes); the one place text becomes tokens.
function tokenizeFields(fields) {
  const tokensByField = {};
  let parts = [];
  for (const field of FIELDS) {
    let tokens;
    if (field === 'statement') {
      // Tokenized word by word so each part's tokens are a slice of the
      // field's own (see PART_END). `ends[i]` is the token count after word i.
      tokens = [];
      const words = wordsOf(fields.statement);
      const ends = words.map((word) => {
        pushWordTokens(word, tokens);
        return tokens.length;
      });
      // Token index ranges, sliced only when the record is scored (partsOf).
      parts = partRanges(words).map(([from, to]) => [from === 0 ? 0 : ends[from - 1], ends[to - 1]]);
    } else {
      tokens = tokenize(fields[field]);
    }
    tokensByField[field] = tokens;
  }
  return { tokensByField, parts };
}

function buildDocument(fields) {
  const { tokensByField, parts } = tokenizeFields(fields);
  return documentFrom(tokensByField, parts);
}

function documentFrom(tokensByField, parts) {
  const counts = new Map();
  const lengths = {};
  for (const field of FIELDS) {
    const tokens = tokensByField[field];
    lengths[field] = tokens.length;
    for (const token of tokens) {
      const entry = counts.get(token) ?? {};
      entry[field] = (entry[field] ?? 0) + 1;
      counts.set(token, entry);
    }
  }
  // Phrase pairs and part term counts are not kept on the document: scoring
  // finds them per query (see scoreDocument), so nothing query-shaped lives
  // here between searches.
  return {
    counts,
    lengths,
    subjectTokens: tokensByField.subject,
    statementTokens: tokensByField.statement,
    // [start, end) token ranges of the statement's parts.
    partRanges: parts,
  };
}

const FIELD_INDEX = Object.freeze(Object.fromEntries(FIELDS.map((field, index) => [field, index])));

// A document read from the lexical store: the same shape the scorer reads from
// a built one (`lengths`, `counts`, `partRanges`, and the token view of
// `tokenView`), so scoring cannot tell them apart and answers match bit for
// bit. What differs is cost: nothing is tokenized, no per-token Map is built
// (a term's counts are found by scanning the document's few hundred ids when
// asked for), and token strings are never rebuilt: phrase and part scoring
// compare token ids. `sequences` are views into the store's shared data:
// read only.
class StoredDocument {
  constructor(store, { sequences, ranges }) {
    this.store = store;
    this.sequences = sequences;
    this.lengths = Object.fromEntries(FIELDS.map((field, index) => [field, sequences[index].length]));
    this.counts = new StoredCounts(store, sequences);
    this.rawRanges = ranges;
    this.partRangesCache = null;
  }

  // [[start, end], ...] from the flat stored list.
  get partRanges() {
    if (this.partRangesCache === null) {
      this.partRangesCache = [];
      for (let index = 0; index + 1 < this.rawRanges.length; index += 2) this.partRangesCache.push([this.rawRanges[index], this.rawRanges[index + 1]]);
    }
    return this.partRangesCache;
  }
}

// The `counts` of a StoredDocument: `get(term)` is { [field]: tf } for the
// fields that hold the term (undefined when none does), `keys()` yields each
// distinct token once, as the Map of a built document does.
class StoredCounts {
  constructor(store, sequences) {
    this.store = store;
    this.sequences = sequences;
  }

  get(term) {
    const id = this.store.tokenId(term);
    if (id === undefined) return undefined;
    let entry;
    for (let index = 0; index < FIELDS.length; index += 1) {
      let tf = 0;
      for (const candidate of this.sequences[index]) if (candidate === id) tf += 1;
      if (tf > 0) (entry ??= {})[FIELDS[index]] = tf;
    }
    return entry;
  }

  *keys() {
    const seen = new Set();
    for (const sequence of this.sequences) {
      for (const id of sequence) {
        if (seen.has(id)) continue;
        seen.add(id);
        yield this.store.token(id);
      }
    }
  }
}

// The subject and statement token sequences of a document with a function that
// turns a query term into the item those sequences hold: the token string for a
// built document, the store's token id for a stored one (-1 when the store has
// never seen the token, which no sequence holds). Both kinds answer the same
// scans the same way, because ids and strings are in one-to-one correspondence.
function tokenView(document) {
  if (document instanceof StoredDocument) {
    const { store, sequences } = document;
    return { subject: sequences[FIELD_INDEX.subject], statement: sequences[FIELD_INDEX.statement], keyOf: (term) => store.tokenId(term) ?? -1 };
  }
  return { subject: document.subjectTokens, statement: document.statementTokens, keyOf: (term) => term };
}

// Counts of the query terms (by index into the query's `keys`) among the
// tokens [from, to) of `sequence`. Only the query's few terms are asked about,
// so one pass over the range replaces a Map of every token.
function countTerms(sequence, from, to, indexByKey, termCount) {
  const counts = new Array(termCount).fill(0);
  for (let position = from; position < to; position += 1) {
    const index = indexByKey.get(sequence[position]);
    if (index !== undefined) counts[index] += 1;
  }
  return counts;
}

// Marks in `matched` the query pairs (index p: sequence[p], sequence[p + 1])
// that occur as adjacent tokens within [from, to) of `tokens`. `pairsByFirst`
// maps a pair's first key to the indexes of the query pairs that start with it.
function markPairs(tokens, from, to, pairsByFirst, pairKeys, matched) {
  for (let position = from; position + 1 < to; position += 1) {
    const candidates = pairsByFirst.get(tokens[position]);
    if (candidates === undefined) continue;
    for (const pair of candidates) if (pairKeys[pair + 1] === tokens[position + 1]) matched[pair] = 1;
  }
}

// Query terms: distinct stems, stopwords dropped when anything else remains,
// so "What is dailyTipCeilingSol?" ranks on the identifier alone.
export function queryTerms(query) {
  const tokens = tokenize(query);
  const content = tokens.filter((token) => !STOPWORD_FORMS.has(token));
  const kept = content.length > 0 ? content : tokens;
  return { terms: [...new Set(kept)], sequence: kept };
}

// How much a whole-phrase match is worth, as a multiplier on the BM25F score.
const PHRASE_BONUS = 0.6;

// A retired record answers "do not use this", which is worth returning and is
// never the answer to "how do I do this". Search keeps retired records
// eligible on purpose (they are the warning), so relevance alone decided the
// order, and a short retired record could outrank the current tool for the
// same words: "scripts/old-migrate.sh ... is retired" above "run
// scripts/migrate.mjs --plan" for "migrating the schema". Halving its score
// keeps it in the answer and out of the lead.
const RETIRED_WEIGHT = 0.5;

function statusWeight(record) {
  return record.status === 'retired' ? RETIRED_WEIGHT : 1;
}

// Prepared corpus statistics: document frequency per term and average length
// per field, computed over exactly the records being ranked.
// `postings` maps each term to the positions (in `records`) of the records
// that hold it, so a ranking scores only records that can score above 0.
export function prepareCorpus(records, { store = null } = {}) {
  const documents = new Map();
  const frequency = new Map();
  const postings = new Map();
  const totals = Object.fromEntries(FIELDS.map((field) => [field, 0]));
  // Documents served by `store` are counted by token id (no strings, no
  // per-document Map): `marker[id] === position + 1` means the id was already
  // counted for this record, so each distinct id is counted once, as the
  // string path counts each distinct token once. Ids are merged into
  // `frequency` and `postings` by token afterwards.
  let marker = new Int32Array(store ? store.vocabSize : 0);
  const frequencyById = [];
  const postingsById = [];
  records.forEach((record, position) => {
    const document = documentOf(record, store);
    documents.set(record.id, document);
    for (const field of FIELDS) totals[field] += document.lengths[field];
    if (store && document.store === store) {
      const stamp = position + 1;
      for (const sequence of document.sequences) {
        for (const id of sequence) {
          if (id >= marker.length) {
            const grown = new Int32Array(Math.max(store.vocabSize, id + 1));
            grown.set(marker);
            marker = grown;
          }
          if (marker[id] === stamp) continue;
          marker[id] = stamp;
          frequencyById[id] = (frequencyById[id] ?? 0) + 1;
          (postingsById[id] ??= []).push(position);
        }
      }
      return;
    }
    for (const token of document.counts.keys()) {
      frequency.set(token, (frequency.get(token) ?? 0) + 1);
      const list = postings.get(token);
      if (list) list.push(position);
      else postings.set(token, [position]);
    }
  });
  // A token may come from both paths (a stored and a freshly built document);
  // postings stay in record order either way.
  frequencyById.forEach((count, id) => {
    if (count === undefined) return;
    const token = store.token(id);
    const existing = postings.get(token);
    frequency.set(token, (frequency.get(token) ?? 0) + count);
    postings.set(token, existing ? existing.concat(postingsById[id]).sort((left, right) => left - right) : postingsById[id]);
  });
  const size = Math.max(records.length, 1);
  const average = Object.fromEntries(FIELDS.map((field) => [field, Math.max(totals[field] / size, 1)]));
  return { documents, frequency, postings, average, size: records.length };
}

function inverseDocumentFrequency(corpus, term) {
  const df = corpus.frequency.get(term) ?? 0;
  if (df === 0) return 0;
  return Math.log(1 + (corpus.size - df + 0.5) / (df + 0.5));
}

// Share of adjacent query-term pairs that also appear adjacent in the record's
// text: the subject and statement as one flow (a pair may span the boundary),
// or the subject and one statement part, each checked on its own. Rewards
// "daily tip ceiling" over two records that mention "daily" and "ceiling" in
// unrelated sentences. The query's pairs are looked up while scanning the
// token ranges once, instead of building every pair string of the record: the
// same pairs are found, so the same share results. `part` is the winning
// statement part ({ from, to }) or null.
function phraseCoverage(view, sequence, part) {
  if (sequence.length < 2) return 0;
  const pairKeys = sequence.map(view.keyOf);
  const pairsByFirst = new Map();
  for (let pair = 0; pair < pairKeys.length - 1; pair += 1) {
    const list = pairsByFirst.get(pairKeys[pair]);
    if (list) list.push(pair);
    else pairsByFirst.set(pairKeys[pair], [pair]);
  }
  const matched = new Uint8Array(pairKeys.length - 1);
  markPairs(view.subject, 0, view.subject.length, pairsByFirst, pairKeys, matched);
  if (part) {
    markPairs(view.statement, part.from, part.to, pairsByFirst, pairKeys, matched);
  } else {
    markPairs(view.statement, 0, view.statement.length, pairsByFirst, pairKeys, matched);
    // The pair that spans the subject's last and the statement's first token.
    if (view.subject.length > 0 && view.statement.length > 0) {
      const last = view.subject[view.subject.length - 1];
      const candidates = pairsByFirst.get(last);
      if (candidates) for (const pair of candidates) if (pairKeys[pair + 1] === view.statement[0]) matched[pair] = 1;
    }
  }
  let count = 0;
  for (const flag of matched) count += flag;
  return count / (sequence.length - 1);
}

function bm25Norm(corpus, field, length) {
  return 1 - B + (B * length) / corpus.average[field];
}

// Statement-only saturated score of one candidate (the whole field, or a part
// weighted by PART_WEIGHT): the sum over query terms of idf * tf'/(k1 + tf').
function statementScore(terms, idfs, weights) {
  let score = 0;
  for (let index = 0; index < terms.length; index += 1) {
    const weighted = weights[index];
    if (weighted > 0) score += idfs[index] * (weighted / (K1 + weighted));
  }
  return score;
}

// The statement part that beats the whole statement field for this query, as
// per-term weighted frequencies (already multiplied by PART_WEIGHT) and the
// part's token range; null when the whole field scores at least as well, so
// short records and records with no standout clause score exactly as before.
// The part is scored with the statement's own formula and average length but
// its own length, which is what keeps a short clause from being diluted by the
// clauses around it. The best part is the one with the highest score over all
// query terms, so terms are never combined from different parts.
//
// Query-scoped: each part's counts cover only the query's terms and come from
// one pass over the part's token range, so nothing is built for terms the query
// does not ask about, and nothing is kept on the document for the next query.
// A part holding no query term scores 0 and can never beat the whole field's
// score (which is at least 0), so it is skipped without computing weights.
function bestStatementPart(corpus, document, terms, idfs, statementCounts, view, indexByKey) {
  const ranges = document.partRanges;
  if (ranges.length === 0) return null;
  const wholeNorm = bm25Norm(corpus, 'statement', document.lengths.statement);
  const whole = terms.map((term) => (FIELD_WEIGHTS.statement * (statementCounts.get(term) ?? 0)) / wholeNorm);
  let best = null;
  let bestScore = statementScore(terms, idfs, whole);
  for (const [start, end] of ranges) {
    const to = Math.min(end, view.statement.length);
    const from = Math.min(start, to);
    const counts = countTerms(view.statement, from, to, indexByKey, terms.length);
    if (!counts.some((count) => count > 0)) continue;
    const norm = bm25Norm(corpus, 'statement', to - from);
    const weights = terms.map((term, index) => (PART_WEIGHT * FIELD_WEIGHTS.statement * counts[index]) / norm);
    const score = statementScore(terms, idfs, weights);
    if (score > bestScore) {
      best = { weights, from, to };
      bestScore = score;
    }
  }
  return best;
}

// BM25F for one prepared document. An empty query scores 1 so every eligible
// record matches, as the previous scorer did. `statusWeight` is applied by
// the callers that hold the record.
export function scoreDocument(corpus, document, { terms, sequence }) {
  if (terms.length === 0) return 1;
  const idfs = terms.map((term) => inverseDocumentFrequency(corpus, term));
  // Term -> statement tf, only for terms the statement holds; parts are only
  // considered when it holds any.
  const statementCounts = new Map();
  let statementHit = false;
  for (const term of terms) {
    const tf = document.counts.get(term)?.statement;
    if (tf) {
      statementCounts.set(term, tf);
      statementHit = true;
    }
  }
  const view = tokenView(document);
  let part = null;
  if (statementHit) {
    const indexByKey = new Map(terms.map((term, index) => [view.keyOf(term), index]));
    part = bestStatementPart(corpus, document, terms, idfs, statementCounts, view, indexByKey);
  }
  let score = 0;
  for (let index = 0; index < terms.length; index += 1) {
    const counts = document.counts.get(terms[index]);
    if (!counts) continue;
    let weighted = 0;
    for (const field of FIELDS) {
      if (field === 'statement' && part) {
        weighted += part.weights[index];
        continue;
      }
      const tf = counts[field];
      if (!tf) continue;
      weighted += (FIELD_WEIGHTS[field] * tf) / bm25Norm(corpus, field, document.lengths[field]);
    }
    if (weighted > 0) score += idfs[index] * (weighted / (K1 + weighted));
  }
  if (score === 0) return 0;
  // The phrase bonus follows the statement text that scored: the winning part
  // when a part won, the whole subject-and-statement flow otherwise.
  return score * (1 + PHRASE_BONUS * phraseCoverage(view, sequence, part));
}

// Records with a positive lexical score, best first, ties in record order.
// `corpus` may be passed when the caller already prepared it for exactly
// these `records` (search.mjs caches one per record list and filter).
//
// `maxTerms` keeps only that many of the query's rarest terms (highest
// inverse document frequency): a whole statement used as a query ("what is
// related to this candidate?") otherwise matches nearly every record, while
// its rare terms decide the ranking anyway. `limit` returns only the best
// `limit` matches, selected without sorting every match.
export function rankLexical(records, query, corpus = prepareCorpus(records), { maxTerms = 0, limit = 0 } = {}) {
  const parsed = rarestTerms(queryTerms(query), corpus, maxTerms);
  // A record without any query term scores 0, so only the records listed
  // under some term are scored (exact, and far cheaper on a large corpus).
  // An empty query matches every record, as scoreDocument says.
  let candidates = records;
  if (parsed.terms.length > 0) {
    const positions = new Set();
    for (const term of parsed.terms) for (const position of corpus.postings.get(term) ?? []) positions.add(position);
    candidates = [...positions].sort((left, right) => left - right).map((position) => records[position]);
  }
  const matches = candidates
    .map((record) => ({ record, score: scoreDocument(corpus, corpus.documents.get(record.id), parsed) * statusWeight(record) }))
    .filter((match) => match.score > 0);
  return limit > 0 && matches.length > limit * 4 ? bestMatches(matches, limit) : matches.sort(byScoreThenRecord);
}

function byScoreThenRecord(left, right) {
  if (right.score !== left.score) return right.score - left.score;
  return compareRecords(left.record, right.record);
}

// The best `limit` matches in rank order: the `limit`-th best score is found
// first, and only matches at or above it are sorted (ties at the cut are kept
// and ordered like a full sort would order them).
function bestMatches(matches, limit) {
  const scores = matches.map((match) => match.score).sort((left, right) => right - left);
  const cut = scores[limit - 1];
  return matches.filter((match) => match.score >= cut).sort(byScoreThenRecord).slice(0, limit);
}

// The query with only its `maxTerms` rarest terms (0 keeps all). The phrase
// sequence keeps the kept terms in their original order. A term no record holds
// is not rare but absent, so it takes no place while any term is known. With
// none known the query stays as it is: an empty one would match every record.
function rarestTerms(parsed, corpus, maxTerms) {
  if (maxTerms <= 0 || parsed.terms.length <= maxTerms) return parsed;
  const known = parsed.terms.filter((term) => corpus.frequency.get(term));
  if (known.length === 0) return parsed;
  const kept = new Set(known
    .sort((left, right) => (corpus.frequency.get(left) ?? 0) - (corpus.frequency.get(right) ?? 0) || (left < right ? -1 : 1))
    .slice(0, maxTerms));
  return { terms: parsed.terms.filter((term) => kept.has(term)), sequence: parsed.sequence.filter((term) => kept.has(term)) };
}
