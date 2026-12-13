---
title: "Adoption And Ranking Design"
sidebar_position: 2
---

# Adoption And Ranking Design

:::note
Background reading. This page records why Mnema is built the way it is. You do not need it to use Mnema. "Phase" numbers refer to the order in which the work was done.
:::

This note fixes the contracts behind the adoption and ranking work. A pilot adopted memory on a project that was already running, with about 60 human docs. The import produced 6,610 candidates. Review was oldest-first, one AI call per candidate, and burned a small plan's quota. Search answered present-tense questions with older eras. On a 35-question switch test, accepted memory scored 21/35. Cleaning the whole backlog in simulation reached only 60%, so the limit was ranking and staleness, not volume.

The design has four parts:
- Classify docs so history is not reviewed as facts.
- Trust the sections a team already verifies.
- Review in batches, in priority order.
- Rank by era for questions about the present.

## AI Provider Health (Phase 34)

**Classifying failures.** Every AI call goes through one gate in the reviewer (`ai-health.mjs`), which classifies each failure as one of:

| Class | Effect |
|---|---|
| `quota` | Unavailable until the reset time the provider names, else `auto_review.ai.cooldown_minutes` (default 60) |
| `auth` | Unavailable, same rule as `quota` |
| `failing` | Unavailable for 15 minutes after two failures in a row |
| `timeout` | Never makes the provider unavailable |
| `other` | Never makes the provider unavailable |

**When a provider is unavailable:**
- It is recorded in `.mnema/cache/ai-health.json`.
- It is not called again; callers defer the work.
- `ai status` shows it, and `ai reset` clears it.

**Fallback.** Under `auto`, an unavailable provider is skipped, and a provider that runs out mid-run is replaced once. A pinned provider never falls back.

## Doc Classes (Phase 35)

`doc_import.classes` in policy maps globs to a class. A doc that matches no glob is `default`.

| Class | Import | Review | Read paths |
|---|---|---|---|
| `default` | Extracted into candidate facts (traps, standing rules, decisions, operator actions, live state, results). A table becomes one record. | Yes | As today |
| `archive` | Indexed as section chunks in `.mnema/cache/archive-index.jsonl` (derived, rebuildable, not in the ledger). One chunk per section, split at paragraph and table-row boundaries over 1,200 characters, at most 200 per doc. Each chunk is `{ id, kind: 'archive', doc, section, subject, statement, as_of, ref: 'path:start-end', evidence, doc_sha }`. | Never | Searchable by default (`--no-archive` excludes), labelled `AS OF <date> (archive)` everywhere |
| `transient` | Skipped and reported as `skipped: transient` | Never | Never |

- **Scaffolded defaults** are commented examples only: `archive: ['reports/**', '**/*-report*.md', '**/history*.md']` and `transient: ['**/handoff*.md']`. Existing policies are never changed.
- **A directory matched by an `archive` glob** is scanned even when its name is in the built-in skip list.
- **Archive chunks are never** inbox candidates, review items, reconcile targets, or dispute sides.

## Record Fields

- **`section`** (Phase 34): the heading path a document fact was read under, joined with ` > `, at most 200 characters. It is never part of `subject`.
  - A renamed heading is re-anchored on re-import.
  - A heading whose date or stamp changed is reported as `sections_restamped`.
- **`trusted`** (Phase 35): `{ doc, heading, stamp, verified_at }` on facts read from a trusted section while that section is current. Its `as_of` is empty, which means current.
  - **`row_day`** (Phase 41, optional, `YYYY-MM-DD`): set on a fact read from an applied change row dated after a *stale* section's stamp. Such a record is current while that row still stands after the same stamp.

## Trusted Live-State Sections (Phase 35)

`doc_import.trusted_sections` is a list of `{ doc, heading?, stamp? }`:
- `doc` is a glob.
- `heading` is a regex. When absent, any heading in the doc that carries a stamp counts.
- `stamp` is a regex with named groups `at` and `id`. The default reads `verified <date or time> against <what>`, with the `id` taken from the first of these found after "against" on the heading line: a backticked token, a parenthesised token, a hex-looking token (6 or more hex characters), else the last word. It matches `Service limits — verified 2026-01-10T08:00Z against cfg a1b2c3d`, `… against the box config (`a1b2c3d4`)`, `… verified 2026-01-10 against config a1b2c3d4` and `… against `cfg-17``. A real stamp, `verified 2026-10-06T02:21Z against the box config (`a9fca731`)`, once read `box` as its id under the earlier pattern.

**When a section is current.** It is current while its stamp `at` is newer than every dated change row in the same doc:
- A dated change row is a line that starts with a date (`DATED_ROW`) and says the change took effect: APPLIED, DEPLOYED, DEPLOY, CHANGED, SET or LIVE.
- The first status word on the row decides it: a row whose first one is PENDING, STAGED or PLANNED never outranks a stamp; an APPLIED row whose prose mentions staged work still does (Phase 41).
- An applied row newer than the stamp makes the section stale.

