---
title: "Adopting Project Memory"
sidebar_label: Adopting Existing Docs
description: Move an existing project docs set into project memory in stages, each reversible.
sidebar_position: 2
---

# Adopting Project Memory

This guide is for projects that already use the `workspace:project-docs-scaffold` document set (a README, a root agent instruction file, and `docs/` with an index, state tracker, plan, external-fact reference, and hazards file) and want Mnema project memory under `.mnema/`. Each stage works without the ones after it, and every stage can be undone by deleting what it added.

If you only want memory running on a project, the [Quickstart](./quickstart.mdx) is shorter. This page is for moving facts out of an existing documentation set.

`<mnema>` is the path of your clone of this workspace. The CLI is `mnema`, shortened to `mnema` below.

## Adopting A Running Project

A project with dozens of docs can produce thousands of candidates and thousands of AI calls. A pilot started an import blind, got 6,610 candidates, and ran out of quota half way. Ask for the plan first. It writes nothing, calls no model, and uses no network:

```bash
mnema import docs --plan            # the project's tracked doc set
mnema import docs --plan docs       # or named paths
mnema scaffold adopt-existing --plan  # before the project has any memory
```

Example output (the numbers are illustrative):

```text
# Adoption Plan (estimates: nothing written, no AI call made)

58 doc(s) selected, 58 new to memory, 0 unchanged.
- default: 41 doc(s), 612 expected candidate(s) from the rules, 9 of them trusted-section facts (1 doc(s))
- archive: 11 doc(s), 187 dated chunk(s) indexed, no candidates
- transient: 6 doc(s) skipped
- truncated: `docs/runbook.md` at line 410 (cap 80); facts after it are not read

AI extraction: 96 chunk(s) = 96 call(s) (20 per run). Candidates it would add are not counted.
AI review: 41 candidate(s) need it (9 trusted, 562 verbatim rule fact(s) and 0 duplicate(s) are decided without AI) = 4 call(s) at batch_size 25 (10 per run).
Total: 100 AI call(s) = 6 run(s); with nightly upkeep that is about 6 night(s) unattended.
Provider: claude-cli (auto), available.
Time (rough): about 33 min at a typical 20 s per call; at most 3.3 h at the configured timeouts.

Run `mnema import docs` to proceed.
```

Read it like this:

