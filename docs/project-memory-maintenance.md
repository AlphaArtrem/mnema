---
title: "Project Memory Maintenance"
sidebar_label: Maintenance
description: Automatic review and the digest, evidence freshness, the health report, nightly upkeep, self-repair, compaction, moving memory, and migrating an older store.
sidebar_position: 6
---

# Project Memory Maintenance

This guide covers keeping a project's memory under `.mnema/` healthy over months: automatic review and its digest, evidence freshness, the health report, the maintenance command, the scheduled nightly upkeep, self-repair and quarantine, compaction of old records, moving memory to another checkout or project, and migrating an older store. Commands run from the Mnema checkout (`mnema ...`) with `--root <project>`, or from the project root without `--root`.

Everything here reads the JSONL records file directly. SQLite is only a cache and is never needed to review memory health.

## What You Still Do

Almost everything on this page runs by itself once a project is scaffolded: hooks capture and review, commits trigger freshness checks, and the nightly upkeep does the rest. The human part is small:

1. **Read the review digest when asked.** A session that starts with "N items need your review: see .mnema/projections/review-digest.md" means auto-review or a freshness recheck left something only a person can decide. Open the digest, or run `mnema review digest`.
2. **Decide each item.** `mnema review accept <id> --reviewer human`, `review reject <id> --reviewer human`, or `review edit <id>` then `review auto`. The reviewer is always explicit: `accept`, `reject`, `supersede`, and `merge` without `--reviewer` are assumed human only at an interactive terminal, and are refused (`review.reviewer_required`, nothing written) from a script, a loop, or an agent's shell, so nothing is recorded as an agent by default. Candidates an agent was asked about and left for a human need `--reviewer human`. For a possibly stale record, record the fact again with current evidence and `review supersede <new id> --supersedes <old id>`.
3. **Occasionally look at the health report** (`mnema report`, or `projections/report.html`) for aging open questions and weak evidence.
4. **Decide policy.** Which commands are human-only, whether the guard may block, and which AI may see project content. Nothing on this page changes the policy.

## Automatic Review

Hooks and importers fill the inbox with candidates. `mnema review auto` triages them so a person only looks at what a machine cannot settle:

```bash
mnema review auto --dry-run          # what it would decide; writes nothing
mnema review auto                    # apply: accept, reject, merge, or escalate
mnema review auto --no-ai --limit 10 # machine checks only, ten candidates
mnema review auto --retry-escalated  # also re-run escalations a re-anchor or a new reviewer can settle
mnema review digest                  # what needs a human; writes projections/review-digest.md (a manual accept/reject/supersede/merge/edit refreshes an existing digest)
mnema review digest --since 24h --json
```

It decides the candidates that cost no reviewer call first, on a deterministic path:

- a quote that is gone (reject);
- an exact duplicate of accepted memory (merge);
- a fact from a current trusted live-state section (accept);
- imported script inventory and commit artifacts with machine-verified evidence (`auto_review.inventory_without_ai`);
- a low-risk fact the doc importer's rules read whose statement is the cited doc text (`auto_review.verbatim_without_ai`, below).

These are free, so they cannot starve anything. `--limit` and the AI budget do not apply to them; they have their own cap, `auto_review.free_limit` (default 500), and the run's time box. A run with `--limit 25` therefore still clears every quote-gone and exact-duplicate candidate in a 6,000-item inbox, up to that cap. Without this the fix for `tool find` sat behind a thousand measurements and was never reached. With `--no-ai`, or no reviewer configured, the inventory is not split off and `--limit` means exactly itself for everything but the quote-gone, duplicate, and trusted candidates, which cost nothing either way. The run summary says how many candidates were decided deterministically, how many with the AI reviewer, and how many were deferred.

Everything else it takes most valuable first (`auto_review.priority`), never oldest-first:

1. anything that retires or contradicts an accepted record;
2. trusted and live-state facts (a trusted stamp, or the tag `live`);
3. traps, invariants, and operator actions;
4. decisions;
5. failures, then open questions and results, then scripts, workflows, and artifacts.

Within a tier, facts recorded by an agent or person come first, then doc facts, session captures, commits, and script inventory. Within that, the newest source doc comes first: its last git commit time, or its file mtime when it is not in git (a candidate that cites no file uses its own creation time), then the newest `created_at`. A project that sets its own `priority.types` keeps its tiers as written; only the correction and live-state ranks above them and the newest-first rule inside them are fixed. A large imported inventory therefore never keeps the traps behind it waiting, imported facts about current state are not stuck behind thousands of older rows, and a correction never waits behind the record it corrects. For each candidate it:

1. Validates the schema and scans for secrets.
2. Moves each citation to where its quote is now. A doc edited after it was imported leaves every fact citing line numbers that have shifted; without this the reviewer is handed whatever moved into those lines and, quite correctly, says the evidence does not support the claim. The quote is looked for exactly, then with whitespace collapsed, then by a bounded word overlap, and a renamed file is followed. This only moves a citation: a quote that is nowhere in the file stays where it is and is still reported as contradicted.
3. Verifies every evidence entry against the project: cited files and line ranges exist inside the root and the quote is really there, cited commits exist and touch the claimed paths, cited commands appear in the captured session transcript, and cited test output parses to the quoted counts. URLs and conversation notes cannot be checked. Any contradicted entry (a fabricated quote, a line past the end of the file, a commit that does not exist) rejects the candidate; no verified entry escalates it.
4. Compares it with current accepted memory: an exact duplicate is merged into the accepted record; a conflict (same type, scope, and subject, different statement) escalates.
5. Tiers the risk. Scripts, workflows, results, experiments, and failures are low risk by default, and so are commit artifacts from the git importer (the post-commit hook) whose commit evidence is machine-verified: they only state that a commit exists, an `artifact` never drives a guard rule, and without this every commit would land on the digest (`auto_review.low_risk_commit_artifacts: false` turns it off). Decisions, invariants, operator actions, supersessions, anything that would block or need a human in the guard once accepted, and anything superseding accepted memory are high risk — except a re-imported script record that supersedes nothing but an old placeholder ("Review imported script command ..."), which states nothing to contradict.
6. Optionally asks an AI reviewer whether the evidence supports the statement and whether it contradicts current memory.

Low-risk verified candidates are accepted (when an AI reviewer is configured, only if it agrees). **Verbatim rule facts** are the exception: a low-risk candidate the doc importer's rule pass created (tag `rule-extract`, never `ai-extract`, and never one an agent or person recorded) whose evidence is all machine-verified and whose statement equals, or is contained in, the cited lines is accepted with reason `verbatim_rule_fact` and no reviewer call, no budget, and no `limit`. The comparison ignores Markdown markers, backticks, list bullets, table pipes, whitespace and case, and nothing else, so a statement that adds, drops or rewords anything still goes to the reviewer. A benchmark adoption had 1,047 of 1,602 candidates of exactly this kind; a model call on them adds nothing a quote check does not. High-risk types (decisions, invariants, operator actions, supersessions), anything that would gate the guard, anything superseding accepted memory, and every AI-extracted fact never qualify; `auto_review.verbatim_without_ai: false` restores the reviewer for all of them. Imported script inventory and commit artifacts whose evidence all verifies are accepted without a reviewer call (`auto_review.inventory_without_ai`, on by default), which saves most of the calls a fresh import would cost. High-risk candidates are accepted only when the AI reviewer's escalation model supports them: at `auto_review.verified_evidence_min_confidence` (0.6) when every citation was machine-verified, and at `auto_review.high_risk_min_confidence` (0.7) otherwise. `contradicts` and `insufficient` escalate at any confidence, and without an AI reviewer a high-risk candidate always escalates. Every decision is recorded as a normal review with reviewer `auto`, each stage's result, the model id, and fingerprints of the cited content, so it can be audited and undone with `review supersede`, `review reject`, or a new record. A record accepted this way only ever warns in the guard unless the policy sets `auto_review.allow_auto_block`.

**Batched review.** Candidates that cite lines of the same doc are reviewed together: one reviewer call gets the cited text once, with each candidate's statement, quote, and cited lines, and answers a verdict (`supports`, `contradicts`, or `insufficient`, with a confidence and a short reason) for each. Candidates are grouped by doc, not by section, so a traps doc with one heading per item packs as well as a flat one (grouping by leaf section averaged about four candidates a call on such a doc). Each doc's candidates are taken in the order of their cited start line and packed into batches of up to `auto_review.ai.batch_size` (default 25, 1 to 50; `1` reviews one candidate per call, as before) whose text stays within `auto_review.ai.batch_max_chars` (default 24000, 2000 to 100000). The text is the union of the cited ranges plus three lines either side, merged where they overlap or touch, numbered `N| text`; each range is led by a `[section: ...]` line naming the heading path of the candidates in it, so the model sees which section each came from, and the request lists them as `sections`. A candidate alone in its batch, or whose own lines do not fit, is reviewed on its own. 40 candidates in 40 one-item sections of one doc are two calls at the default size.

