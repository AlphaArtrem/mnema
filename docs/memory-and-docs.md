---
title: How Agents Use Memory And Docs
description: In a project with memory, agents take project context from memory and leave the docs to humans. What that means, how the hooks enforce it, and how to switch it on or tighten it.
sidebar_label: Memory And Docs
sidebar_position: 3
---

# How Agents Use Memory And Docs

In a project with Mnema project memory, agents take project context from memory first, then confirm it in the source file memory names: when code and memory (or docs) disagree, the code wins and the agent says the record looks stale; when memory is silent, the agent searches the code, not the docs. The docs stay, kept clear and current for the people who read them.

| Source | What agents use it for |
| --- | --- |
| Memory: session-start boot context, `mnema search`, `mnema tool find`, the guard | Project facts, current state, traps, decisions, and handoff |
| `AGENTS.md`, `CLAUDE.md`, `GEMINI.md` | How to work: style, output format, validation, and safety rules |
| Project docs (`docs/`, handoff, tracker, traps files) | Read only when the user asks for them in the session, or to update them for humans |
| Claude Code's auto memory (`~/.claude/projects/<folder>/memory/`) | Only how the user wants agents to work. Project facts go to Mnema, so the two stores never hold diverging copies of the same fact |
| Codex or Antigravity harness memory, when enabled | User preferences and working habits. Mnema remains the source for facts and decisions about projects with Mnema. |

When an agent changes behaviour, it updates the related docs concisely and captures what it learned in memory. It does both, not one instead of the other.

The rule is in the workspace's global instructions, so every agent that loads them follows it. Three things carry it into each project: an instruction patch, a docs-access check in the hooks, and a doc-update request at stop.

## What Agents See At Session Start

Boot context answers, in this order, the four things an agent cannot start without:

1. **Current State (what is live or configured now)** — the newest records that describe the present configuration, roster, or limits.
2. **Operator Boundary (the operator does this, not you)** — always shown when memory holds any operator action, and a standing boundary ("every `--send` is the operator's") comes before a one-off task.
3. **Traps (known ways this project bites)** — the most severe active trap first, not merely the newest.
4. **Handoff And Next Steps (what changed recently)**, then **Invariants (rules that must keep holding)**, recent decisions, and everything else.

Records are ranked by the newest date they carry — on the record, on its evidence, or inside the text they quote, ignoring dates in the future, which are expiries and range bounds rather than freshness — then by how specific the statement is (numbers, names, paths), so a vague restatement never outranks the fact with the figures in it. Near-identical statements collapse to one inside a section, so a single topic repeated by four documents cannot fill the budget, and each section keeps its turn, so a long trap list cannot crowd out the rest. A fact cited from a handoff, status, or changelog document counts as a handoff fact whatever its subject says. Facts *about* documents, placeholder records, and anything an unreviewed candidate disputes are left out. The result is deterministic and fits the budget.

When the briefing picks something surprising, ask it why:

```bash
mnema boot --explain
```

It reports how many records each section had to choose from, the ranking signals behind every record it showed (the newest date it is about, whether the wording is severe, whether it reads as a standing boundary, how specific it is, how strong its evidence is), what each section nearly chose instead, and why a section is empty.

It ends with a coverage line, so an agent knows where memory may be incomplete:

```text
Memory coverage: 9 of 12 human doc(s) imported and current; not imported: `docs/vps-runbook.md`; changed since import: `docs/traps.md`; 14 doc fact(s) await review. Memory may be incomplete there: say so rather than guessing, and read a doc only if the user asks.
```