- **Candidates per class** come from the rule pass, which is local and deterministic, so they are what a rules-only import would add. Archive docs add dated chunks and no candidates; transient docs add nothing. If one class holds most of the candidates (dated reports, session notes), move those docs into `doc_import.classes` and plan again.
- **Truncated** lists every doc the fact cap cut off, with the line it stopped at. Raise `doc_import.max_facts_per_doc` to read the rest.
- **AI extraction** is one call per chunk that a run would send, skipping sections an earlier run already finished (`doc-coverage.json`). **AI review** counts only the candidates that need a reviewer: trusted live-state facts, exact duplicates of accepted memory, and low-risk [verbatim rule facts](project-memory-maintenance.md#automatic-review) (`auto_review.verbatim_without_ai`) are decided without one. The rest are packed per doc in line order, up to `batch_size` candidates and `auto_review.ai.batch_max_chars` of text per call, exactly as the real run packs them; a lone candidate costs one call, and `auto_review.ai.batch_size: 1` shows the cost of reviewing one at a time. Candidates that AI extraction would add are unknown until it runs and are not counted, and each AI import run also ends with a live-state pass of up to `reconcile.max_checks_per_run + max_gap_extractions` more calls (shown in `--json` as `reconcile_calls_max`).
- **Runs** divide the calls by the per-run caps (`doc_import.max_ai_calls_per_run` for extraction, `auto_review.ai.max_reviews_per_run` for review). With the nightly upkeep schedule one run happens a night.
- **Provider** is what `auto_review.ai` resolves to now, including tiers skipped as unavailable, and a recorded cooldown shows as `UNAVAILABLE until <time>` (`mnema ai status` has the detail). Nothing is asked of it.
- **Time** is two estimates: calls times a typical 20 seconds, and calls times the configured per-call timeouts as an upper bound.

## The Recommended Path

For a project that is already running, adopt in this order:

1. **Plan.** Run `mnema import docs --plan` and read the numbers.
2. **Configure.** Put reports and handoff notes in [`doc_import.classes`](#doc-classes), stamped state docs in [`doc_import.trusted_sections`](#trusted-live-state-sections), and size the batch and per-run caps in [`auto_review.ai`](./memory-config.md#auto_reviewai). Plan again until the call count fits your quota.
3. **Import.** Run `mnema import docs --ai off` first (rules only, no model). Add AI extraction later only if the plan's call count fits.
4. **Review.** Run `mnema review auto` (or let nightly upkeep do it). Review runs most valuable first, in batches, several calls at a time; check `mnema ai status` if it stops, and see [Which AI It Uses](./ai-providers.mdx#when-a-provider-runs-out).
5. **Warm embeddings.** Run `mnema embeddings warm` so meaning-based search covers records and archive chunks.
6. **Measure.** Write 30 to 40 questions you know the current answer to, each with the pattern a right answer must contain and a pattern for the stale answer, and count how many `mnema search` answers within the top 3 (and how many put a stale answer first).

**What to expect.** On a pilot with about 60 docs (20 default, 133 dated reports, 2 handoff docs), a rules-only import produced 1,603 candidates; review took about 70 AI calls and about 1 hour, plus 5 minutes to warm embeddings. Before the plan existed, the same project produced 6,610 candidates and ran out of quota. Correct answers on the question set were 18 to 22 of 35, with no harmful answer once a stale record was corrected; the bar of 34 is not met, so keep reading the docs for anything that matters. See the [Adoption Benchmark Report](./design/adoption-benchmark-report.md).

`--json` returns the same numbers as one object: `docs` (by class), `candidates`, `archive_chunks`, `truncated`, `ai` (`extraction_calls`, `review_calls`, `total_calls`, `runs_needed`, `provider`, `available`, `until`, ...), and `estimate` (`typical_seconds`, `max_seconds`). For the scaffold, the plan covers the docs the scaffold itself imports (the README, instruction files, and `docs/`); the scaffold imports them by rules only, and the AI calls start with `mnema import docs`.

## Shortcut: One Scaffold Command

`mnema scaffold adopt-existing` runs stages 1 and 2 in one pass and prepares stage 5. Start with a dry run to see the file plan:

```bash
mnema scaffold adopt-existing --dry-run
mnema scaffold adopt-existing --import docs,scripts --human-only "<operator-only command>"
```

It initializes `.mnema/`, writes a warn-only policy only when none exists, imports the chosen sources as candidates, regenerates projections, and writes the stage 5 protocol to `.mnema/proposals/agent-instructions.patch.md` instead of editing `AGENTS.md` or `CLAUDE.md` (apply it with `mnema instructions apply --yes`; see [Memory And Docs](./memory-and-docs.md)). The new policy sets `context.docs_access: warn`. Choices it cannot make (human-only commands, import scope, which sections become generated blocks) are recorded as candidate open questions. It also installs the Claude Code and git hooks and the nightly upkeep schedule unless you pass `--hooks none` and `--schedule none`; see [Hooks And The Guard](./hooks-and-guard.md). It never overwrites an existing file other than projections (the one merge is mnema entries in `.claude/settings.json`), so re-running it is safe. The `workspace:project-memory-scaffold` skill walks through it; the stages below still apply for blocks, drift checks, and review.

## What Moves And What Stays

Memory holds discrete facts that are cited and can each be superseded. Prose keeps whatever needs narrative.

| Scaffold file | Facts that move into memory | Stays prose |
| --- | --- | --- |
| State tracker | Decisions and why (`decision`), invariants (`invariant`), the next action and open questions (`open_question`) | What exists today, the story of how it got there |
| Hazards file | Traps (`trap`), failed approaches (`failure`) | Predicted hazards that have not happened yet |
| Plan | Settled design decisions | The build order and acceptance criteria |
| External-fact reference | Verified facts a decision depends on (`result` with `url` evidence) | Sources, check dates, and confidence grades |
| Agent instruction file | Script catalog (`script`), retired scripts, operator-only actions (`operator_action`) | Session protocol, validation commands, routing rules |

The rule from the scaffold still holds: one home per fact. Once a fact is in memory, prose shows it only through a generated block or by citing its record id.

## Stage 1: Initialize And Boot Alongside The Docs

```bash
mnema init
mnema boot --task "the task you are about to start"
```

`init` creates `.mnema/` with an empty records file, an empty review queue, and a warn-only guard policy. Nothing else changes, and the existing read order still applies. The boot output is empty until records are accepted.

## Stage 2: Import Existing Docs As Candidates

```bash
mnema import docs README.md docs
mnema import scripts scripts
mnema review list
```

Imports only add candidates to `.mnema/inbox.jsonl`. Nothing is accepted automatically. Auto-review takes them most valuable first: operator actions, traps, invariants, and decisions before results, then scripts and commits. Accepted traps and invariants also feed the pre-action guard. The review workflow is in the `workspace:project-memory-maintenance` skill.

### Import docs as facts

`mnema import docs` turns docs into typed facts: `decision`, `trap`, `invariant`, `operator_action`, `script`, `workflow`, `open_question`, `result`, and `failure`. Every fact cites `file:start-end` with a verbatim quote of at most 25 words, so evidence verification can check it.

- **Rules (always, no model):** list items, tables, and sentences whose wording marks a type ("Never", "MUST", "Always", "only the operator", "we decided", "did not work", "we measured", a trailing `?`), or that sit under a heading like Traps, Rules, Decisions, or Open Questions. Fenced shell blocks become scripts and workflows. Add your own heading hints in `doc_import.heading_hints`.
- **AI (when a reviewer provider is available):** the doc is sent in chunks, as numbered lines with secrets withheld, through the same AI as auto-review. Each fact must quote its lines exactly. A fact whose quote is not at its cited lines is dropped and counted, so a model cannot add a fact the doc does not say. A faithful quote is not enough on its own: every number and date in the statement must also appear in the lines it cites, so a statement that widens a true quote ("...for all 8 hosts, since 2026-08-18") is dropped too, and the run reports how many drops were of that kind. `--ai off` skips this.
- **A table is one record:** a data table becomes one fact for the whole table, not one per row. Its statement starts with the sentence directly above the table (the one ending in a colon), else the column headers, then the first rows as `header value, header value; ...` up to 400 characters, then `… (N more rows)`; nothing is added that the table does not say. It cites the whole table (header line to last row) and quotes the header row. A table with a command column of backticked commands keeps one `script` fact per row, and a table with a single data row stays one row fact. A pilot's first import produced 2,488 candidates from table rows alone.
- **Near-identical facts merge:** within one section of one doc, facts of the same type whose words overlap by 85% or more (Jaccard) become one candidate. The longer statement is kept and the candidate cites every merged line, up to three citations. Facts in different sections, or of different types, never merge. The per-doc report line says how many were merged (`near_duplicates_merged` in the JSON, with a total).
- **Dated where the doc dates it:** a fact taken from a change-log row, a dated section heading, or a "written &lt;date&gt;" block carries that day as its `as_of`, and every read path prints `AS OF <date>` before the statement. Facts from a live-config section carry no day and read as the present state. A section that says it was *verified* on a date is a currency marker, not an era, so its facts are not dated. See [Facts about one day](./project-memory-maintenance.md#facts-about-one-day).
- **The heading is metadata, never the subject:** a fact's subject is the first words of its own statement. The section heading path it was read under (`Operations > Service limits`) is stored separately as the optional `section` field (one line, at most 200 characters). Headings are renamed, renumbered, and re-dated far more often than the fact under them, and a stale heading in the subject once made an outdated number look current. Statements do not borrow the heading either: a command table row falls back to its own column header, and a command block or numbered procedure with no introducing sentence is described by its commands alone. Search indexes `section` at the lowest weight, so a heading word still finds the fact but never outranks a subject match.
- **Re-import keeps `section` current:** when a doc is read again, each candidate and accepted record that cites it is located by its quote. A renamed heading, or a record with no `section` yet, gets the current path written in place under the memory lock (metadata only: id, statement, status, and review are untouched), and the run reports `sections_reanchored`. If the old and the new heading both carry a date or time stamp and it changed ("verified 2026-01-10T08:00Z" to "verified 2026-02-01T09:30Z"), nothing is rewritten; the run lists `sections_restamped` and prints one line per section ("2 fact(s) cite an older version of docs/ops.md § Operations > Service limits — verified 2026-02-01T09:30Z") so the facts can be checked against the doc. Retiring them is automatic only for a [trusted live-state section](#trusted-live-state-sections). Stores imported earlier keep their old subjects unless you opt in to the `subjects` step of [`mnema migrate`](./project-memory-maintenance.md#migrating-an-existing-store); the heading words in an old subject can help search.
- **Reconciled:** each run ends by checking the facts that cite the re-read docs against what those docs say now, so a value that moved to another line is superseded or labelled rather than served as current. See [Document Reconciliation](./project-memory-maintenance.md#document-reconciliation).
- **Bounded and resumable:** each run is capped (`doc_import.max_ai_calls_per_run`, `max_docs_per_run`). `.mnema/doc-coverage.json` records each doc's content hash, its facts, and how far AI extraction got, so the next `import docs` (or the nightly upkeep) continues where one stopped and skips unchanged docs. Re-runs never duplicate a fact.
- **A cut-off doc says so:** the rules read at most `doc_import.max_facts_per_doc` facts from a doc, raised automatically to one fact per 25 lines (at most 500) so a long doc is not cut at the count that suits a short one. When a doc still has more, the report says `truncated at line L (cap C)` for that doc (`truncated` in the JSON, with `truncated_docs` in the totals) and adds a summary line; the import still succeeds. A truncated doc is not marked complete, so the next import (and the boot coverage note) revisits it. Nothing is added twice, since a fact's id comes from its content. Raise the cap and import again to read the rest.

```bash
mnema import docs                         # the project's tracked doc set
mnema import docs README.md docs          # rules + AI when available
mnema import docs docs --ai off           # rules only
mnema import docs --include 'docs/ops/**' # narrow the default set
mnema import docs --exclude 'docs/rfc/**' # or leave part of it out
mnema import docs docs --placeholder      # the old import: one pointer per file
mnema import docs docs --dry-run          # plan only: no model call, no write
```

**What a run with no paths reads.** The project's tracked doc set: every `context.human_docs` glob (`docs/**` by default), every doc already in `doc-coverage.json`, and the root project docs (`README.md`, `AGENTS.md`, `CLAUDE.md`). The walk never enters a nested checkout — any directory with its own `.git` directory, which is what another agent session's worktree and a vendored clone look like — nor a tool, dependency, build, archive, or output directory, and it drops anything the version control system reports as ignored. `--include` and `--exclude` take path globs and can be repeated. Naming a path on the command line starts the walk there instead, with the same rules below it; naming a single file always reads that file.

### Doc classes

A project with many docs usually has some nobody should review: dated benchmark reports, history, and session handoff notes. `doc_import.classes` names them by path glob:

```json
"doc_import": {
  "classes": {
    "archive": ["reports/**", "**/*-report*.md", "**/history*.md"],
    "transient": ["**/handoff*.md"]
  }
}
```

| Class | What the import does |
| --- | --- |
| default (matches no glob) | Extracts facts as above. |
| `archive` | Selects the doc, even when it is outside `context.human_docs` or inside a directory named `archive`, `outputs`, or `snapshots`, but extracts no candidates and never queues it for review. The doc is indexed instead as dated, searchable chunks (below). The report marks it `archive (indexed, not reviewed)`, counts `archive_docs`, and says how many chunks it indexed. |
| `transient` | Skips the doc and reports `skipped: transient`; no candidates. A doc that matches both classes is transient. |

**Archive chunks.** An archive doc is split into one chunk per section; a section over 1,200 characters splits at paragraph and table-row boundaries, and a doc is capped at 200 chunks. Each chunk carries the doc, the heading path, the cited lines (`reports/x.md:5-10`), and a day, `as_of`. The day is the newest date the chunk's own lines or its heading state, else the newest date stated anywhere in the doc, so a `Measured 2025-12-14` line dates every table below it. The chunks live in `.mnema/cache/archive-index.jsonl`, which is derived: an import rewrites only the docs whose content changed, drops docs that are no longer archive-class or no longer exist, and a damaged line is skipped and rebuilt, so the file can be deleted at any time. A chunk is never written to the records file or the inbox, never reviewed, never reconciled, never one side of a dispute, and never a guard finding.

- **Search and boot with a task return chunks** beside records as results with `kind: "archive"`, `status: "archive"`, and `as_of`. The text output labels each one `AS OF <date> (archive):`, or `ARCHIVE:` when no day could be read. They rank below records of similar relevance, because a chunk is history and not a claim about now. A briefing without a task never lists them.
- **`mnema search <query> --no-archive`** (MCP `mnema_search` with `no_archive: true`) leaves them out.
- **`mnema show mem_archive_<id>`** prints one chunk in full; list output cuts its text to 400 characters.

Candidates and coverage that earlier runs recorded from a doc later made transient are left alone. With classes configured, `import docs --dry-run` shows the class beside each doc. The scaffold writes this example as a comment only, and an existing policy is never changed. Worktrees, tool and build directories, nested checkouts, and git-ignored files stay out whatever the globs say. Reference: [`doc_import`](./memory-config.md#doc_import).

A run that would take on more than `doc_import.max_new_docs` (50) docs memory has never seen stops with an error naming the count and the first few paths, rather than filling the review queue from a tree you did not mean to import.

A dry run costs nothing: the rules still run, the model is never called, and it lists exactly which files it would import, which directories it did not enter, and how many AI calls a real run would spend. Use it to size a large import before you start one. A real run also reports the share of AI facts the quote check dropped, which is the number to watch if a model starts drifting.

The scaffold imports docs with the rules only, so it stays fast; run `import docs` (or let upkeep run) to add the AI pass. Memory imported before this change may hold one `artifact` per doc ("Review imported documentation from ..."); `import docs` lists them. They carry no facts: reject the candidates, and replace accepted ones with one of the doc's facts (`mnema review supersede <fact id> --supersedes <old id>`).

### Trusted live-state sections

Some docs keep a short section that someone re-checks against the running system: the worker pool size, a request limit, a cache TTL. If the heading says when and against what it was verified, memory can trust those lines without asking a model, and can tell when they stop being true.

**The stamp convention.** Put the check in the heading, in the form `verified <date or time> against <what>`. The default pattern reads the id from the first of these it finds after "against": a backticked token, a parenthesised token, a token of six or more hex characters, else the last word. All of these work:

- `verified 2026-01-10T08:00Z against cfg a1b2c3d`
- `verified 2026-01-10T08:00Z against the box config (`a1b2c3d4`)`
- `verified 2026-01-10 against config a1b2c3d4`
- `verified 2026-01-10T08:00:00Z against `cfg-17``

For example:

```markdown
## Service limits — verified 2026-01-10T08:00Z against cfg a1b2c3d

- Worker pool size: 12
- Request limit per minute: 600
- Cache TTL: 300 seconds
```

Then name the doc in the policy (a different wording is possible with your own `stamp` regular expression, which needs the groups `at` and `id`):

```json
"doc_import": {
  "trusted_sections": [{ "doc": "docs/state.md", "heading": "^Service limits" }]
}
```

**What is read.** Under a stamped heading (and any sub-headings below it) every `Key: value` list item, line, and table row becomes its own fact, even a three-word one that the usual rules skip, and a table is not collapsed to one record here. Each fact is a `result` tagged `live`, so the boot briefing lists it under Current State. Anything in the section that is not a `Key: value` line is read by the ordinary rules.

**Value-stating sub-headings.** Headings are metadata, so a value written in one would be in no fact. Inside a *current* trusted section, a sub-heading (not the stamped heading itself) that has a digit and at least one word besides any date becomes a live fact too: the statement is the heading text, for example `Roster — 11 workers since 2026-02-02T06:50Z: four hand-managed plus 7 of pool B`, so "how many workers are on the roster now" has an answer. It is a `result` tagged `live` with the section's `trusted` stamp, cited at the heading line, and a "since <date>" in it does not date it (trusted facts are current). A heading with no value (`### Pools`) or only a date stays metadata, and so do all headings of a stale section.

**Current or stale.** A section is *current* while its stamp is not older than the doc's own change log. The importer looks at every dated line of the doc (a table row or list item that starts with a date) that says the change took effect: `APPLIED`, `DEPLOYED`, `DEPLOY`, `CHANGED`, `SET`, or `LIVE`. A row like that dated after the stamp means the live value moved since it was verified, and the section is *stale*. In a table whose cell after the date is short (a kind column such as `APPLIED`, `OPS`, `DEPLOY`), that cell alone decides, so an `OPS` row whose prose says "live" is not a change. Otherwise the first status word on the row decides: a row whose kind is `PENDING`, `STAGED`, or `PLANNED` never counts, even if its prose says what will be applied, and an `APPLIED` row still counts when its prose mentions a fix that is only staged. A row on the same day as the stamp does not count either (the stamp wins).

| Section | The facts get | Review |
| --- | --- | --- |
| Current | `trusted` (doc, heading, stamp id, verification time) and no date: they read as the present state | Auto-review accepts them with reason `trusted_section`, without an AI call, at any risk level, and never counts them against the reviewer budget. Their quotes are still checked word for word against the doc. |
| Stale | no `trusted`, and `as_of` set to the stamp's day, so every read path prints `AS OF <date>` | Ordinary review. |

Auto-review looks at the doc again before it accepts: if the stamp is gone, or a change was applied after it since the import, the candidate is reviewed as an ordinary fact (dated by its stamp) instead.

**When a section goes stale without a new stamp.** If a change is applied after the stamp of a section you already imported, the next `import docs` demotes what the old stamp vouched for, in place and in one write: accepted facts and inbox candidates lose `trusted` and the `live` tag and get `as_of` set to the stamp's day, so they read `AS OF <date>` and no longer count as the present state. Their ids, wording, status, and review are untouched, and they stay searchable. The run reports `trusted_demoted` for each doc and prints a line such as "3 fact(s) from docs/state.md § Service limits … are no longer trusted: a change applied on 2026-02-01 is newer than the stamp". Removing the newer row later does not trust them again; re-stamp the section to do that.

**Change rows after the stamp are the current word.** While a section is stale, each applied change row dated after its stamp is imported as its own live fact, so "what is X now?" has an answer between re-verifications. The statement is the row's date and kind, its lead sentence (a leading **bold** span counts), then any short sentences that state a value change with an arrow (`Workers 11 → 9`), up to 400 characters; arrows between two ids or hashes are left out. These facts carry `trusted` with the section's stamp plus `row_day`, are tagged `live` and `change-row`, have no `as_of` (search never prints them `AS OF` the row's day or applies the dated-row penalty), and are accepted by auto-review without an AI call while their row still stands after the stamp. Demotion leaves them alone, and a re-stamp retires them with the rest of the old stamp's group. The import report counts them per section (`change_row_facts`, "N change-row fact(s) served as current"), and the session card adds one line: `Live-state section "<heading>" in <doc> is stale since <day> (stamp <day>): … re-verify.` At most 50 rows per doc are read, newest first, separately from the doc's fact cap.

**Values no later row changed are still current.** In a stale section, a value is *touched* when an applied change row after the stamp names its label (compared on word stems, so "limits" matches "limit"), an id-like part of the label, one of its config keys, or an entity of the section that the value also names. Entities are the first cells of the section's table rows (a one-word name, or the id-like parts of a longer one), so a row that retires one entry touches every value that lists it. Touched values stay dated history (`AS OF` the stamp). Untouched ones are *carried forward*: tagged `live` and `carried`, no `as_of`, `trusted` with `carried: true`, and accepted without an AI call while their quote is still in the section and no newer row touches them. A later row that touches one demotes it on the next import. The report says "N value(s) carried forward as current, M touched by later rows". Matching errs towards "touched", because a touched value is still served, only dated.

**Older records that cite a stale section.** A record accepted before the section was listed in `trusted_sections` (or read by another importer) cites its lines without a `trusted` mark or a date, so it would read as current forever. On each import it gets the same touch test: if an applied row after the stamp names its label, a config key, or a section entity it mentions, it is dated by the stamp (`AS OF`); otherwise it stays as it is. Rules version 44 re-reads docs once so existing stores get this.

**A row touches the fields it changes.** When the section is a table, its columns name fields. A row about an entity touches only the values about the same field ("Anglio target" does not date "Anglio ticket"). If either side names no field, or the row retires or renames the entity, the whole entity counts as touched, as before.

**After upgrading.** Docs the rules read at an older rules version are read again once by the next `import docs`, by rules only: no AI section is sent twice, and facts already in memory are not added again.

**When the stamp changes.** Verify the section again, edit the stamp (`verified 2026-02-01T09:30Z against cfg f9e8d7c`), and run `import docs`. Everything the old stamp vouched for is taken back as one group: its accepted facts are retired in a single journaled write (reason `trusted section re-stamped a1b2c3d → f9e8d7c`) and its candidates are rejected, both by the automatic reviewer. The values under the new stamp import as new candidates, even if some are unchanged, and are accepted the same way. The report lists `trusted_sections` for each doc (heading, `current` or `stale`, stamp, fact count) and `trusted_retired`, and prints one line for each. A heading that is only renamed is not a re-stamp. A stamped section you did not list in `trusted_sections` keeps the earlier behaviour: its facts are reported as `sections_restamped`, not retired. Reference: [`doc_import.trusted_sections`](./memory-config.md#doc_import).

### Check A Record File Before Appending

`mnema validate --file <path>` (or `--stdin` with the records piped in) checks records you wrote by hand or generated, and writes nothing. The input can be one JSON object, a JSON array, or JSONL (one record per line, blank lines skipped); `append` takes the same three forms. A line that does not parse is reported by line number, for example `ledger.malformed_jsonl records.jsonl:3`.

The records are checked against the project records file as well: `supersedes` and `superseded_by` may name records already in `.mnema/events.jsonl`, and the existing record does not have to link back, because the file is a proposal that is not applied yet. An id that exists nowhere fails with `ledger.supersession_missing`. A file record with the id of a records file record replaces it for the check, so an edited copy of `events.jsonl` validates as a whole; an id repeated inside the file fails with `ledger.duplicate_id`. Records that link to each other inside the file must still link both ways.

## Stage 3: Put Generated Blocks In The Docs

Where a doc lists facts that now live in memory, replace the hand-kept list with a marker block:

```markdown
## Known Traps

Hand-written context about this area stays here and is never touched.

<!-- mnema:begin traps -->
<!-- mnema:end traps -->
```

```bash
mnema project docs --sync-blocks docs/hazards.md docs/state.md
```

| Block | Typical home |
| --- | --- |
| `current-state` | State tracker |
| `handoff` | State tracker, "next action" section |
| `traps` | Hazards file |
| `scripts` | Agent instruction file or README |
| `open-questions` | State tracker or plan |
| `retired-superseded` | Index or an appendix, so old conclusions stay findable without reading as current |

The sync rewrites only the text between markers, holds accepted records only, and leaves a doc without markers untouched. A malformed marker stops the whole call before anything is written. Re-run the sync after each review. `mnema project docs` also writes the same sections to `.mnema/projections/` for projects that prefer not to embed them.

## Stage 4: Check Drift In CI

```bash
mnema docs drift
mnema project docs --sync-blocks docs/hazards.md docs/state.md --check
```

`docs drift` checks `README.md`, `AGENTS.md`, `CLAUDE.md`, and `docs/` by default, or the paths you pass. It exits 2 when a generated block is stale or a marker is malformed. It also exits 2 when prose names a superseded, expired, retired, or rejected record id, or a retired script path, with no qualifier such as "superseded" or "retired" on the same line, an adjacent line, or the nearest heading. Accepted traps and scripts that no doc mentions are listed as informational and do not fail the check. Every finding cites `file:line` and the record ids.

## Stage 5: Replace The Read-First List With Boot Context

Replace the "read these docs first" list in the agent instruction file with a short protocol:

```markdown
At session start, run `mnema boot --task "<task>"` (or call `mnema_boot`) and read
the docs its records cite. Before writing a new script, run `mnema tool find "<intent>"`.
Before a risky command, run `mnema guard --cmd "<command>"`. At session end, run
`mnema close-session`.
```

Boot context is budgeted and cites each record's evidence, so an agent can load the facts it needs for a normal task without reading every doc, and open the full doc only when a cited record points to it. Keep the plan and architecture docs as prose that the boot records cite. With the scaffold's hooks installed, boot, the guard, and capture already run automatically; the protocol is the fallback where hooks are not available. MCP registration is optional; see [Project Memory MCP Server](./project-memory-mcp.md).

## Rolling Back

- Delete a marker pair and the text between them to return that section to hand-written prose.
- Delete `.mnema/` to remove memory entirely, after `mnema hooks uninstall` and `mnema schedule uninstall`. The docs keep their last synced text.
- Guard blocks stay off unless someone switches the policy to `block-capable` and adds rules, so nothing else needs to be undone.