**Parallel calls.** The batch calls, and the one-by-one calls a batch falls back to for a candidate it gave no usable verdict, run up to `auto_review.ai.concurrency` at a time (default 3, 1 to 8; `1` is one after another). A benchmark adoption made 93 batch calls one at a time at 60 to 115 s each, about 97 minutes; three at a time should take about a third of that. Only the provider calls overlap. Each call takes its place in `ai.max_reviews_per_run` before it starts, so calls in flight never spend more than the budget, and none starts when too little of the run's time box is left. Results are applied afterwards in queue order, one at a time, with the same check that skips a candidate a person reviewed meanwhile, so the decisions are the same as a one-at-a-time run's (a duplicate is merged into the candidate queued first, whichever call answered first). If one call finds the provider out of quota or logged out, no further call starts, the answers that did arrive are applied, and the candidates whose calls never happened wait for the next run. The run summary says `N batch call(s), up to C at a time`, and `mnema import docs --plan` divides its review-time estimate by the same number. Each parallel call uses the provider's short-term quota at once; on a small plan lower `concurrency`.
- **Verdicts keep their meaning.** Each verdict is judged against the same thresholds as a one-at-a-time review, with its own candidate's risk tier, so a high-risk and a low-risk candidate can share a call and a weak high-risk verdict still escalates. The batch is judged against the section text only; conflicts with accepted memory are still found by the machine stages before the call.
- **Missing answers are re-asked.** An id the answer leaves out, an entry that is not a valid verdict, and a malformed or failed answer all fall back to reviewing that candidate alone in the same run. Unknown ids are ignored and the first entry for an id wins.
- **The budget counts calls.** `max_reviews_per_run` counts reviewer calls, so a batch of 25 costs one. Fallback calls come from the same budget; when it is spent the rest are deferred, not escalated.
- **A provider that runs out defers the rest.** If the provider is unavailable for the batch (quota, signed out), every candidate in it and every group after it is deferred without another call; provider fallback under `auto` applies to the batch call too.
- **Nothing else changes.** Each candidate is still applied only if it is still in the inbox, unedited and unreviewed by a person (`skipped_changed` otherwise). A candidate that duplicates one accepted earlier in the same run is merged, as in a one-at-a-time run. The run summary reports `ai_calls` and `batched: { calls, candidates }`, and prints `N candidates reviewed in M batch call(s)`.

Each run prints its time and reviewer calls (`Time: 72 ms; 0 reviewer call(s)`), and each decision records its own time (`reviewed_at`) and how long it and its reviewer call took (`auto_review.elapsed_ms`, `ai_ms`). A reviewer call the run's time box would cut short is not started, and one it did cut short leaves the candidate for the next run instead of sending it to a human.

Each run also reports how many citations it re-anchored and what caused its escalations (`Escalated by cause: ai_insufficient 4, duplicates 1`), so a queue that is really one tuning problem does not look like a hundred judgement calls.

The digest is the one page to read. It lists each escalated candidate with the reason, the same breakdown by cause, automatic rejections, and counts for the window (default 7 days). Decide an escalation with `review accept`, `review reject`, or `review edit` followed by `review auto`. A re-run skips escalations whose content and reviewer settings did not change; `review auto --retry-escalated` re-runs the ones that stopped at the evidence or reviewer stage, which is what to use after docs moved under an existing queue. Escalations waiting on a conflict or a schema problem are never retried automatically. Each escalation is retried once per unchanged input: a retry that reaches the same verdict is marked, and the next run moves on to the escalations behind it instead of re-queueing the same head of the list. Anything that really changes — a re-anchored quote, an edited record, a new confidence floor, a different reviewer — changes the input and brings the candidate back through the ordinary path.

### Running Beside A Person

A background review can run while you review by hand. One lock protects the data: the memory lock (`.mnema/cache/memory.lock`) covers every write to `events.jsonl` and `inbox.jsonl`, and a run reads the inbox only after it holds its run lock, so it never starts from a stale copy. The run locks (`.mnema/cache/auto-review.lock` for review and recheck, `upkeep.lock` for upkeep) only keep two runs from overlapping; a second run skips, or a recheck waits, and neither lock protects any data. A run lock is held with a heartbeat, so a long run keeps it, and one whose process died is taken over at once. Releasing never removes a lock another run now owns, so there is no lock file to delete by hand.

Each decision is applied only to the candidate the run decided on. If you accept, reject, or edit a candidate while a run is still working through the queue, the run skips it and counts it as `skipped_changed` (`Result: ... 0 failed, 2 skipped because they changed or were reviewed meanwhile.`). That is not an error: nothing was written for that candidate, your decision stands, and an edited candidate is reviewed again on the next run with its new content.

### A Pending Correction

An accepted record is only as current as the queue behind it. When an unreviewed candidate retires a record, or states something else about the same subject, the record is labelled wherever it appears:

```text
- `mem_...` [decision/project/accepted] PENDING CORRECTION (unreviewed candidate mem_... reports it retired or replaced; treat as disputed): ...
```

It is also counted by `doctor` and `report` as a stale accepted record, kept out of session-start context, and the candidate correcting it goes to the front of the review queue. Reviewing that candidate clears the label — `review reject` when the correction is wrong (the rejected record keeps its statement but drops its supersession claim, so the record it named stays current and unlabelled), `review accept` or `review supersede` when it is right (both write the supersession links the records file requires). Detection is by subject, so a correction worded about a differently named subject is still only found by a person, or by `search --include-candidates`.

Three things hold for every review that changes a supersession link:

- **Two corrections for one record chain.** If a second candidate names a record that is already superseded, accepting it adds its id to that record's `superseded_by` next to the first one; both candidates carry `supersedes` for it, and the records file stays valid. Rejecting either one leaves the other's link alone.
- **An id that is not in the inbox is explained.** Reviewing a record that is already decided (accepted, rejected, retired, or superseded) fails with `review.not_in_inbox`, which names its state and what replaced it, and writes nothing. `review supersede <candidate-id> --supersedes <id>` replaces the record with a newer candidate, and [`mnema amend <id>`](#correcting-an-accepted-record) corrects an accepted record directly. An id found nowhere still reports `review.missing_candidate`.
- **An old problem elsewhere does not block a review.** A review is refused only for problems on the records it writes or changes and the records they link to. Anything else already wrong in the records file (a hand-edited one-sided link, say) is printed as `warning: <code> ...` after the outcome (and returned as `warnings` over MCP), and `mnema validate` still fails on it until it is fixed.

### Correcting An Accepted Record

A wrong accepted record is fixed with a command, never by editing `events.jsonl`: a hand edit bypasses the memory lock and the supersession links the records file requires, and a one-sided link is what used to block reviews. Pick the command by where the record is:

| The record is | Use |
| --- | --- |
| A candidate in the inbox, wording wrong | `mnema review edit <id> --statement ...` (evidence cannot change) |
| A candidate that replaces an accepted record | `mnema review supersede <candidate-id> --supersedes <id> --reviewer ...` |
| Accepted, and you know the fix | `mnema amend <id> --statement ... --reviewer human` |
| Wrong and nothing should replace it | A record saying so, superseding it (`amend` with the corrected claim), not a deletion |

```bash
mnema amend mem_decision_ab12 --statement "The widget limit is sixty." \
  --evidence file:docs/limits.md:3-4 --quote "limit is sixty" \
  --reason "the limit was raised" --reviewer human
# Amended mem_decision_ab12 → mem_amend_9f31c0d2e4a1
```

`amend` appends one accepted successor and marks the old record `superseded` (with the backlink) in a single locked, journaled step, so the records file never holds half a correction. The successor gets a new id, supersedes the old record, and keeps its type, scope, subject, tags, and confidence unless you pass `--subject`, `--type`, `--scope`, `--confidence`, or `--tags`; its evidence is the old record's unless you pass `--evidence` (repeatable, `kind:ref`, each optionally followed by `--quote`). The reviewer is recorded as the one who made the correction, `--reason` is stored as `review.reason`, and `--json` prints `{ ok, old, new, record }`. Search and session-start context return the successor and not the superseded record; `search --historical` still finds the old one.

The target must be a current accepted record. A candidate is refused with `amend.not_accepted` (use `review edit`); a superseded, retired, or rejected record with `amend.not_current`, naming the record that now stands in its place; an unknown id with `amend.missing`. Nothing is written in those cases. `--reviewer` follows the review rule (required unless a person is at an interactive terminal), `amend` is refused inside a headless AI reviewer (`review.headless_refused`), and over MCP the same correction is `mnema_review` with `action: "amend"`, `edits`, and optional `evidence` and `reason`, recorded as `agent`.

To propose records without accepting them, `mnema append --candidate --file records.jsonl` writes them to the inbox as unreviewed candidates: any status, review decision, or `superseded_by` in the input is dropped, and `supersedes` is kept. Plain `append` still writes straight to the accepted records file.

### Two Accepted Records That Disagree

Accepting a correction does not always retire what it corrects, and two accepted records can end up giving the same live quantity two different values. Both are labelled wherever they appear:

```text
- `mem_...` [invariant/project/accepted] DISPUTED (two current records disagree: mem_... on batch; check which is current before acting): ...
```

Search reads the newer, better-evidenced one first and still returns the other, so the disagreement is never hidden. `doctor` and `report` list each pair with the quantity and the two values, which is what to supersede.

The check is deliberately narrow, because a false dispute on every session start is worse than none. The two records must be about the same thing, by one of three routes: both write the same configuration key as code (a dotted key or an underscored environment name — a bare flag like `--apply` is not one); both have the same `section` and the words their subjects share cover most of the shorter subject; or neither has a section and their subjects share at least three words that cover most of the shorter subject. A section on one side only is not enough without a shared key. Shared number words never count, so two dated readings whose subjects both carry a date are not about one thing on that account.

History never disputes. A record about one day is true on that day and contradicts nothing current, so these pairs are never reported ([Facts about one day](#facts-about-one-day)): a pair with a dated fact (a stored `as_of`, a commit-only record, a dated subject, or a quoted row that opens with a date) or an archive chunk; a pair where both sides read as dated reads, because each statement or quote names a day or says when it was measured, stored `as_of` or not; a "since" statement that a newer statement about the same thing replaced; and a trusted record beside one that is no longer current, which is precedence ([How Search Orders Answers](./memory-and-docs.md#how-search-orders-answers)) rather than a disagreement. Two records that cite the same document and section at adjacent or overlapping lines (up to two lines apart) are two halves of one statement and are not a dispute either. Two current, undated records that pass the focus test and disagree still are.

The pair must also give different values for the same labelled quantity, in the same unit, where a quantity stated in minutes or megabytes is never the same quantity as one with no unit at all; lead with the same subject word, because a subject that opens with the thing it is about names it there; and neither may mention the other's value anywhere, so a record describing a change ("promoted from 0.02 to 0.30") disputes neither side of it. Two rows of the same document table, two facts *about* documents, and two `script` records that each cite a file the other does not (two tools, not two claims about one) are never a dispute. A disagreement with no numbers in it ("counts every account" against "counts only the buying one") needs meaning rather than arithmetic and stays a job for review.

`doctor` and the health report print each pair with the day each side is about (`as of 2026-09-15 and undated`), so a date mismatch shows without reading the statements. Every qualifying pair is reported, in a stable order by record id, so a pair keeps its place as memory grows around it. "Distinctive" bounds the scan and never decides which pairs exist: a subject word counts as a name unless it appears in more than 40 accepted records (or 1% of them, whichever is larger), a ceiling that does not shrink as a project accumulates records about one subject. `doctor` and the health report print the first 20 pairs and say how many more there are; `doctor --json` lists them all.

### Which AI Reviews

Step 5 uses the owner's own AI when one is available: an OpenAI-compatible endpoint you configured, else a signed-in Claude Code CLI, else a signed-in Codex CLI, else none (machine checks only). No API key is required. `mnema ai status` shows what this machine resolves to. Providers, keys, what leaves the machine, and how to turn it off are on [Which AI It Uses](./ai-providers.mdx).

### From Hooks

With `auto_review.trigger` set (the scaffold writes `["session-end", "post-commit"]`), the Stop, SessionEnd, and git post-commit hooks start `review auto --background` detached after capturing, so the hook returns at once. The run is time-boxed by `auto_review.timeout_ms`, never overlaps another run, refreshes `review-digest.md`, and logs a summary line to `.mnema/cache/hook.log`. Set `"trigger": []` to run auto-review only by hand or from a schedule.

A hook does not start a run that cannot decide anything. It skips, and logs why to `hook.log`, when nothing changed since the last background run (the inbox file, the AI provider's health and the policy file are fingerprinted in `cache/auto-review-state.json`), when the AI provider is still unavailable and nothing else changed, or when the last run started less than `auto_review.min_interval_minutes` ago (default 10; 0 turns the debounce off). A run that starts while the provider is down makes only machine decisions, and a run that changed nothing does not re-warm embeddings.

### Triage

`mnema review triage` makes every decision a machine can make over the whole inbox, with no AI and no limit: it rejects candidates whose only file evidence is a doc classed `archive` or `transient` (`doc_import.classes`; those docs are searched as dated chunks or skipped, never reviewed as facts), rejects candidates whose quote is gone from the cited file, and merges exact duplicates of accepted memory. `--dry-run` reports the counts and writes nothing; `--json` gives `before`, `after`, `rejected`, `merged` and `reasons`. Upkeep runs it first in its auto-review step. On a copy of a live store it closed 631 of 3,925 candidates (583 citing archive reports).

#### Baseline cut

Use it on a long-running project with a large old review backlog that the reviewed baseline already covers, when you want the full review trail only from a chosen point on. Preview first, then run for real:

```sh
mnema review triage --before 2026-11-13T02:10:15Z --dry-run
mnema review triage --before 2026-11-13T02:10:15Z
```

After the cut, `mnema review auto --since <cut>` spends the AI budget on post-cut candidates only; older ones stay in the inbox untouched.

- It rejects unreviewed and auto-escalated candidates created before the cut as reviewer `auto`, with the reason `baseline cut <iso>: superseded by the reviewed baseline`.
- It keeps `trap`, `invariant`, `decision` and `operator_action` candidates that have no accepted near-duplicate. The check is the embeddings duplicate check auto-review uses, with no model calls, and falls back to lexical matching when embeddings are off. `--keep-types <type[,type]>` changes that list; `--keep-types none` empties it.
- Accepted records are never touched. A later `import docs` does not re-propose a rejected fact with the same wording.
- Kept candidates then go through `mnema review auto`; auto-escalated ones need `--retry-escalated`.

There is no un-reject. Before a real run, back up `.mnema` (excluding `cache/`); restore the backup to undo. A single wrongly rejected fact can be filed again with `mnema record`.


When a low-risk candidate escalates only because the AI reviewer was unavailable, the Stop hook may ask the working agent to review it; see [In-Session Review](./ai-providers.mdx#in-session-review).

## Stage And Handoff

Two light record kinds pass "where are we" and "what is next" between sessions without a review step.

```bash
mnema stage "Step 2 of the rollout: migrating the billing tables"
mnema handoff --stdin < next-session.md     # or: handoff "<text>" | handoff --file notes.md
mnema stage                                 # prints the current stage and when it was recorded
mnema handoff --json                        # { "ok": true, "handoff": { id, text, created_at } | null }
```

- **`stage`** is one line saying where the project is now (up to 500 characters).
- **`handoff`** is what the next session needs: state, open threads, the first thing to do (up to 6,000 characters and 80 lines).
- Both are accepted at once (`reviewed_by: auto`) and never enter the inbox, `close-session`, or auto-review.
- Latest wins: each write appends a new record that supersedes the previous one; the old line is never rewritten, and readers derive the `superseded` status and backlinks when they load, so `validate` passes. Writing the same text again changes nothing. Because writes only append, two clones that each record a stage merge without conflicts.
- Secrets in the text are redacted before it is stored. Seed phrases and key bytes are redacted in new text at every entry point (`record`, `append`, `import`, `close-session`, hook captures, `review accept`/`edit`/`merge`/`supersede`, `amend` and `share propose`), with `warning: possible seed phrase or key bytes redacted at <path>` on stderr. They are never rejected, and the same patterns mask text sent to AI providers and embedding services. A phrase is a plain space-separated lowercase run of 12 or more BIP39 words, or exactly 12, 15, 18, 21 or 24 words in a separated, numbered, comma, hyphen, dot, underscore, JSON-array or Title Case form. Key bytes are exactly 32 or 64 values 0-255, in brackets or after a key label (`secret`, `private`, `keypair`, `seed`, `sk`). Records already stored are never re-checked, so a stored phrase still validates. Each record cites the git commit it was written at, when there is one.

## Attempts

Long trial-and-error work (performance tuning, research, experiments) loses what it already ruled out when Claude Code compacts the conversation. Each summary is built from the one before, and it keeps code changes and next steps but drops negative results, so a later session suggests re-testing ideas that were already disproved. Attempts keep that list outside the conversation.

```bash
mnema attempt "Jito bundle send path" --thread speed --verdict disproved \
  --result "p50 send->land 412 ms vs control 398 ms, n=200" --ref "~/send-path-timing/2026-11-20"
mnema attempt "Nozomi relay" --thread speed --verdict running   # later: --verdict confirmed
mnema attempt                    # the card: threads with an attempt in the last 30 days
mnema attempt --thread speed     # one thread, every attempt; --all for every thread; --json
```

- **One record per idea and thread.** `--thread` names the line of work (lowercase letters, digits, hyphens). `--verdict` is `running`, `disproved`, `confirmed` or `inconclusive`. `--result` (up to 500 characters) holds the numbers, and `--ref` (up to 300) says where the raw results are. A finding (`disproved`, `confirmed`, `inconclusive`) needs `--result`.
- **Latest wins per idea.** Recording the same idea again with a new verdict, result or ref supersedes the old record. Case, spacing and trailing punctuation don't make it a new idea. Repeating the same outcome changes nothing. Leaving out `--result` or `--ref` keeps the earlier values only while the verdict is unchanged; a new verdict needs its own `--result` (`--ref` may carry over), so an old number never sits under a new verdict. Each verdict change, and each result change under the same verdict, adds `(earlier: DISPROVED 2026-11-18 — <result>)` to the statement. The three most recent are kept, with `(+N older)` for the rest, so a retest does not erase what it overturned.
- **Identity is taken before redaction.** The idea's identity is a hash of the raw text, so two ideas that differ only in a redacted value (two wallet addresses) stay two records. Opaque tokens (a segment of 24 or more letters and digits mixing both, judged per segment between `-`, `_`, `.` and `/`, so model names and result file names survive, and a 7-40 character lowercase hex git SHA survives in `--ref`) show as `[redacted:<6 hex>]`, a short hash of the value, so they can be told apart without exposing them. Anything a pattern redacts (`password=`, API keys, URLs with credentials, seed phrases, byte arrays) is a plain `[redacted]`, with no hash derived from it. Records written before this fall back to matching on the idea text.
- **Accepted at once, marked as unreviewed.** Like stage and handoff, with no inbox. Attempts are `experiment` records tagged `attempt`, the verdict and `agent-recorded`, with `medium` confidence: the only evidence is the CLI call, so freshness checks and reconciliation never retire one because an external results folder moved, and the card does not present them as verified. Secrets are redacted.
- **Warnings at write time, never blocking.** On stderr in text mode, and in `warnings` with `--json`: a similar idea (three or more words) in another attempt (`similar attempt <id> (<thread>, <VERDICT>): <idea>`), the first attempt in a thread when other threads exist (a likely misspelled thread name), and an existing `result`, `experiment` or `failure` record with a similar subject (`memory already has <id>`). Each is capped at three.
- **Shown after every compaction.** The `session-start` hook adds an attempts card after the session card (see [Hooks And The Guard](./hooks-and-guard.md)), headed as agent-recorded and unreviewed. It is rebuilt from the records each time, so the sixth compaction shows the same list as the first. Order: running (updated in the last 12 hours, five at most), ruled out, stale running (no update for 12 hours, shown as `running? no update since <time>`), confirmed, inconclusive. A forgotten `running` record therefore cannot push ruled-out ideas off the card. Dates are `YYYY-MM-DD` and a line is cut at 400 characters, keeping the idea's start (at most 45% of the width, 40 characters minimum) and the result's start. The card is capped at 6,500 characters (with the 1,800-character boot card it stays under the 10,000-character hook limit). Over the cap it first narrows every line (400, 240, 170, then 130 characters; the idea and first numbers survive) so that all attempts still show. Only if 130 is not enough does it drop from the end of that order, newest kept first, and says how many it left out (`+N older not shown — run mnema attempt --thread <t> before re-testing any idea`). A thread with no attempt in 30 days shrinks to one line (`Idle thread <t> (last <date>): N ruled out, M confirmed`) instead of disappearing. The card stays under the cap with any number of threads: when ideas run out, whole threads collapse to one-line summaries, least recent first. At most five summary lines show, then `+N more threads: mnema attempt --all`.
- **Subagents get a short version.** The `subagent-start` hook adds ruled-out counts per recent thread and the five newest ruled-out ideas, 700 characters at most.
- **Kept out of the boot briefing and projections.** Attempts do not appear in `boot`, `boot --task`, `boot --lite`, the session card's traps and decisions, or the generated `current-state.md`, `handoff.md` and `traps.md`: a disproved idea such as "priority fee is set to 0" would read as live state. `search` and `show` still find them, and `search` labels them `agent-recorded`.
- **An unreadable records file is reported, not hidden.** If the records file fails validation (a bad merge), `mnema attempt` prints the diagnostics instead of a partial list, and the session-start hook says memory is unreadable and to run `validate`.

## Evidence Freshness

Accepted memory cites files, line ranges, and commits that keep changing. A freshness check compares each accepted record's evidence with the fingerprints stored when it was reviewed, so a fact whose source changed is never shown as current without a warning:

```bash
mnema freshness check              # classify and record; appends to .mnema/freshness.jsonl
mnema freshness check --dry-run    # classify only
mnema freshness recheck            # reconfirm, retire, or escalate records that may be stale
mnema freshness recheck --dry-run --no-ai
mnema freshness status [--json]    # recorded state plus what a check would find now; writes nothing
```

Each checkable evidence entry is:

| Class | Meaning | What happens |
| --- | --- | --- |
| fresh | The cited lines, file, or commit are unchanged. | Nothing. |
| moved | The same lines, or the quote, now sit elsewhere in the file, or in a file git reports as renamed (`git diff -M` from the commit recorded at the last verification, else the last 200 commits of `git log -M`). | The entry is re-anchored with a `reanchor` event carrying the new ref, such as `docs/build.md:5` or `docs/handbook.md:2`. |
| changed | The file exists, but the cited content differs. | The record becomes possibly stale (`needs_recheck`). |
| gone | The file or commit no longer exists. | The record becomes possibly stale. |

A change is judged where the record cites. A ref with a line range compares only those lines, so an edit elsewhere in the file changes nothing (the lines are found again if they moved). A Markdown ref with no range, on a record that has a `section`, compares that section's text with the section as it was when the entry was last anchored (read from git), not the whole file, so an edit to another section changes nothing. If the section is no longer a heading of the doc, the entry is `changed` with the reason "section not found"; if git cannot give the old section, the whole-file result stands. A ref with neither a range nor a section, and a test-output file, is still compared as a whole.

Records reviewed before evidence verification existed (or accepted by hand without it) get one `baseline` verification, which stores their fingerprints. A record last verified more than `freshness.max_age_days` ago (default 90) is verified again in full. Checks never edit `events.jsonl`; they append events to `.mnema/freshness.jsonl`, and a record's state is folded from that log when memory is read.

A possibly stale record is labeled `POSSIBLY STALE (cited evidence changed on <time>; recheck pending)` in boot context, search, tool lookup, guard output, projections, and generated doc blocks. The guard caps it at `warn` with a "may be stale" note, so it never blocks or gates an action. Session start adds one line, "N memories may be stale". `report`, `maintain`, and `doctor` count it.

A recheck runs each possibly stale record through the automatic review pipeline against its current evidence:

| Result | Decision | Effect |
| --- | --- | --- |
| Machine verification passes, and the AI reviewer (if configured) says `supports` | reconfirm | A `reconfirm` event stores the new fingerprints; the label goes away. High-risk records need the escalation model's `supports` at `auto_review.min_confidence`, as in auto-review. |
| Any evidence contradicted (a quote that is gone, a missing file or commit), or the AI reviewer says `contradicts` with at least `min_confidence`, on a record auto-review accepted (`reviewed_by: auto`) | retire | A new `retired` record with reviewer `auto` and the reason supersedes the old one, which leaves current memory. Scripts and workflows stay scripts and workflows, so tool lookup and the guard warn about the retired command. |
| The same finding on a record a human or agent reviewed | escalate | Never retired automatically: it stays labeled and appears under "Possibly Stale Memory" with a "possibly stale: ..." reason, so a person decides. |
| Anything else (no verified evidence, high risk without an AI reviewer, a malformed or failed answer, low confidence) | escalate | The record stays labeled and appears under "Possibly Stale Memory" in `review digest`. A re-run skips it until its evidence or the reviewer settings change. |

Possibly stale records that cite the same doc are rechecked together: one reviewer call judges up to `auto_review.ai.batch_size` of them (default 25) against the cited lines or section, sent once, within `auto_review.ai.batch_max_chars`, and up to `auto_review.ai.concurrency` calls run at a time. Each batch call counts once against `max_reviews_per_run`. Decisions are applied one record at a time in the usual order, exactly as for a single call (retire only `auto`-reviewed records, escalate the rest, reconfirm on `supports`). A record with no doc to show, a record the batch answer left out, and a malformed or failed answer are reviewed one call each; an unavailable provider or a spent budget defers the rest, and nothing is retired or escalated for want of an answer. `batch_size: 1` turns batching off. The recheck output says "recheck: N record(s) in M batch call(s)".

Retirement is the only recheck outcome that writes `events.jsonl`, through the same supersession backlink as `review supersede`. It is reversible the same way: record the fact again with current evidence.

With `freshness.trigger` set to `["post-commit"]` (the scaffold does this), the git post-commit hook starts `freshness check --head --background` detached. It checks only the records whose file or test evidence cites a path the commit changed (both sides of a rename) and, for a modified file, whose cited lines or section the commit's line hunks (`git diff --unified=0`) touch or shift: a record citing lines below an edit, or an equal-length edit above, is not checked. When the hunks are unavailable the whole file counts, as before. With `freshness.auto_recheck` it rechecks what it flagged, refreshes the digest, and logs one line to `hook.log`. It is time-boxed by `freshness.timeout_ms` and waits for the auto-review lock rather than overlapping a review run. A full check runs from `maintain` or by hand.

## Document Reconciliation

Freshness asks whether the lines a record cites still say what they said. That is not the same question as whether the document still says it. Edit a document so a value moves to a *different* line — a settings table updated while the change note below it is left alone — and the old record's citation is still verbatim, still fresh, and now wrong.

```bash
mnema reconcile                       # every document whose content changed since its last reconciliation
mnema reconcile --doc docs/live.md    # one document, whether or not it changed
mnema reconcile --fact mem_...        # check these live values now, and nothing else
mnema reconcile --ai off              # the deterministic checks only, no model call
mnema reconcile --dry-run [--json]    # report only; writes nothing
```

It also runs at the end of `mnema import docs`, over the documents that run re-read, so the nightly upkeep does it without being asked. Running it there is what lets a re-import see its own replacement: the facts extracted from the new content are already in the inbox when the comparison happens.

For each accepted fact that cites a document, three questions:

| Finding | What it means |
| --- | --- |
| quote gone | The record's quote is nowhere in the document any more. A quote that merely *moved* is followed (the same re-anchor search freshness uses), so moving text is never a finding. |
| value contradicted | A current fact of that document gives a different value for the same labelled quantity, about the same subject and the same day. Only a fact about *now*, or about the same day as the record, may correct it, so two readings taken two days apart are both kept. |
| document moved on | The document dates a later line about the same configuration key — one the record writes as code, so a venue name or a neighbouring file in prose does not count — while the record states its claim as current ("traffic is now split three ways") and carries no day of its own. A fact the document itself dates is served with that day instead of being disputed. |

What it does with a finding depends on how sure a machine can be:

| Action | When | Effect |
| --- | --- | --- |
| retire | The quote is gone and auto-review is what accepted the record | A `retired` tombstone with reviewer `auto` supersedes it, citing the old evidence. |
| supersede | A value contradiction where exactly one current fact of the document states the *same subject*, or records as applied what this record only stages ([Change-log precedence](#change-log-precedence)) | The same tombstone, citing both the old evidence and the new line, and naming the replacement record. |
| dispute | Everything else, and every record a human or an agent reviewed | An unreviewed `supersession` candidate tagged `doc-reconciled` names the record, which labels it `PENDING CORRECTION` everywhere it is read, keeps it out of session-start context, and counts it in `doctor` and the health report as "accepted facts contradicted by their own source doc". Reviewing the candidate settles it. |

A machine never overrules a person's review, and nothing is ever deleted. Requiring the same subject for an automatic supersession is deliberate: two facts that disagree about a related subject are usually two different facts — a residue in units against a sweep in minutes, or two rows of one table — and retiring either would lose a good record.

### Facts About One Day

A document states two kinds of thing about one setting. "The timeout is 30 seconds" is a claim about now. "| 2026-09-19 | DEPLOYED | the timeout went 15 to 30 |" is a claim about one day, and so is a section headed "Analysis written 2026-09-16". A fact taken from the second kind carries that day:

```text
- `mem_...` [decision/project/accepted] AS OF 2026-09-16: batch analysis: the batch size is 0.02 units ...
```

The day is stored as `as_of` (a date, never a timestamp) when the doc importer or the reconciliation pass extracts the fact, read from a dated row, a dated heading, or an "as of", "written", "measured", or "recorded" note. Words that mark *currency* rather than an era — "verified", "current", "live since", a bare "since &lt;date&gt;" — are deliberately not era markers, so a live-config section that says it was verified this morning still reads as the present state. Two more kinds of record are dated history:

- **A commit.** A record whose only evidence is a commit (what `mnema import git` writes) is about the day of the commit: "Cohort LIVE 2026-09-23: the first pooled book (24 wallets)" was true that day, and ranked first for "how many wallets now" on the pilot. New commit candidates store the author's day as `as_of`. Older ones read it from their evidence's `observed_at`, which is the day of the import, so it can be later than the commit but never earlier. A commit beside any other evidence is not dated this way.
- **A "since" line, once something newer exists.** "Roster — 29 wallets since 2026-09-23" is current while nothing about the same roster says a later day. When another record about the same thing states a newer day — a newer "since" or "as of", a newer trusted `verified_at`, a newer `as_of` or dated row, or a commit the records file dated — search reads the older line as a dated fact on its own date. That judgement is made on the ranked results each time and never stored, and a "since" record with no newer competitor is not penalised.

What the day changes:

- every read path prints `AS OF <date>` before the statement, so a dated fact is never mistaken for the present state;
- in "what is live or configured now" a dated fact follows the facts that claim no day of their own, newest day first;
- in a search or a task-matched briefing, a current fact about the same setting is read before a dated fact about an older day, whatever relevance said;
- a dated fact never disputes a current fact, and two statements about different days never contradict each other.

Records imported before this existed carry no `as_of`, and nothing about them changes on disk. Where a record's own subject or quoted row names its day, the read paths and reconciliation use that, so an existing store is protected without waiting for a re-import; from now on `mnema import docs` stores the day on the facts it extracts.

### Change-Log Precedence

A project's documents say the same thing twice: a live-config table lists a setting, and a dated change log records what was done to it. When the two disagree the change log is right — on the pilot a live-config table read "PENDING DEPLOY" for a change its change log had recorded DEPLOYED nine days earlier, and memory imported the stale line.

So a dated entry that records a change as **applied, deployed, landed, shipped, or released** outranks a line elsewhere marked **pending, staged, planned, or scheduled**, whichever line is newer, and between two applied entries the newer date wins. Negated wording ("is NOT deployed", "not yet applied") reads as pending. The rule decides which side reconciliation treats as current, what it supersedes, and which of the two a reader is shown first. Both vocabularies are policy fields — `reconcile.applied_words` and `reconcile.pending_words` — so a project that writes "rolled out" or "in flight" says so there instead of renaming its columns.

### The live-state pass

Those three checks are lexical, and they compare a fact with its **own** document. The case they cannot reach is the one that costs money: the value moved into a *different* document, in different words, and the sentence that corrects it restates the old number beside the new one. Loosening the comparator until it reaches that case was measured on a real store and it retired good facts instead, so the question is asked in language — and the answer is acted on only with evidence a machine verified.

With `reconcile.ai: auto` (the default) and an available provider ([Which AI It Uses](./ai-providers.mdx)), every run ends with a bounded pass over the current-value facts an agent acts on: a configured limit, a version, a roster, what is staged. A fact qualifies when it is a current-state type, carries a value (a number, a number in words, a version, a key, a flag), and either says it is current or states a labelled quantity. One fact is one call, capped by `reconcile.max_checks_per_run` (25); the model sees the lines the fact cites plus the passages of up to `reconcile.max_docs_per_check` documents that best match it, ranked over the documents' own text so a document memory has never read can still correct memory.

| Verdict | What has to hold | Effect |
| --- | --- | --- |
| still current | A quote found verbatim at the lines it cites | The check is recorded against a fingerprint of the exact text it was judged against, so the fact costs nothing again until a document changes. Without a verifiable quote, nothing at all happens. |
| superseded | A verbatim quote found at the cited lines, whose lines carry every number and date of the replacement, and three arithmetic checks below | The replacement is the document's own fact where memory has one, and otherwise is extracted from the quoted lines in the same run. Then the ordinary supersession: a `retired` tombstone, reviewer `auto`, citing both sides. On a record a human or agent reviewed, the label instead — a machine still never overrules a person. |
| unclear, unverifiable, or malformed | — | Escalated: named in the run report, kept in `reconcile-state.json`, and nothing is written. A model claim without evidence is not evidence, and labelling a good fact on one is the expensive mistake. |

The model decides whether two statements are about the same thing — the part arithmetic cannot do — and arithmetic decides whether the value moved. A `superseded` verdict has to pass all three, each added because it caught a wrong supersession on a copy of a real store:

- **a number, not a date.** The replacement must state a number the record does not. A document that adds the window a measurement covered has restated it, not replaced it.
- **the same unit.** A number's unit is the word written after it, whatever that word is: "2,074,080 lamports" and "0.00204 SOL" are one quantity, twice.
- **a labelled quantity.** Where the record states numbers at all, the lexical comparator must agree that some labelled quantity differs, so a record of nine measurements is not replaced by a fragment quoting one number that matches none of its labels. A record that states no number — "orders split three ways" — skips this one.

Anything that fails escalates. The model's answer is untrusted data throughout: one JSON object with exactly the expected keys, parsed strictly, with every line it was shown redaction-checked and size-capped first. `reconcile.ai: off` (or `--ai off`) leaves the deterministic checks alone and says so in the report.

### Coverage gaps

The other way memory is wrong about what is live is having nothing at all. The same pass records every run of lines in a "current state" section of a document that no accepted fact cites — a table row, a list item, a paragraph — into `.mnema/reconcile-state.json`, and extracts from up to `reconcile.max_gap_extractions` (5) of them through the ordinary doc-extract path, verbatim quote and all.

Session start and search then say so when the question matches one:

```
Coverage gap for this topic: memory holds no accepted fact from `docs/live.md` "landing arms"
(Live > 1. Current state, lines 72-73). If the question is about what is current there, say memory
has nothing on it rather than answering from an older record.
```

The note is ranked from the headings and topics memory recorded, so it costs one small JSON read and no document access.

## Semantic Judgement

The scaffold turns on semantic retrieval with embeddings provider `auto`: your OpenAI-compatible embeddings endpoint, else LM Studio with an embedding model, else Ollama with `nomic-embed-text`, else the built-in offline `local` provider. Voyage AI is used only when you pick it. Nothing needs configuring, and a provider that fails during a search falls back to `local` for the rest of the call, with a line in the answer saying so. `embeddings warm` does not fall back: it stops with the provider's error and a hint (see [Troubleshooting](./troubleshooting.md)). The order and how to pin a provider are on [Which AI It Uses](./ai-providers.mdx).

```bash
mnema embeddings warm                               # embed every current accepted record and archive chunk now
mnema search "why are the charts slow" --explain   # shows which provider ran
```

The same provider judges meaning in four places. Similarity alone never changes accepted memory:

| Where | What you see | What it can change |
| --- | --- | --- |
| `review auto` | "semantic near-duplicate of `mem_...`" merges; "possible near-duplicate" or "possible semantic conflict" escalations | Merges only with the AI reviewer's confirmation, or without one when the wording also mostly agrees; everything uncertain goes to the digest. |
| `review auto` after accepting a result or decision | "close open question `mem_...`" lines and a digest section | Closes a question only when the AI reviewer confirms the answer with confidence of at least `semantic.close_min_confidence` (0.9). |
| `guard` and the pre-tool-use hook | `semantic.similar_record` warnings when no record matched by path | Warn only, never block. In the hook it reads cached vectors only and stays within `semantic.guard_budget_ms` (150 ms), or is skipped; background auto-review and `maintain` keep the cache warm. |
| `close-session`, `report`, `docs drift` | `semantic:<score>` reasons on possibly answered questions; "Possibly Paraphrased Stale Claims (suggestions)" | Nothing: they are suggestions for a person. |

Tune thresholds in the policy `semantic` section. The defaults depend on the provider, because the offline `local` provider scores paraphrases lower than a model.

## Health Report

```bash
mnema report                 # Markdown to stdout
mnema report --html          # also writes .mnema/projections/report.html
mnema report --json          # the structured report
mnema report --as-of 2026-12-01T00:00:00Z
```

| Section | What it shows |
| --- | --- |
| Action items | Counted problems and informational items, most important first. |
| Memory growth | Records file and inbox counts by status and type, and records added per month with a running total. |
| Stale facts | Conflicting accepted records (same type, scope, and subject), disputed pairs (two accepted records giving one quantity two values), and accepted records that are expired or carry `superseded_by` links (the same checks as `doctor`). |
| Unresolved candidates | Inbox candidates and any candidate lines in the records file, oldest first, with age in days. |
| High-risk guards | Policy mode, blocked and human-only command patterns, domains with their effective outcome, and accepted records that guard with `block` or `needs_human` (including warn-only downgrades). |
| Retired or inactive records still referenced | Doc lines that name a retired script path or a superseded, expired, retired, or rejected record id (the `docs drift` rules), and current accepted records whose statement does the same. |
| Open questions aging | Accepted, current open questions with days open. |
| Evidence gaps | Current accepted records with one evidence entry, only conversation evidence, low confidence, or a cited project file that no longer exists. |
| Evidence freshness | Recorded freshness: possibly stale records with the reason, how many a recheck escalated, records never verified, records due for re-verification, and the last check time. It reads `freshness.jsonl`, not the files; `freshness check` looks at the files. |
| Compaction | How many records `mnema compact` would summarize. |

The report is deterministic: the same records file, inbox, policy, docs, and `--as-of` time give the same output. Without `--as-of` the current time is used, so ages change from day to day. Record text is untrusted: Markdown output keeps each value on one line, and the HTML page escapes every value, has no scripts, loads nothing external, and follows the system light or dark setting.

The MCP tool `mnema_report` returns the same report (`structuredContent` equals `report --json`, text equals the Markdown). It is read-only and never writes the HTML file.

`report.html` depends on the report time, so `project docs --check` does not compare it. Regenerate it with `report --html` or `maintain`.

## Maintenance Command

```bash
mnema maintain           # validate, rebuild index and projections, drift, report
mnema maintain --check   # same checks, writes nothing (for CI)
```

Steps:

1. Validate the records file, the inbox with the records file, and the policy. Invalid memory stops here with exit 1.
2. Run a full freshness check and record the results (with `--check`, classify only; unrecorded results are listed as information). Skipped when `freshness.enabled` is false. Maintain does not recheck; run `freshness recheck` or `upkeep`.
3. Rebuild the SQLite index (skipped with `--check`, and reported as information when `sqlite3` is missing).
4. Write the projections (`project docs`). With `--check`, compare them instead; out-of-date files are a problem.
5. Check the configured docs for drift.
6. Build the report and, without `--check`, write `report.html`.

| Exit code | Meaning |
| --- | --- |
| 0 | No problems. Informational items (aging candidates, evidence gaps, compaction candidates) may be listed. |
| 2 | Problems: conflicts, stale accepted records, possibly stale records (evidence changed after review), docs drift, or (with `--check`) out-of-date projections. |
| 1 | Error, including an invalid records file, inbox, or policy. |

Maintain never accepts, rejects, or supersedes records. Every fix still goes through review (see the `workspace:project-memory-maintenance` skill).

### Configuration

The `maintenance` section of `.mnema/policy.yaml` sets which docs are checked and the age thresholds (defaults: candidates 14 days, open questions 30 days, compaction 180 days). See [`maintenance`](./memory-config.md#maintenance) in Memory configuration.

```json
{
  "version": 1,
  "maintenance": { "docs": ["README.md", "docs"], "candidate_age_days": 14 }
}
```

### A Read-Only CI Check

`maintain --check` writes nothing, so it can fail a pull request build when memory has problems. This is separate from the nightly upkeep below, which writes.

```yaml
# .github/workflows/memory-health.yml (or the equivalent in your CI)
name: memory-health
on:
  pull_request:
permissions:
  contents: read
jobs:
  maintain:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/checkout@v4
        with:
          repository: <org>/<mnema-repo>
          path: .mnema-tooling
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: node .mnema-tooling/scripts/mnema.mjs maintain --check
```

If generated projections are not committed, drop `--check` in CI or run `mnema project docs` first, otherwise missing projections are reported as a problem.

## Scheduled Upkeep

Once a project is scaffolded, memory keeps itself current with one unattended nightly job. A human only reads the digest when the session-start note says something needs them.

```bash
mnema upkeep                      # the full job; exit 0 for any finding, 1 only for invalid memory
mnema upkeep --all                # repair and run background upkeep across all projects in ~/.mnema/projects.json
mnema upkeep --dry-run            # what a run would do; writes nothing, not even caches
mnema upkeep --time-budget 300    # bound the slow steps to 5 minutes (default upkeep.time_budget_s, 600)
mnema embeddings warm             # only the embedding warm-up step
```

Steps, in order (each listed with its status, duration, and counts):

| Step | What it does |
| --- | --- |
| validate | Self-repair (see [Self-Repair And Quarantine](#self-repair-and-quarantine)), then the records file, inbox, freshness log, and policy. Invalid memory records the run as `broken` and exits 1. Always runs. |
| freshness | A full freshness check, then a recheck of every possibly stale record (up to 500). |
| auto-review | Auto-review of the whole inbox, in passes of 500 until none is left or the budget is spent. |
| embeddings | Embeds every current accepted record into the cache, so the pre-tool-use hook's semantic guard has vectors. `off` when semantic judgement is off. |
| index | Rebuilds the SQLite index (`skipped` without `sqlite3`). |
| projections | Rewrites every generated view. |
| doc-blocks | Refreshes `mnema` marker blocks in the maintenance docs (`maintenance.docs`, else README, AGENTS, CLAUDE, `docs/`) that already contain markers. A doc without markers is never written; a doc with a malformed marker is left unchanged and reported. |
| docs-drift | Checks the same docs for drift and paraphrase suggestions. |
| compaction | Writes the compaction summary. |
| retention | Archives long-inactive records, compacts the freshness log and prunes old caches, at most once a day (see [Retention](#retention)). |
| digest | Writes `projections/review-digest.md` and counts what needs a human (escalated candidates plus possibly stale records a recheck escalated). |
| report | Builds the health report and writes `projections/report.html`. |

Behaviour:

- Routine findings never fail the run: drift, escalations, possibly stale records, a provider that is down, or a step that throws. A failed step is recorded with its error, the later steps still run, and the run status is `degraded`.
- The time budget bounds freshness, doc import, and auto-review. They stop at the budget minus a reserve (10%, 5 to 60 s) and are skipped once it is spent (`time budget used up`); the reserve is for embeddings, so records accepted in a run are embedded in that run. The local steps after them always run, so projections, the digest, and the report always describe the current records file.
- The doc-import step continues docs already imported with `mnema import docs`: changed docs and AI extraction that an earlier run's cap stopped. It never starts on a doc nobody imported.
- A run holds `.mnema/cache/upkeep.lock`. An overlapping run skips with exit 0. The lock is kept alive by a heartbeat for as long as the run lives (up to the 3600-second budget), and a lock left by a dead run is taken over, so no age limit applies.
- Every real run writes `.mnema/cache/upkeep-last.json` (`mnema.upkeep-run.v1`): start and finish times, duration, per-step status, duration, and counts, headline counts, errors, and `needs_review`.
- `upkeep --background` (what the scheduler and the catch-up run) prints nothing, writes one summary line to `.mnema/cache/hook.log`, and always exits 0.
- `maintain` is unchanged: it shares the validate, freshness check, index, embeddings, projections, and report steps, but never reviews, rechecks, syncs doc blocks, or writes the digest.

### Local Schedule

The scaffold installs a single global nightly schedule per machine (and registers the project in `~/.mnema/projects.json`), printing what it installed and how to remove it. For an existing project or machine-wide check:

```bash
mnema schedule install      # --global for no --root; --scheduler launchd|systemd|cron|schtasks; --dry-run to preview
mnema schedule status       # global scheduler entry, job script, CLI path, registered projects, CI workflow, and last run
mnema schedule uninstall    # removes the global scheduler entry, script, and any legacy per-repo schedules
```

This writes user-level configuration outside any repository and uses no external service:

- The registry `~/.mnema/projects.json` tracks Mnema-enabled project roots (`init` and `SessionStart` register projects automatically). `mnema upkeep --all` prunes missing directories, skips empty stores, repairs each active project's plumbing (`mnema-bin` pin without overwriting, `.mnema/.gitignore`, `.gitattributes`, merge driver, and `post-commit` hook), and runs `mnema upkeep --background` on each one without letting one project's failure block the rest.
- One global job script (`~/.mnema/schedule/upkeep.sh` on Unix, `~/.mnema/schedule/upkeep.cmd` on Windows) runs `node "${MNEMA_BIN:-<absolute path of scripts/mnema.mjs>}" upkeep --all --background`, exiting quietly when the CLI is gone. It uses a node path that survives upgrades (the Homebrew `bin/node` link rather than a versioned `Cellar` path), falls back to `node` on a minimal PATH it sets itself, and logs each run's start, output, and exit status to `~/.mnema/schedule/upkeep.log` (rotated past 256 KB).
- macOS: one per-user launchd agent `~/Library/LaunchAgents/com.mnema.upkeep.plist` (`com.mnema.upkeep`), loaded with `launchctl bootstrap gui/<uid>`. launchd runs a calendar job it missed during sleep when the machine wakes.
- Linux: one systemd user timer (`~/.config/systemd/user/mnema-upkeep.{service,timer}`, `Persistent=true`) when `systemctl --user` works; otherwise one line in the user crontab ending with `# mnema-upkeep`.
- Windows: one Task Scheduler entry (`Mnema Upkeep`) via `schtasks`.
- The time is `upkeep.time` (local, `HH:MM`) when passed at install, or `03:15` local time by default.

Install and uninstall are idempotent: files are rewritten and the scheduler entry reloaded only when the content changes, other LaunchAgents, units, scheduled tasks, and crontab lines are never touched, and installing or uninstalling migrates any legacy per-project schedules (`com.mnema.upkeep.<12hex>`, `mnema-upkeep-<12hex>`, `# mnema-upkeep:<12hex>`, and `~/.mnema/schedule/<12hex>.sh`) by registering valid roots into `~/.mnema/projects.json` before removing the legacy entries. Scaffold with `--schedule none` to skip it; when the `CI` environment variable is set the scaffold skips it unless `--schedule local` is passed.

:::caution[Installed outside the repository, and not yet verified on a real machine]
The global schedule and `~/.mnema/projects.json` live in your home directory. `mnema schedule install --dry-run` prints the exact files first, and the install output prints how to remove them by hand. The launchd, systemd, cron, and schtasks paths are tested against fake scheduler binaries, and the launchd agent has been loaded and unloaded once on a real Mac; whether the job fires nightly on a real machine (including a Mac reached only over SSH, where `launchctl bootstrap` fails and the agent loads at next login) is unverified. `mnema schedule status` shows the registered projects and last run, so you can check it yourself the morning after.
:::

### Catch-Up And The Review Note

A laptop that was off at the scheduled time catches up at the next session: when `upkeep.catch_up_hours` is set (`36` by default in new and `mnema policy upgrade`d policies) and the last run finished longer ago than that, or never ran, the session-start hook starts `mnema upkeep --background` detached (time-boxed, and skipped while a run holds the lock). The hook itself returns at once.

When the last run left items for a human, session-start boot context ends with one line, for example `2 items need your review: see .mnema/projections/review-digest.md.` That line is the only human touchpoint; everything else is automatic.

### CI Upkeep (Opt-In)

For a repository where memory should change through pull requests instead of on a laptop:

```bash
mnema schedule install --ci github   # writes .github/workflows/mnema-upkeep.yml only if absent
```

The workflow runs nightly (the derived time, in UTC) and on demand, checks out the project with full history and a clone of the mnema, runs `upkeep --time-budget 900` with the offline `local` embeddings provider, commits what changed, force-pushes the single branch `mnema/upkeep`, and opens a pull request with `gh` when none is open (an open one is updated by the push). It never commits `.mnema/cache/`, the time-dependent `report.html` and `review-digest.md`, or the workspace checkout. Records file, inbox, and freshness-log changes are committed with the projections because the projections are derived from them.

- Uses only `actions/checkout@v4`, `actions/setup-node@v4`, and the `gh` CLI preinstalled on GitHub-hosted runners; no third-party action.
- `permissions: {}` at the top; the job has `contents: write` and `pull-requests: write` only.
- Needs the repository variable `MNEMA_REPOSITORY` (`owner/name` of the workspace; optional `MNEMA_REF`, default `main`) and "Allow GitHub Actions to create and approve pull requests" under Settings > Actions > General. A private workspace repository also needs a read token passed to that checkout step.
- No AI reviewer runs in CI by default (runners have no signed-in CLI); to add one, set `MNEMA_AI_BASE_URL`, `MNEMA_AI_MODEL`, and `MNEMA_AI_API_KEY: ${{ secrets.MNEMA_AI_API_KEY }}` in the upkeep step's `env`. Without them auto-review is machine-only.
- Pull requests opened with the default token do not trigger other workflows; close and reopen the pull request, or use a separate token, to run checks.

The command never overwrites an existing workflow file; delete it to regenerate. It is opt-in because it needs repository settings, and it is not part of the scaffold.

## Self-Repair And Quarantine

Hooks, background runs, the MCP server, and CLI calls can write the same project at once. Every write to `events.jsonl`, `inbox.jsonl`, and `freshness.jsonl` takes the memory lock (`.mnema/cache/memory.lock`), the single lock for data (the `auto-review.lock` and `upkeep.lock` run locks only keep runs from overlapping), and writes that touch two files are journaled, so nothing is lost or half-written. The model reference's Concurrency And Recovery section has the full contract. What a maintainer sees:

```bash
mnema doctor          # repairs, then reports; lists quarantine items
mnema doctor --json   # the same, with repairs under self_repair
mnema validate        # repairs first (reported on stderr), then validates
mnema upkeep          # its validate step repairs first
```

| Repair | When | What it does |
| --- | --- | --- |
| Interrupted operation | any command, any lock | A review or bundle import that crashed midway (`.mnema/cache/journal.json` exists) is finished, or undone when a file was changed by hand in the meantime. An undone operation's journal is quarantined. |
| Truncated last line | any lock | Half a JSONL line left by a crashed append is copied to quarantine, then cut off. |
| Spooled captures | any command, any lock | Hook captures that found memory busy (`.mnema/cache/spool/`) are added to the inbox; ids already present are skipped, invalid records are quarantined. |
| Lingering candidate | doctor, validate, upkeep | An inbox candidate whose review is already in the records file, or an exact duplicate inbox line, is copied to quarantine and removed. |
| Orphan temp file | doctor, validate, upkeep | Temp and backup files (`*.mnema-tmp-*`, `*.mnema-base-*`, `*.tmp`) a crashed writer left are deleted (in the cache only when older than a minute). |

Quarantine is `.mnema/cache/quarantine/`. Each item is a `.data` file with the exact bytes and a `.json` report saying where they came from and why. Nothing there is deleted automatically: read the report, restore anything still needed (for example re-record a candidate with `mnema record`), then delete the pair. `doctor` keeps counting the items until they are gone. Every repair is also appended to `.mnema/cache/recovery.jsonl`.

If a command fails with "project memory is busy", another mnema process held the lock for more than 30 seconds. Retry; if no mnema process is running, the lock is stale and the next command replaces it (a lock whose pid is gone is replaced at once, one on another host after 30 seconds without a heartbeat). Editing memory files by hand while mnema runs bypasses the lock; prefer the review commands.

## Compaction

```bash
mnema compact --dry-run   # show what would be summarized
mnema compact             # write the summaries
```

Compaction targets old, low-value records: superseded records, rejected records, and accepted records whose validity ended, once they have been inactive for `compact_after_days`. It never touches current accepted records, candidates, or retired scripts and workflows (those still drive retired-script warnings).

It writes two regenerable files and never changes `events.jsonl` itself:

- `.mnema/projections/compacted-history.jsonl`: one summary per type, scope, and subject, with every original id, the current records that replaced them, and every evidence pointer they carried
- `.mnema/projections/compacted-history.md`: the same summaries for reading

The originals stay in the records file, so `mnema show <id>`, `list --all`, and `search --historical` still reach them, and every supersession link keeps validating. Compaction alone never shrinks the records file; [Retention](#retention) is what moves old records out of `events.jsonl`.

## Retention

Without upkeep a records file only grows: import noise, rejected rows and "cited lines moved" freshness events add up. On one real project, 52% of the records file was rejected rows and 92% of the freshness log was line re-anchors. Retention keeps the store small without losing anything that is still linked.

```bash
mnema retention --dry-run   # what would be archived, compacted and pruned; writes nothing
mnema retention             # do it now (upkeep already does this once a day)
```

- **Append-only writes.** Re-recording a stage, handoff or attempt appends a new record that supersedes the old one; the old line is not edited. A record only supersedes its own kind (an attempt, one in the same thread); the current stage or handoff is the latest by creation time, and the next write supersedes every current one, which settles the two that a merge can leave. Older ledgers with in-place backlinks keep working.
- **Cold archive.** Rejected and superseded records inactive for more than 30 days move from `events.jsonl` to `events.archive.jsonl`. A record that a current record still links to (through `supersedes` or `superseded_by`) stays in `events.jsonl`, so no link ever dangles. Archived ids still count as existing, so the nightly doc import does not propose an archived rejection again. Retired scripts and workflows stay, because they drive retired-script warnings.
- **Freshness compaction.** `freshness.jsonl` is rewritten to the events that decide each record's current state; a re-check that changes nothing no longer appends an event. Search and boot results are unchanged.
- **Cache pruning.** `migrate-backup-*` folders in `.mnema/cache/` older than 14 days are removed, always keeping the newest, and so are embedding files for providers the policy no longer uses. Other old backup folders (`pre-switch-*`, `pre-upgrade-*`, `fastpath-sim-*`) are never deleted automatically; `mnema retention --dry-run` lists them as `manual_candidates` for you to remove.
- **Still reachable.** `mnema show <id>` and `list --all` include archived records (marked `archived`); `search --historical` does not search the archive. A transfer bundle export does not include the archive.
- **The `retention` upkeep step** runs after compaction, at most once every 24 hours, and is skipped when the time budget is spent. Upkeep also records when a run starts, so a run that was killed on its budget no longer makes every later session start another catch-up run for 24 hours.

Measured on a copy of a 12-day-old store: events plus freshness went from 41 MB to 23.5 MB, with the same `search` ids for three topics and the same boot output. The run took 3.8 s.

## Moving Memory Between Projects

```bash
mnema export /tmp/memory-bundle
mnema import bundle /tmp/memory-bundle --root <other-project> --dry-run
mnema import bundle /tmp/memory-bundle --root <other-project>
mnema maintain --root <other-project>
```

`export` validates the memory and writes a directory with `events.jsonl`, `inbox.jsonl`, `freshness.jsonl`, `policy.yaml`, and `schemas.lock.json` (those that exist), copied byte-for-byte from one locked snapshot, plus `manifest.json` with each file's size and sha256. `cache/` and `projections/` are never exported; `maintain` regenerates them. The destination must be empty or new and outside `.mnema/`.

`import bundle` verifies every size and checksum, validates the bundle on its own and merged with the target, and only then writes:

- An empty target gets the records file, inbox, and freshness log byte-for-byte, so a round trip gives an identical records file and freshness history.
- The freshness log is validated against the merged records file. A bundle made before the log was exported has no `freshness.jsonl`; it imports with the target's log unchanged, and the imported records start from the fingerprints stored at their review.
- All files are written as one journaled operation: a crash midway is finished by the next command, so a re-run reports `import.clobber` instead of leaving the inbox behind.
- A target with other records gets the bundle lines appended, when no id clashes and the merged records file validates.
- Any id that already exists in the target refuses the whole import (`import.clobber`). Import never overwrites or rewrites a record.
- A customized target policy is kept; the bundle's policy is written only when the target has none or has the untouched default. An existing schema lock is kept.

Checksums detect corruption and accidental edits. They are not signatures: someone who can edit the bundle can also edit its manifest, so treat bundles from others as untrusted input. The records still pass the full schema and redaction checks, and imported accepted records are trusted exactly as they were in the source project, so review a foreign bundle before importing it.

Export, import, and compaction are CLI-only. The MCP server exposes only the read-only report.

## Migrating An Existing Store

A store made by an older Mnema version keeps its old shape: doc-fact subjects with the heading in front (`retry policy: the retry limit is 5 attempts`) and no `section`, doc facts and commit records with no `as_of` (so a commit's date is the day it was imported), and now and then a supersession link written on one side only. Newer imports do not have these, and re-importing does not rewrite records that already exist. Run `migrate` once on an older store; a store made since needs nothing.

```bash
mnema migrate                         # dry run: what would change, nothing written
mnema migrate --apply                 # backs up, then changes it in one journaled operation
mnema migrate --only subjects         # opt in to the subjects step (alone or with as_of, links)
```

By default `migrate` runs `as_of` and `links`. The `subjects` step is opt-in: on a real store, rewriting heading-prefixed subjects lowered a retrieval benchmark (21 of 35 questions answered, down to 19), because the heading words in the old subject help search. The dry run still prints "would change N" for it, so you can decide; name it with `--only subjects` (or `--only subjects,as_of,links`) to run it.

Run the dry run first. It prints, per step, "would change N", up to 10 examples, and what it skips and why. It takes no lock and writes nothing. The steps change metadata only, never an id, statement, status, review, or evidence:

| Step | What it does | What it leaves alone |
| --- | --- | --- |
| `subjects` (opt-in) | On a doc-imported record (`mem_import_doc_*`) whose subject is `<heading>: <rest>` and whose prefix is the heading its cited line sits under now (or its own `section`), sets the subject to the statement's lead, as the importer writes it today, and fills `section` with the heading path if it has none. | A subject whose prefix is not that heading, and a record whose document or line is gone. Both are counted. |
| `as_of` | Gives a doc fact the day its cited lines state (a dated row or heading, a "written" note), and a commit-only record its commit's author day from git (one `git log` per 200 commits). | A fact whose lines carry no date, whose quote is no longer near the cited lines, or that is a current live-state fact (undated on purpose); a commit git does not know. |
| `links` | Where one side of a supersession link is missing, adds the other side when the older record is `superseded` and the newer one is accepted or superseded. | Anything else is listed with both ids for a person to decide. No link is ever deleted. |

`--apply` runs under the memory lock and validates the migrated records file and inbox before it writes. If the result would have a problem the store did not already have, it stops with exit 1 and changes nothing (the dry run warns about the same problem). Otherwise it copies `events.jsonl` and `inbox.jsonl` to `.mnema/cache/migrate-backup-<timestamp>/`, rewrites both in one journaled operation (a crash midway is finished by the next command, like any other review), and appends a summary line to `.mnema/cache/recovery.jsonl`. Records with nothing to change keep their exact line. A second `--apply` prints "nothing to migrate" and writes nothing. Afterwards `mnema validate` should be clean, except for links listed as needing a person.

To roll back, copy the two backup files over the originals; the command to do it is printed after the apply. Do that while no other mnema command is running, then run `mnema validate`. After a migration or a rollback, `mnema index rebuild` refreshes the search index, which indexes subjects.