Run `mnema import docs` (and review) until the line says every doc is imported and current. Placeholder records left by old imports are retired automatically once their doc is fully covered by extracted facts, and each run reconciles the facts that cite the re-read docs against what those docs say now ([Document Reconciliation](./project-memory-maintenance.md#document-reconciliation)).

Reconciliation also records the parts of a document's "current state" sections that no accepted fact comes from, and session start and search add a second line when the task or the query matches one:

```text
Coverage gap for this topic: memory holds no accepted fact from `docs/live.md` "landing arms" (Live > 1. Current state, lines 72-73). If the question is about what is current there, say memory has nothing on it rather than answering from an older record.
```

That is the honest answer, and it is better than the nearest older record: say memory has nothing, and ask whether to read the document.

## How Search Orders Answers

`mnema search` and a boot with a task answer a question, so they order records by what is true now, not by word overlap alone. A project that has gone through many versions of a strategy can have a dozen records that share more of a question's words with the old versions than with the current one; relevance alone filled the limit with history. Search now takes a pool of five times the limit (at least 25, at most 200), reorders it, and only then cuts to the limit.

1. **Query intent.** The question is read as *present* ("current", "now", "still", "latest", or a present-tense question), *past* (an explicit date such as `2025-11`, or "was", "before", "used to", "history"), or *neutral*. A date beats a present word; otherwise a present word wins. "In v12" counts as past only beside a past word.
2. **Supersede chains.** A superseded record never ranks above the record that replaced it. `--historical` shows both, with the newer one first.
3. **Score multipliers** on the fused relevance score. They apply in full to a present question, at half strength to a neutral one, and not at all to a past one, so "worker pool size in 2025-11" still returns the dated record first. They stack:

   | Record | Multiplier |
   |---|---|
   | Trusted live-state fact | ×1.3 |
   | Dated fact (has an `as_of`, its subject or quoted row names a day, its only evidence is a commit, or it says "since &lt;date&gt;" and another record about the same thing states a newer day) | ×0.6 |
   | Evidence is only dated rows, with no `as_of` | ×0.7 |
   | Archive chunk | ×0.5 |
   | Imported inventory: a script record from the scripts importer, a commit record from the git importer, or an archive chunk of a code file kept as text (`run.sh.txt`, `eval.py`) | ×0.6, in full for a present or neutral question (not halved), not for a past one |
| A plan whose results are also candidates: its doc title reads as a plan (pre-registration, proposal, plan) and a record from another doc titled as its result (results, verdict, findings, PASS, FAIL) on the same topic is in the pool | ×0.5, in full for every question, past ones included, unless the question asks for the plan |

   Inventory is one record per repo script (`Script \`node scripts/x.mjs\`: <one-line purpose>`) and one per imported commit. Both match the words of nearly any natural-language question about the project, so on a store with hundreds of them they filled the top of the list and pushed down the accepted rule that answered ("Which RPC do the analysis scripts use?" listed six script records before the invariant that names the provider). The multiplier steps them back, and does not apply when the question is plausibly asking for the item itself: it names a path or a file ("scripts/x.mjs", "check.sh"), starts with "run" or "how do I run" followed by a script-like name, or, for commit records, contains the word "commit" or "commits". Hand-recorded scripts and commits, and retired scripts (which are warnings), are never demoted.

4. **Pairwise currency.** Where two records in the pool are about one setting, an applied change comes before a pending line and a current fact before a dated fact. This step is skipped for a past question, which asked for the older fact.

   Currency comes from a stamp or from being the newest statement. A commit message is history, true about the day of the commit, so a commit-only record is a dated fact on that day. A record that says "since 2026-09-23" counts as current only while no other record about the same thing states a newer day (a newer "since", a newer trusted `verified_at`, a newer era); otherwise it is a dated fact on its own date, and the newer record is read first. This is judged on the pool at search time and is not stored. See [Facts About One Day](./project-memory-maintenance.md#facts-about-one-day).

**One answer per idea.** The last step before the limit moves two kinds of result below the cut, without removing them: a record that cites lines overlapping those of a record already above it (one passage said twice; neighbouring lines are separate facts), and a fourth or later result from the same source file (`retrieval.diversity.per_source`, default 3). `--explain` lists each one, for example `demoted by diversity: same lines as mem_…`.

Archive chunks are embedded like records. `mnema embeddings warm` (and `upkeep`) embeds every chunk of the archive index into the same vector cache and drops the vectors of chunks that left the index, and the semantic adapter scores the chunks that have a vector (`retrieval.adapters.embeddings.archive`, on by default). At query time chunks are read from the cache only, never embedded, so a chunk that has not been warmed is ranked lexically alone. Without this vote a chunk that matched a question best by words still lost under rank fusion to any record that appeared in both the word and the meaning list.

Question words ("did", "does", "do", "is", "was", "can", "would", "what", "which", "who", "where", "when", "why", "how", "whether") carry no weight in a query: they are dropped when other words remain, including the forms the stemmer would otherwise turn into a new word ("does" into "doe").

A long record that bundles many facts (a table rendered as one line, a multi-sentence summary) is not penalised for its length: its statement scores as the better of the whole text and its best part (a sentence, a `;` clause or a table cell, at most 40 parts of three words or more, weighted 0.9), so one clause that answers a short question can lead the record to the top.

**Optional rerank.** Fusion knows how well a record matches the words of a question, not whether it answers it. On a benchmark store, 15 of 18 missed questions had their answer in memory at ranks 4 to 42 after lexical and embedding fusion. `retrieval.rerank` adds one relevance judgement from a model on the top candidates. It is off by default and runs only for `mnema search` and a boot with a task, never in a hook, the guard, reconcile, review, or any cache-only path.

- **How it works.** After the pool is fused and superseded records are dropped, the top `top_n` (default 20) are sent in one chat completion as numbered one-line items (`[n] (type, AS OF date | current | archive) subject: statement`, cut at 300 characters) with an instruction to treat item text as data. The model returns `{"ranking":[n,...]}`, best first. Each of those records then gets `weight / (rrf_k + position)` added to its fused score (default weight 2), and the currency multipliers, supersede chains and the limit run as before. So a model cannot lift an older era's record over the current one for a present question, and records beyond `top_n` are unchanged. Item numbers the model does not mention follow the mentioned ones in their old order; unknown and duplicate numbers are ignored.
- **The boost is a nudge, not an override.** With the default weight, the best-ranked record passes a lexical rank-1 record only when the model also places that record a few positions down (about position 4 or lower for a gap of five ranks). Raise `weight` (up to 10) to let the model decide more.
- **Enable it with a local model.** `{"retrieval": {"rerank": {"enabled": true}}}` uses `provider: "auto-local"`: it asks a loopback LM Studio (`127.0.0.1:1234`) and then Ollama (`127.0.0.1:11434`, or `OLLAMA_HOST` when that is a loopback address) which models they list and picks the first one that is not an embedding or reranker model. It never contacts another machine. Set `model` to choose one. Use `provider: "openai-compatible"` with `base_url` and `model` for a hosted endpoint; a key is sent only under the same rule as the AI reviewer (an origin the owner chose, never one only the project names) and is never logged. Use `provider: "command"` with an argv that reads `{"version":1,"query","items":[{"n","id","text"}]}` on stdin and writes `{"ranking":[...]}`.
- **Latency.** One search then waits for one model call, typically 1 to 10 seconds for a small local chat model with 20 items (`timeout_ms`, unset means 20 s, 1 to 300 s; see the next paragraphs for `ai`). `--explain` shows the provider, model, latency in milliseconds, and each record's rerank position. Pass `--no-rerank` (CLI) or `no_rerank` (MCP) for a fast search.
- **If it fails**, the order is unchanged and the output says `rerank: <provider> failed (<reason>); results not reranked`. After two failures in a row the rerank is skipped for 60 seconds (per process), so a stopped local server costs two slow searches, not all of them.
- **Use the Claude CLI as the reranker, spending few calls.** `{"retrieval": {"rerank": {"enabled": true, "provider": "ai", "model": "opus"}}}` runs the rerank through the project's AI reviewer (`auto_review.ai`, [Which AI It Uses](./ai-providers.mdx)): the Claude Code CLI on your login when that is what the reviewer resolves to, with `model` (here `opus`) used for this call in place of the reviewer's configured model, and no model set means the reviewer's own. It shares the reviewer's provider choice, health check, quota cooldown and `auto` fallback, so a plan that is out of quota is left alone for search too ([When A Provider Runs Out](./ai-providers.mdx#when-a-provider-runs-out)). Its prompt sends at most 40 candidates (`top_n`), each cut at 220 characters, with the model asked for the best 5 item numbers only. The next three settings apply to every provider.
- **Only when unsure (`when`).** With the default `ambiguous`, a search that is already clear makes no call: fewer than 4 candidates, a question that names an exact id (`mem_...`) or a file path, a fused #1 that scores at least 1.5 times the #2, or a fused #1 that is also #1 in every adapter that returned results when at least two did (lexical and embeddings agree). Otherwise the model is asked. `--explain` says which rule applied either way (`rerank skipped: confident (...)`). `"when": "always"` asks every time.
- **Never twice (`cache_days`).** The ranking is kept in `.mnema/cache/rerank-cache.json`, keyed by the provider, model, question (lowercased, spaces collapsed) and the candidate ids with a hash of each one's subject and statement. The same question over unchanged records reuses it (`--explain` says `rerank: cached`); a changed statement, a different candidate set, or a different model asks again. Rankings are kept 30 days by default, at most 2000; `0` turns the cache off. The file holds hashes and item numbers, not memory text, and a damaged file is ignored and rebuilt.
- **A daily cap (`max_calls_per_day`).** At most 40 real provider calls per UTC day by default. Past it a search runs without the rerank and says `rerank: daily cap reached (40)`; cached rankings still apply. `0` means cache only. Searches that were skipped as confident, answered from the cache, or met an unavailable provider cost nothing against the cap. `mnema ai status` has a Rerank section with the provider and model, `when`, today's calls against the cap, cache hits, searches skipped as confident, and the cache size.
- **Timeout.** A headless CLI session is slower than a local server, and a call that times out still spends credit, so with `provider: "ai"` an unset `timeout_ms` resolves to 120 s (20 s for the other providers). Set `timeout_ms` (1 s to 300 s) to change either.

The values are `retrieval.currency` in the policy ([Memory Config](./memory-config.md#retrievalcurrency)). `mnema search --explain` shows the intent and the multiplier behind each result, and with `--json` adds `rank_reasons` to each record, including `commit-era <day>` and `since-superseded by <id> (<date>)` when those moved it.

## Update The Instruction Files

Many `AGENTS.md` and `CLAUDE.md` files tell agents to read docs first ("at the start of a session, read `docs/handoff.md`, then `docs/traps.md`"). The instruction patch replaces only those passages with a pointer to memory and adds the Project Memory Protocol section, which tells agents to take facts from memory first and confirm each in the source file memory names. Every other line stays as it was.

```bash
mnema instructions status              # protocol state and passages that still load docs
mnema instructions propose             # writes the proposal and prints the diff
mnema instructions apply --yes         # applies it, with a backup of each file
```

For example:

```diff
-Check the host clock, then read `docs/handoff.md`, then
-`docs/traps.md`, then `docs/tracker.md` — current state and invariants.
+Check the host clock, then load project context from memory, not the docs (see Project Memory Protocol).
```

A passage is replaced whole: a later sentence in it that restates where context comes from ("also load memory; the docs remain authoritative") goes too, so the result never says both. A rule that only cites a doc for its method, such as "Pre-register before reading … (`docs/analysis-guide.md` §5)", is a reference rather than an instruction to load context, and is left alone; a doc in parentheses or after "see" never makes a passage match.

`apply` refuses to touch anything if a file changed after the proposal was made; run `propose` again and review the new diff. Backups go to `.mnema/proposals/backups/`. The scaffold writes the same proposal for existing instruction files and never applies it by itself.

On the next visit to an existing project (`SessionStart`, `mnema_boot`, `mnema_status`, or `upkeep --all`), Mnema also runs a one-time idempotent self-healing pass (stamped in `.mnema/cache/ssot-migration.json`): it sets `doc_sync_mode: "explicit-only"`, turns off legacy `doc_import.upkeep`, upgrades `context.docs_access` to `"block"` (preserving `"off"`), merges detected `product_docs`, freezes `doc-coverage.json` (`retired_from_loop: true`), backs up and patches legacy instruction passages into `.mnema/cache/instructions-pre-ssot-<ts>/`, refreshes stale managed `post-commit` hooks and pins, and runs `compact --apply --purge-doc-facts` in the background when the ledger or projections need cleanup. Direct writes (`record`, `close-session`) and `dedupStatement: true` inbox appends also deduplicate exact normalized statements (`type` + `scope` + normalized `statement`).

## Docs Access In The Hooks

`context.docs_access` in `.mnema/policy.yaml` sets what happens when an agent reads or edits an internal human doc the user did not ask for:

| Mode | Effect |
| --- | --- |
| `off` | Nothing (must be set explicitly in `.mnema/policy.yaml`). |
| `warn` | The read or edit goes ahead with a short note, at most once per doc per session: internal docs are read or written only when the user explicitly asks in the current turn. |
| `block` (default, also written by the scaffold) | Unasked reads and edits of internal human docs are refused with the same note. |

Access always goes ahead when:

- the path belongs to a detected built documentation surface (`product_docs`, such as Docusaurus, Astro Starlight, Fumadocs/Nextra, VitePress, MkDocs, Sphinx/Breathe, mdBook, Antora, DocFX, Sandcastle, Mintlify/Fern, TypeDoc, Doxygen, OpenAPI/Swagger/Redoc/Scalar, Storybook, Widgetbook, or custom globs in `context.product_docs`). Built doc toolchains remain editable alongside behavior changes;
- the user asked for the docs in this session: the prompt names an existing doc (`docs/runbook.md`, or just `runbook.md`), or says something like "use the docs", "read docs/...", "according to the documentation", or "check the documentation". "Don't read the docs" does not count.

The check covers `Read`, `Grep`, `Glob`, `Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `apply_patch`, Antigravity/Cursor/Copilot/OpenCode read and edit tools, shell reads such as `cat`, `head`, `tail`, `grep`, `rg`, and `sed -n`, and shell mutations (`>`, `>>`, `tee`, `cp`, `mv`, `rm`, `sed -i`, `truncate`, `dd of=`). Internal human docs are `docs/**` (excluding detected `product_docs`) plus any other globs in `context.human_docs` and docs memory has imported. `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, READMEs outside `docs/`, and inline source comments are never checked. Memory's own evidence checks read files directly and are never affected.

## Generating Docs From Accepted Memory

Use `mnema project docs --sync-blocks <doc...>` to refresh `<!-- mnema:begin <section> -->` or `<!-- aw-memory:begin <section> -->` blocks from accepted memory when the user explicitly asks to update internal docs. Both marker prefixes are preserved on sync and skipped during `import docs`. The `Stop` hook never blocks to ask for internal doc updates, and `mnema docs intent` is deprecated.