**Effects:**
- **Current section:** its facts get `trusted`, and auto-review accepts them without an AI call, with reason `trusted_section`.
- **Stale section:** its facts are imported as ordinary facts with `as_of` set to the stamp's day.
- **Stamp change on re-import:** every accepted fact that cites the section under the old stamp is retired as a group, and the new section's facts replace them.
  - **Detection:** a record is re-stamped when the doc has a section with the same heading, minus its stamp, under a different stamp id or time. It does not depend on locating the old quote, so a value that changed with the stamp is retired too. A heading that was renamed or lost its stamp is not a re-stamp.
  - **Stale without a re-stamp:** on the next import the accepted records and candidates that carry `trusted` for that doc, heading, and stamp are demoted in place (`trusted` and the `live` tag removed, `as_of` = the stamp's day, nothing else changed). They are not promoted back if the newer row disappears; only a re-stamp trusts a section again.
  - **Ids:** a trusted fact's id includes the doc and stamp, so an unchanged value under a new stamp is a new record rather than a duplicate of the retired one.
  - **Scope:** only `Key: value` list items, lines and table rows (and sub-sections under the stamped heading) are live values, typed `result` and tagged `live` so the briefing's Current State group and reconciliation select them. Everything else in the section follows the ordinary rules.
  - **Value-stating sub-headings (Phase 36.5):** headings are metadata, so in a *current* section a sub-heading (the stamped heading excluded) with a digit and a word besides any date is also a live fact: the statement is the heading text, cited at the heading line, with the section's `trusted` mark. "Roster — 11 workers since 2026-02-02T06:50Z: four hand-managed plus 7 of pool B" therefore answers "how many workers are on the roster now". A "since <date>" in it does not date it (36.3 treats trusted records as current). A stale section's headings stay metadata.
  - **Change rows (Phase 41):** while a section is stale, each applied change row of the doc dated on a later day than the stamp becomes a live `result` (tags `live`, `change-row`, no `as_of`) with `trusted` plus `row_day`. Statement: date, kind, lead sentence, then the shortest sentences that state a value change with an arrow, skipping id-to-id arrows, bounded to 400 characters. At most 50 per doc, newest first, outside the doc's fact cap. Auto-review accepts them without AI while `recheckTrusted` finds the row still applied after the same stamp; `demoteStaleTrusted` skips them; a re-stamp retires them with the old group. The boot card derives one "stale since <day>; re-verify" line per section from accepted `row_day` records, so it reads no doc.
  - **Carry-forward (Phase 41.1b, `importers/carry-forward.mjs`):** a stale section's value draft is touched when an applied row after the stamp contains its label as a stemmed phrase, an identifier-like label token, a config key (or a long camelCase last segment of one), or a section entity it also names (`sectionEntities`: first cells of table body rows, one word of 4+ letters or identifier-like tokens). Untouched drafts become records with `trusted.carried: true` (exclusive with `row_day`), tags `live` + `carried`, no `as_of`; `recheckTrusted(text, entries, trusted, record)` keeps them current while the quote is in the section and no later row touches them; `demoteStaleTrusted` demotes them once one does. Era and currency treat them like current trusted records, and `since-currency` exempts them.
  - **Untrusted records in a stale section (Phase 41.1c):** `demoteStaleTrusted` also takes current records with no `trusted` mark and no `as_of` whose file evidence cites a line inside the stale section's range; when `touchingDays` finds a later applied row touching them (section entities included), they are dated by the stamp through `demoteTrustedRecords` (`stamp: null`). Rules version 44.
  - **Field-level entity touch (Phase 41.1d):** `sectionEntities` also returns `.fields` (stemmed 4+-letter header and body-cell words → column, column 0 excluded). The entity rule in `rowTouches` fires only when the row's fields (from its text) and the value's fields (from its statement) overlap, when either set is empty, or when the row has an entity-wide word (retired, removed, renamed, replaced, drained, paused, swapped, dropped). Label, identifier and config-key rules are unchanged. Rules version 45.
  - **Bold-led sentences (Phase 41.4):** inside a paragraph, a sentence opening with `**label**` and `:`, `.` or ` —` (label 2–12 words) is split from its neighbours and read as `label: rest`, typed by the existing wording rules (untyped → no fact); rules version 43.
  - **Rules version (Phase 41):** `doc-coverage.json` records `rules.version`. A doc read at an older version is read again once by rules only, even if unchanged, so an extractor change reaches docs already imported without re-sending AI sections.
  - **Review:** auto-review re-reads the doc before accepting. If the section is no longer current, the `trusted` mark is removed, `as_of` is set to the stamp's day, and the candidate is reviewed as an ordinary fact.

## Plans Yield To Their Results (Phase 41.2)

`doc-role.mjs` reads a record's doc title (the first segment of `section`) as a `plan` (pre-registration, pre-registered, proposal, plan) or a `result` (results, verdict, findings, outcome, standalone PASS/FAIL; a title with both is a result). Two titles are on one topic when they share an identifier with a letter and a digit, or two tokens of 4+ characters, after stopwords and role words are removed. In `applyCurrency`, a plan with a same-topic result from another doc in the pool takes `retrieval.currency.plan` (0.5) at full strength for every intent, unless `asksForPlan(query)`. Body text is never read, so the rule is cheap and predictable; it cannot help when the result is outside the pool.

## One Answer Per Idea (Phase 41.3)

- **Archived code:** `inventoryKind` returns `code` for an archive chunk whose doc, after one trailing `.txt`, has a code extension; it takes `inventory` (full strength) unless `inventoryExemptions(query).code` (same test as `script`).
- **Diversity (`diversify.mjs`):** after currency, chain heads and refine, before the limit. *Same lines*: an entry whose citation (archive `ref`, else first `path:lines` evidence) overlaps a kept entry's lines in the same file moves below the limit; adjacency does not count. *Per source*: at most `per_source` (default 3) entries per source file in the first `limit` positions. Stable and lossless: demoted entries follow in their order.
- **Measured:** no change at top 3 on the pilot set with cap 3; cap 2 swapped one correct answer for another.

## Review Queue And Batches (Phase 35)

**Deterministic decisions come first, with no AI:**
- A quote that is gone means reject.
- A current trusted section means accept.
- An exact duplicate means merge.
- A low-risk fact the doc importer's rules read, whose statement is the cited text, means accept with reason `verbatim_rule_fact` (`auto_review.verbatim_without_ai`, default true). "Verbatim" is the normalized statement equal to, or contained in, the normalized cited lines (Markdown markers, backticks, bullets, table pipes, whitespace and case ignored), with every evidence entry machine-verified. The fact must carry `rule-extract` and not `ai-extract` and be importer-created; a high-risk type, a guard-gating fact, a supersession and every AI-extracted fact are excluded and still go to the reviewer. A benchmark adoption had 1,047 of 1,602 candidates of this kind.

These run before the AI path and are limited by neither the AI budget nor the per-run `limit`: a scan over the whole inbox finds them, bounded by `auto_review.free_limit` (default 500) and the run's time box. The run summary shows how many candidates were decided deterministically, by the AI reviewer, and deferred.

**Queue order:**
1. corrections
2. trusted and live-state facts
3. trap, invariant (standing rule) and operator_action
4. decision
5. the rest

Within a tier, the newest source doc comes first (its last git commit, one `git log` for all docs per run; the file mtime when it is not in git; `created_at` for a candidate with no file evidence), then the newest `created_at`. A configured `priority.types` is respected as written; the correction and live-state ranks above it, and newest-first inside it, are fixed. The queue is never oldest-first across the inbox.

**Batched review.** Candidates are grouped by doc, in queue order, not by leaf section: grouping by `(doc, leaf section)` averaged about four candidates a call on a traps doc with 300 one-item sections. Each doc's group is sorted by cited start line and packed into consecutive batches of up to `auto_review.ai.batch_size` (default 25) whose combined text stays within `auto_review.ai.batch_max_chars` (default 24000). The text is the union of the cited ranges plus 3 lines either side, merged where they overlap or touch; each range is led by `[section: <heading paths of the candidates in it>]`. A candidate alone in its batch, or whose own range does not fit, is reviewed alone.
- **Request:** `{ kind: 'batch_review', doc, section (the first), sections (all), section_text, candidates: [{ id, type, subject, statement, quote, lines }] }`.
- **Response:** `{ verdicts: [{ id, verdict: 'supports'|'contradicts'|'insufficient', confidence, reason }] }`.
- **Verdict meaning** is the same as a single review: the same thresholds and the same high-risk rule.
- **Fallback:** ids missing from a response, or a malformed response, are reviewed one by one, for the missing ids only.
- **Budget:** `max_reviews_per_run` counts calls, not candidates.
- **Quota during a batch:** an unavailable provider in the middle of a batch defers the rest.

**`import docs --plan`** writes nothing and makes no AI calls. It reports:
- candidates per doc class;
- truncation warnings;
- expected AI calls (extraction chunks plus review calls counted with the same per-doc packing as the real run, after removing trusted facts, exact duplicates and verbatim rule facts);
- provider availability;
- an estimated time.

## Review Speed (Phase 42.1)

Auto-review's duplicate check looks up the related records of each candidate over the same ledger list. On a store of about 5,000 records and 4,400 candidates each lookup re-tokenized and scored the whole corpus, so a 50-item run did not finish in 12 minutes.
- `lexical.mjs` caches each record's tokenized document per record object, keyed by its field text (a changed record is tokenized again), and `prepareCorpus` keeps postings so `rankLexical` scores only records holding a query term (exact: the others score 0).
- `rankLexical(records, query, corpus, { maxTerms, limit })`: `limit` selects the best matches without sorting all of them (same order as a full sort); `maxTerms` keeps the rarest query terms. Auto-review asks with its candidate's 12 rarest terms (`RELATED_QUERY_TERMS`).
- `search.mjs` caches the filtered list and prepared corpus, and `currentAcceptedRecords`, per record list (checked by length).
- Measured on a copy of a live store (no AI, limit 50): the duplicate stage went from 166 s to 30 s and the run now finishes (230 s, 54 items). The rest is the semantic stage, which rewrites the whole embeddings cache file per new vector (next slice). Search answers are unchanged (35/35 identical ranks on the switch set).

## Embeddings Store (Phase 42.2)

- **Format:** `<provider>.vec` is a 16-byte header (magic `AWEV`, version, dimension, a generation id) then little-endian Float32 rows; `<provider>.idx.json` holds `{ schema, provider, dim, generation, rows, garbage, slots: key → row, archive }`. New vectors are appended (the file is first truncated to the index's row count, so a torn append never misaligns rows) and the index is rewritten; pruned rows count as garbage, and the file is compacted when garbage passes half the rows. Reads are memoized per process by path, mtime and size, and a row is decoded on its first lookup (Phase 42.6).
- **Half precision (Phase 42.5):** store version 2 keeps rows as IEEE 754 half precision (2 bytes a value), decoded to Float32 on read; fresh vectors are rounded the same way so a run scores identically before and after caching. Version 1 (Float32) files stay readable, keep their format on append, and are converted by the next rewrite or `embeddings warm`. Cosine scores stay within 1e-3 of Float32; on a copy of a live store the cache went from 46 MB to 24 MB and the whole store to 59 MB, with identical switch-test answers.
- **Migration:** an existing `<provider>.json` is converted once under the lock and deleted; a conversion that fails keeps the JSON and its old code path.
- **Pruning is opt-in:** only `embeddings warm`, which passes every text the project needs, may prune to its set when the store passes `MAX_CACHE_ENTRIES` (20,000). Any other write only adds. Before this, a batched review run pruned the whole search cache once one write pushed the total over the old 10,000 cap.
- **Batching:** auto-review opens the semantic context with a buffer that appends every 100 new vectors and at the end of the run, and embeds the queued candidates' claims and subjects in one batched call before the loop.
- **Stale providers:** `warm` and upkeep delete another provider's cache untouched for 14 days, only while the current provider is available.
- **Measured on a copy of a live store:** embeddings 136 MB → 24 MB (5,894 vectors, plus a 13.7 MB stale provider cache removed); the whole store 207 MB → 94 MB; search answers identical; a no-AI review run 230 s → 170 s, and 99 s on the next run once the semantic vectors are cached (it was spending 1 s per small embeddings request).

## Validated Snapshot (Phase 42.3)

- `validated-snapshot.mjs` writes `cache/validated-snapshot.json` after a load that validated clean: the fingerprint (size, mtime and inode of `events.jsonl`, `inbox.jsonl` and `freshness.jsonl`, plus `VALIDATION_VERSION`, a hash of the modules whose rules decide validity), validity flags, and the dispute map.
- `loadValidatedLedger` and `loadValidatedCorpus` take the fingerprint before reading and after each parse stage; only when both equal the snapshot's do they skip schema validation (with its redaction scan), freshness-event validation and dispute detection. Any change to the files or to those modules is a full load; a load that fails removes the snapshot, so the problem is reported every time. Any read may write the file, `--dry-run` included (the cache is disposable).
- The pre-tool-use hook keeps the last 64 command query vectors in hook state, so a repeated command costs no provider call.
- `compareRecords` orders by code point instead of `localeCompare` (keys are ISO timestamps and ASCII ids; identical order on an 11,103-record store).
- Measured on a copy of a live store, warm: session-start 0.80 s → 0.58 s, pre-tool-use on a Bash command 1.14 s → 0.35 s, on a doc read 0.09 s, `search` 2.5 s → 1.8 s (lexical corpus preparation per process is most of the rest). Answers unchanged.

## Search Speed (Phase 42.6)

A search on the pilot took about 1.2 s. A CPU profile put about 40% of it in preparing the lexical corpus (tokenizing every eligible record and archive chunk), with the rest in decoding the whole embeddings store, copying every candidate for each adapter, a second lexical ranking, and sorting. Each change below leaves the answer exactly as it was.
- **Each distinct word is tokenized once per process.** `lexical.mjs` caches a word's tokens (the pilot's corpus has 653k words, 84k distinct), cleared past 200,000 words.
- **Phrase pairs and statement parts are built on first use.** A document keeps its subject and statement tokens and the parts' token ranges; adjacent pairs and part counts are built only for a record that holds a query term.
- **No second lexical ranking without the index.** With `retrieval.lexical_index` off (the default) there is no FTS5 cross-check, so the corpus-only ranking it compared against is no longer built.
- **No copy of the records for the built-in adapters.** Lexical and embeddings are marked `readOnly` and receive the filtered candidates as they are; custom and command adapters still get their own copy. A test runs both built-ins on deep-frozen records.
- **Adapters run concurrently**, the optional ones started first, so the embeddings provider call overlaps lexical scoring. Reports and fusion keep the configured order.
- **Embedding rows are decoded on demand.** `readBinaryStore` validates every row index on read but decodes a row on its first `get` (the pilot's store holds about 14,000 rows; a search scores about 6,300).
- **Sort keys are built once** per record in `sortMemoryRecords` instead of twice per comparison.
- Measured on a copy of the pilot: old and new runs alternated on a loaded machine (load average 5 to 8), medians: `search` 1.75 s → 1.10 s (21 runs each, CPU 1.99 s → 1.39 s), `boot --task` 1.81 s → 1.21 s, lexical-only search 1.40 s → 0.92 s. The top 10 of 133 rankings (default, lexical-only and historical search, and tool lookup) are identical. Most of what is left is building each record's lexical document per process and reading the JSONL files; a persistent index is the next step.

## Lexical Document Store (Phase 42.7)

Preparing the lexical corpus (tokenizing every eligible record and archive chunk) is the largest cost of a cold search, and it repeats in every process. `lexical-store.mjs` adds a disposable on-disk cache of tokenized documents so that work can be done once. Search now reads it (below).
- **One file**, `cache/lexical-store.bin`, so one atomic rename replaces it and an index and a data file can never disagree. It holds a magic (`AWLX`), a format version, a JSON header (schema, caller version, sequences per document, the shared vocabulary, and a row per document), then little-endian Int32 data: each document's token-id sequences and its range list.
- **Keyed by the text.** A document's key is the base64url sha1 of its text, so an edited record is a new key and a stale row is simply never asked for.
- **Invalidated by version and shape.** The caller passes an opaque `version` (the next slice uses a hash of `lexical.mjs`) and the number of sequences per document. A file that differs in either, or in magic, format, or schema, or that is corrupt (bad JSON, a row pointing past the data), reads as empty with one note; the next write replaces it. A missing file is an empty store with no note. Reading never throws for file content. Big-endian hosts never use the store.
- **Parsed once per process.** The parsed file is memoized by path, mtime, and size; each open still returns its own session with its own used and added sets over the shared data.
- **Persisting.** A session that added documents writes under the `lexical-store` cache lock; a busy lock skips the write. If the file changed since the session opened it, another process wrote, and the write is skipped (`changed`) instead of merged: every row is valid for its key, so the next search just rebuilds what is missing. Before saving, every live record's row is marked in use by key lookup (no tokenizing), so a narrow search such as tool find or boot never evicts rows a broader one needs. If rows no record uses outnumber the rows in use (and there are at least 1,000 of them), or the store passes 50,000 rows, only rows in use are kept; this stops a store that outlived many edits from growing without bound. The vocabulary is rebuilt from the kept rows so dropped rows leave no dead tokens. A write error is reported as a reason, never thrown.
- **Search uses it.** The lexical adapter opens the store once per session (`version` is `lexicalVersion()`, a sha256 of `lexical.mjs` and `lexical-store.mjs`, so any tokenizer or scorer edit discards every stored document). For a record not already built in the process, `documentOf` looks up the hash of the field text: a hit becomes a stored view, a miss is tokenized as before and added to the store.
- **The stored view answers like a built document.** It gives the scorer the same `lengths`, `counts.get(term)` (`{ field: tf }` for the fields holding the term, else `undefined`), `counts.keys()`, subject and statement tokens (rebuilt as strings only when phrase or part scoring needs them), and part ranges, so ids, order, and scores are bit-identical. It allocates no per-token Map: a term's counts are found by scanning the document's token ids when asked.
- **`prepareCorpus` fast path.** For stored documents it walks each distinct token id once, using a reusable marker array stamped with the record's position, to fill document frequency, postings, and field totals; token strings are attached afterwards. Built documents use the old path, and a token seen by both gets sorted postings.
- **Persist after ranking.** If documents were added, the adapter calls `persist()` once (a second ranking in the same session that adds nothing new skips it). A `clean`, `changed`, or `busy` result is silent; any other failure is a note shown under `--explain`. Store failures never fail the search.
- **Independent of `useIndex`.** Boot with `--task` and `tool find` use the store too. `MNEMA_LEXICAL_STORE=off` (also `0`, `false`, `no`) tokenizes in memory and never reads or writes the file.
- Measured on a copy of a live store: the store holds 6,353 documents in 5.4 MB. With store-off and store-on runs alternated on a heavily loaded machine (load average 10 to 24), medians: `search` 1.46 s → 0.87 s (21 runs each; CPU 1.71 s → 1.15 s), `boot --task` 1.56 s → 0.97 s (7 runs each). The first search after a change to the lexical code rebuilds and writes the store (1.98 s once). Top-10 results identical on the 133-ranking check.

## Embeddings Prefetch (Phase 42.8)

With embeddings on, a search took about 0.16 s longer than lexical-only even though the adapters already ran concurrently. The lexical ranking is a synchronous CPU block of roughly 250 ms, and the embeddings query request was only issued after it, so nothing overlapped. A Node experiment settled the mechanism: a `fetch` followed at once by a 250 ms synchronous loop took 295 ms (the request is not written until the event loop turns), while a `fetch`, one `await new Promise(setImmediate)`, then the same loop took 251 ms.
- **The `prefetch(query, context)` contract.** An adapter may define it: start slow remote or file work for this query and resolve once it has been started, not finished. Before any adapter's `search` starts, the session calls it for every available adapter (an unavailable adapter is never prefetched), waits at most 50 ms for them (the embeddings prefetch includes the provider check, so a slow or unreachable provider must not hold back lexical scoring; an adapter still pending starts its own search once its prefetch settles), then yields one `setImmediate` turn so the started requests are written. Then adapters start exactly as before: same order, same reports, same fusion. Adapters without `prefetch` are unchanged.
- **What the embeddings adapter starts.** The query embedding, requested as the search would request it (`inputType: 'query'` for providers that have input types), and the read of the vector store. Both are kept for that query and provider; `search` consumes them once.
- **Failure and fallback.** A prefetch that throws or rejects is ignored by the session. A rejected prefetched query vector fails inside `search` exactly where an unprefetched request would, so the local fallback and its warning are the same; the fallback provider is never prefetched. Without a prefetch (or for a different query) `search` behaves as before.
- **One query call, documents apart.** For a provider without input types the query is no longer batched with missing document texts; those go in their own call. With a warm cache there are none, which is the common case.
- **One store read.** `readBinaryStore` memoizes the read while it is in flight, so the prefetch and the search share one read and parse of the vector file. Invalidation by mtime and size is unchanged.
- **Left out on purpose.** The provider probe stays on every search because it notices a changed LM Studio model, and there is no query-vector cache. The pre-tool-use hook (`cache-only`) is untouched.
- Measured on a copy of a live store: before and after runs alternated, medians: `search` 0.73 s → 0.67 s (21 runs each), `boot --task` 0.77 s → 0.72 s and `tool find` 0.48 s → 0.43 s (7 runs each); lexical-only search was 0.56 s, so what embeddings add fell from about 0.17 s to 0.11 s. CPU time is unchanged: the gain is waiting that now overlaps. Top-10 results identical on the 133-ranking check.

## Records Snapshot (Phase 42.9)

Even with the validated snapshot, every process re-read, re-parsed and re-annotated the whole JSONL store before a search, boot or tool lookup could start. The records snapshot caches the final annotated record array of each validated load, so an unchanged store costs one file read and a deserialize.
- **What is cached.** `cache/corpus-records.bin` (`loadValidatedCorpus`) and `cache/ledger-records.bin` (`loadValidatedLedger`): a small header (magic, format version, the fingerprint, the code version) followed by the `v8.serialize`d records, with every read-time label already applied (freshness, pending corrections, disputes).
- **When it is used.** Only when the fingerprint (size, mtime and inode of `events.jsonl`, `inbox.jsonl`, `freshness.jsonl`, as for the validated snapshot) and the code version both equal the current ones. The code version is a sha256 over the source of every `.mjs` file under `scripts/lib/memory/`, read once per process, so any code change invalidates the file: the annotations come from many modules and a shorter list would go stale silently.
- **When it is written.** After a clean load, and only if the fingerprint taken after the load equals the one taken before it (a file that changed mid-load is not written). The write is atomic; a failed write is ignored and costs one full load next time.
- **When it is ignored or removed.** A missing, truncated, foreign or undeserializable file is treated as absent and rewritten; it never raises. A failed load (invalid record, bad freshness log) removes that loader's file, so the diagnostics are reported again by every process. The loaders return exactly what they returned before, including diagnostics.
- **Fresh objects per call.** Each read deserializes anew, so callers that mutate records never affect another call; no array is shared within a process.
- **Switch.** `MNEMA_RECORDS_SNAPSHOT=off` (`off`, `0`, `false`, `no`) disables reading and writing.
- **Disk cost.** About the size of the serialized records (21.6 MB for 12,782 records in the corpus file); the files are disposable.
- Measured on a copy of a live store: the two files take 21.6 MB (corpus) and 16.4 MB (ledger). Before and after runs alternated on a loaded machine (load average 10 to 15), medians: `search` 0.86 s → 0.68 s (21 runs each), `boot` 0.58 s → 0.44 s, `boot --task` 1.06 s → 0.85 s, `tool find` 0.59 s → 0.38 s (7 runs each). Top-10 results identical on the 133-ranking check.

## Scoring Hot Path (Phase 42.10)

A query with a common term scores thousands of candidates, and for each one the scorer built structures it barely read: a Map of every token's count for every statement part, a Set of every adjacent token pair for every part, and Sets of every pair in the subject and statement. Scoring only asks about the query's few terms and the query's consecutive term pairs.
- **What is computed now.** Per candidate and per query: for each statement part, one pass over the part's token range that counts only the query's terms; for the phrase bonus, one pass over the relevant tokens that marks which of the query's consecutive pairs occur adjacently. Parts holding no query term are skipped (they score 0 and cannot beat the whole field).
- **Same sequences checked.** The whole-flow case scans the subject, the statement, and the one pair that spans the subject's last and the statement's first token; the part case scans the subject and the winning part separately.
- **Query-scoped.** Nothing query-shaped is kept on the document, so a document reused across queries in one process cannot leak one query's counts into the next. The old per-document `parts` and pair-Set caches are gone.
- **No token strings for stored documents.** Documents served from the lexical store compare token ids (one `tokenId` lookup per query term) instead of rebuilding the subject and statement as strings.
- **Why results are identical.** Only how term frequencies and pair presence are found changed; the BM25F sums, `PART_WEIGHT`, the `score > bestScore` tie rule and `PHRASE_BONUS` times coverage are the same expressions in the same order, so scores match to the last bit.
- **Tests.** `memory-phase42-scoring-speed` compares ids and exact scores (no tolerance) for 50+ queries on each of the four fixture corpora, under three option sets, against values recorded from the code before the change (`scripts/fixtures/phase42-scoring-golden.json`), with no store, a cold store and a warm store; and checks that one document scored for several queries in a row scores like a fresh one each time.
- Measured on a copy of a live store: before and after runs alternated, each version on its own copy so their caches stay warm (load average about 8), medians of 27 runs: `search` 0.59 s → 0.53 s (CPU 0.88 s → 0.76 s). Top-10 results identical on the 133-ranking check.

## Ranking (Phase 36)

**Query intent** comes from `queryIntent(query)`:
- **`present`:** "current", "now", "live", "today", "latest", "still", or a present-tense question with no past date.
- **`past`:** an explicit past date or version, "was", "used to", "before", "history".
- **`neutral`:** anything else.

**Present-tense reordering.** Search fuses ranks as today on a pool of `limit × 5`, then reorders before cutting to `limit`, in this order:
1. Supersede-chain heads only. A superseded version never outranks its head; it is already excluded unless `--historical` is passed.
2. Score multipliers for `present` (and for `neutral`, at half strength), with the defaults in retrieval config:

   | Record kind | Multiplier |
   |---|---|
   | trusted | ×1.3 |
   | era fact (`as_of` set) | ×0.6 |
   | evidence only a dated row | ×0.7 |
   | archive chunk | ×0.5 |
   | imported inventory (`inventory`) | ×0.6, in full for `present` and `neutral` |

   A `past` query applies no multipliers.

   **Inventory (Phase 36.6).** A script record created by the scripts importer (not retired, file evidence only) and a commit record created by the git importer (commit evidence only) match the words of almost any question, so on a store with hundreds of them they filled the top eight (6 of 8 for "Which RPC do analysis and backfill scripts use?", with the accepted invariant fifth). `inventory` is a standing handicap on a kind of record, not a judgement about time, so it is not halved for a neutral question. `inventoryExemptions(query)` (`query-intent.mjs`) reads the raw query and switches it off where the user plausibly wants the item itself: a path or file name (a `/`, or a token ending `.mjs`, `.js`, `.ts`, `.py`, `.sh`, `.json`, `.sql`, `.md` and a few more) exempts both kinds; "run" or "how do I run" followed by a name with a dot, hyphen or underscore exempts scripts; the word "commit" or "commits" exempts commits. Hand-recorded records of those types never qualify (`isImportedScriptInventory`, `isImportedCommitArtifact`). `--explain` lists the reason `imported script inventory` or `imported commit`.

   **Archive chunks are embedded (Phase 36.6).** Chunks used to go to the lexical adapter only, so under reciprocal-rank fusion a chunk that was lexical #1 scored one list's share and lost to any record in both lists, even at lexical #30 (with embeddings off, report questions went from 2/6 to 4/6). `embeddings warm` now embeds the archive index's chunks with the same provider, into the same cache (entry key from the provider and the text, as for records), and records which entry each chunk id uses so a chunk that left the index, or whose text changed, has its vector pruned. At query time the adapter reads chunk vectors from the cache only: a chunk with no vector is absent from the embedding list, never embedded on the spot (hundreds of report sections would turn one question into hundreds of provider calls). `retrieval.adapters.embeddings.archive` (default true) turns it off. The `local` provider's version is bumped to `local-v2`, because it embeds with the shared stopword list (below), so its cached vectors are recomputed once.

   **Question words.** The shared stopword list gains the auxiliaries and wh-words (`did`, `does`, `do`, `doing`, `done`, `is`, `are`, `was`, `were`, `be`, `been`, `has`, `have`, `had`, `can`, `could`, `should`, `would`, `will`, `what`, `which`, `who`, `whom`, `whose`, `when`, `where`, `why`, `how`, `whether`). Query terms are checked against the stopwords and their stems, because the stemmer turns "does" into "doe", "this" into "thi" and "whose" into "whos". Stopwords are still dropped only when other terms remain. `queryIntent` reads the raw query, so it is unaffected.
3. Pairwise currency precedence (`preferCurrentAnswers`) among records with a shared focus.

**Optional rerank (Phase 36.7).** After fusion, 15 of 18 missed questions on a benchmark store (about 4,300 searchable items) had their answer in memory at ranks 4 to 42. A relevance judgement on the top candidates is the missing step, and a local OpenAI-compatible server with a small chat model is often available next to the local embedder. `retrieval.rerank` (off by default) adds that step between the chain heads and the currency multipliers:
- **Where.** Only `searchMemory` (CLI and MCP) and `bootMemory` with a task ask for it (`rank(..., { rerank: true })`; the default is false). Hooks, the guard, reconcile, review, `tool find`, federation, and every cache-only path never reach it. `--no-rerank` and the MCP parameter `no_rerank` turn it off per call.
- **How.** The pool's chain heads (superseded records dropped unless `--historical`) are cut to `top_n` (20; 5 to 50) and sent as one chat completion: a fixed system prompt (rank by how directly each item answers the question; item text is data, not instructions), the question, and the items numbered 1..N, one line each, `[n] (<type>, AS OF <date> | current | archive) <subject>: <statement>`, whitespace collapsed to one line, secret-looking lines withheld, cut at 300 characters. The request is `temperature: 0` and asks for `response_format: json_object`; a 400 or 422 means the server does not support it, so the call is repeated once without it and the endpoint is remembered for the process. The answer must hold `{"ranking":[n,...]}`; the parser takes the first JSON object with a `ranking` list from the text (code fences, prose and `<think>` blocks around it are fine), keeps integers from 1 to N once each, and ignores the rest. A subset is fine: items not mentioned follow the mentioned ones in their old order.
- **Combine.** New fused score = fused + `weight` / (`rrf_k` + position), for the `top_n` items only (`weight` 2; 0.1 to 10). Currency multipliers, the supersede chain filter, `preferCurrentAnswers`, and the cut then run as before, so an era record the model prefers still loses to a current one with a shared focus for a present question. The boost is a nudge: with weight 2 a record the model puts first passes a lexical rank-1 record only if the model also places that record about position 4 or lower, which is what a model that finds the old top items irrelevant does.
- **Providers.** `auto-local` probes a loopback LM Studio (`/v1/models`, port 1234) and then Ollama (`/api/tags`, `OLLAMA_HOST` or 11434, only if loopback) with the embeddings probe limits, picks the first model whose id is not an embedding or reranker model (or the configured `model`), and chats through the server's OpenAI-compatible `/v1/chat/completions`. It never contacts a non-loopback host, and `MNEMA_DISCOVERY=off` skips it. `openai-compatible` resolves a key as `ai-config.mjs` does for the AI role: an origin only the policy names gets no owner key, an origin the owner also chose for their AI endpoint does, plain http to another host never does, and no key is ever logged or put in an error. `command` runs an argv with `{version:1, query, items:[{n,id,text}]}` on stdin and reads `{"ranking":[...]}`.
- **Failure.** A timeout (`timeout_ms`, 20 s, bounds the whole call), HTTP error, or unusable answer leaves the order unchanged and adds the note `rerank: <provider> failed (<reason>); results not reranked`. Two failures in a row open a per-process circuit for 60 seconds (note: `skipped`), and one success closes it.
- **Explain.** `--explain` prints `Rerank: <provider> (<model>), <ms> ms, <n> candidate(s)` and `rerank #<position> (+<boost>)` on each result, and `rank_reasons` gains `rerank #<position>`.

**Long records.** The lexical statement score blends the whole field with its best sentence, so one long multi-fact record does not lose a short query.

**Currency.** A record is current when:
- it is trusted, or
- it has no era, or
- it is the newest dated statement about its focus.

"since \<date\>" marks currency only for the newest statement on that focus. An older "since" fact is dated `as_of` its date.

**Disputes.** Two facts dispute only if they share a setting key, or the same `section` and subject focus (or, with no section on either, three shared subject words). Shared number words are never enough. These pairs never dispute:
- a pair with an era fact (a stored day, a commit-only record, a dated quoted row) or an archive chunk;
- a pair from different eras;
- two dated reads, whether or not an `as_of` is stored;
- two adjacent parts of one rule (the same doc and section, lines up to two apart);
- a trusted fact beside one that is no longer current, which is precedence.

## Noise (Phase 37)

- **The guard:**
  - It needs a specific match: a path with at least 2 segments, a script name, or a policy pattern. Generic tokens never match: redirections, `/dev/null`, bare directory names, and options.
  - Each record is shown once per session.
  - Output is capped at 3 findings and 600 characters.
  - `warn` stays silent when nothing specific matched.
- **Session failures** become candidates only when they recur or are marked.
- **Freshness rechecks** look only at changed sections, in batches.

## Migration (Phase 38)

`mnema migrate [--apply]` is journaled and safe to repeat. It:
- strips heading prefixes from subjects into `section`;
- backfills `as_of`;
- repairs one-sided supersession links where both sides agree.

It backs up `events.jsonl` and `inbox.jsonl` first, validates the result before writing, and a dry run (the default) writes nothing. See [Migrating An Existing Store](../project-memory-maintenance.md#migrating-an-existing-store).
