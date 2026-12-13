---
title: "Adoption Benchmark Report"
sidebar_position: 3
---

# Adoption Benchmark Report

:::note
Background reading. This page records why Mnema is built the way it is. You do not need it to use Mnema. "Phase" numbers refer to the order in which the work was done.
:::

This report measures the adoption and ranking work (see [Adoption And Ranking Design](./adoption-and-ranking.md)) against a real pilot.

**The pilot:** a live project with about 60 human docs.
- 20 default docs (one of 3,265 lines)
- 133 dated reports
- 2 handoff docs

**The benchmark:** the pilot's own 35-question switch test.
- A question is correct when a single record among the top 3 search results matches every required pattern.
- It is harmful when a forbidden (stale) answer comes first.
- The bar is at least 34/35 correct and 0 harmful, within a budget of at most 200 AI calls and 1 hour.

**How it was run:**
- Every run used a scratch copy. The pilot's repository and ledger were never written; they were checksummed before and after each gate.
- Docs were frozen at the question set's date.
- AI review used the default Claude CLI model.
- Embeddings were a local LM Studio model.

## Results

| Run | Correct | Harmful | live-state | trap | decision | result | operator-only |
|---|---|---|---|---|---|---|---|
| Before: the pilot's hand-curated store, old code | 21/35 | 0 | 5/10 | 6/8 | 3/8 | 4/6 | 3/3 |
| Same store, new code, not migrated | 20/35 | 0 | 6/10 | 6/8 | 5/8 | 0/6 | 3/3 |
| Same store after `mnema migrate --apply` | 18/35 | 0 | 6/10 | 6/8 | 3/8 | 0/6 | 3/3 |
| Fresh adoption, no AI at all | 12/35 | 0 | 6/10 | 3/8 | 3/8 | 0/6 | 0/3 |
| **Fresh adoption, new code, defaults (G3)** | **18/35** | **0** | 7/10 | 4/8 | 3/8 | 3/6 | 1/3 |
| Fresh adoption plus local rerank (4B model, weight 10) | 19/35 | 0 | 8/10 | 4/8 | 3/8 | 3/6 | 1/3 |

**Bar:**
- **Harmful: met.** No run ever ranked a stale value first. On the original store, accepting every candidate had produced 3 harmful answers.
- **Correct: not met.** 18–19 of 35, against a bar of 34.

## Adoption Cost (G3, From Scratch)

| | Before (pilot) | After |
|---|---|---|
| Candidates from the first import | 6,610 (2,488 table rows, 288 handoff lines) | 1,603 from 20 default docs; the 133 reports became 1,569 dated archive chunks; the 2 handoffs were skipped |
| Decided without AI | — | 40 trusted live-state facts, 598 word-for-word rule facts, all quote-gone, duplicate and inventory items |
| AI review calls | One per candidate, 25 per run; a quota failure was repeated 60 times per run | **70 calls** at 25 candidates per batch, 3 at a time |
| Wall time | Rounds of 48 minutes stuck on a spent quota | **62 min** to adopt, plus 5 min to warm embeddings |
| Plan before spending | none | `import docs --plan` predicted 49 review calls; 70 were made, because the time box deferred work across runs |

**AI extraction was not run.** The plan priced it at 205 more calls, which would exceed the 200-call budget with review included. The rule pass alone produced the candidates above.

## Policy The Pilot Needs

```json
"doc_import": {
  "classes": {
    "archive": ["docs/plans/reports/**"],
    "transient": ["docs/handoff-next-session.md", "docs/plans/HANDOFF.md"]
  },
  "trusted_sections": [{ "doc": "docs/live-runs.md" }]
}
```

The default stamp pattern now reads the pilot's heading ("verified 2026-10-06T02:21Z against the box config (`a9fca731`)"), so no custom regex is needed.

## Why The Correct Share Stalled

- **The answer is in memory but ranked too low.** For 15 of the 18 misses after G2, the answer was accepted memory or an archive chunk at ranks 4 to 42. Two fusion experiments did not move the score:
  - `rrf_k` 10 instead of 60;
  - embeddings weight 1 instead of 0.5.

  Lexical-only search scored 14/35.
- **The rerank helps only a little.** A local 4B model gained 1 point at about 10 s per query.
- **A stronger reranker** (a larger local model, or the AI provider) is the remaining lever. It was not measured.
- **Some questions need one record that names two facts.** For example, "Helius" and "Triton" in the same record. The pilot states them in separate sentences.
- **Result questions** were answered from imported commit messages in the old store. Commits now count as dated history and as inventory, so they rank lower for present-tense questions. The fresh adoption recovers 3/6 of these from archive chunks.
- **Migrating cost 2 points.** The migration re-dated or re-subjected records that sat just inside the top 3. The top-1 answers did not change. Giving `section` its own search weight did not recover them.

## Rerank With The Project's Own AI (Phase 39)

**Settings:** `retrieval.rerank` with `provider: "ai"` and `model: "opus"`, through the Claude CLI reviewer, on the G3 store.

**Credit use:**
- **First run of the 35 questions:** 27 Opus calls. 8 searches were skipped as already clear, and 0 calls failed.
- **Second run:** 0 new calls. All 27 rankings came from the cache.
- **Raising `weight` from 2 to 10:** also free, because the cached rankings were reused.

**Score: 18/35, unchanged at both weights.** The one answer graded "harmful" is a grading artifact. For "can I sync dist or config onto the box?", the top answer is "Never rsync `dist/` or `config/` to the box", and the test's forbidden pattern `rsync (the )?dist` matches that correct warning.

Some misses are right in substance but lack the exact word or number the test requires:
- the pausing question is answered by "'paused' does not pause, so removal is the pause";
- the S2 question is answered by "positive but not proven (fail)".

The rest are answers ranked below the 15 candidates the reranker is shown, or ones where it preferred a pre-registration over the result.

**Conclusion:** the rerank is cheap and safe to leave available, but on this benchmark it did not raise the strict score. It stays off by default.

## Live Store, After Upgrade

The same switch test, refreshed to a 35-question set dated 2026-11-13, run on the pilot's live store (a scratch copy; the original was not written):

| Run | Correct | Harmful | Note |
| --- | --- | --- | --- |
| Before upgrade | 18/35 | 2 | |
| Full migration plus import | 19/35 | 1 | Decision questions fell from 5/8 to 3/8. This made the `subjects` step of `migrate` opt-in. |
| Dates-only migration plus import (`as_of`, `links`) | 21/35 | 1 | |
| After correcting one stale accepted record and one grading pattern | **22/35** | **0** | |

## Latest Retrieval, Compactness & Speed (Current Release)

Subsequent ranking and runtime optimizations (plan-vs-result precedence, inventory/open-question currency multipliers, half-precision vector store, binary record snapshots, and expanded `ai` reranker pool up to `40` candidates) raised strict regex switch-test accuracy on the live multi-thousand-record production store with **zero AI reranking calls**:

| Metric | Phase 38 Baseline | Current (`mnema@0.1.0`) | Note |
| --- | --- | --- | --- |
| 35-question switch test, **top 5** (CLI default) | 22/35 top-3 (0 harmful) | **31/35 (88.6%), 0 harmful** | Measured zero-AI strict regex; of the 4 remaining regex misses, 1 is a literal-token phrasing match already present semantically and 2 reflect live system updates weeks after the frozen question date |
| 35-question switch test, **top 3** | 22/35 (0 harmful) | **25/35, 0 harmful** | +3 over baseline with `0` harmful answers |
| Cold-process CLI `search` latency | 2,390 ms | **455 ms** mean | Measured end-to-end across all 35 cold Node invocations on the production pilot |
| Compact session card (`boot --lite`) | 3,311 chars | **1,829 chars** (~450 tokens) | Fits compact boot budget while keeping stage, handoff, invariants, and disproved attempts |

## What Changed Without Being Measured Here

The switch test does not exercise these, but each has its own tests:
- correctness fixes for amend, links, locks, honest agent decisions, provider health and fallback;
- guard noise;
- failure capture;
- section-scoped freshness.

## Tuning Notes

- The optional `ai` reranker (`retrieval.rerank.provider: "ai"`) defaults to `top_n: 40` (and expands the fused candidate pool to `40` even on `limit: 5`) so deeper matches remain reachable if you enable LLM reranking.
- Adoption time sits near 62 minutes at default `auto_review.ai.concurrency: 3`; raising `concurrency` (up to `8`) or choosing a faster reviewer model reduces wall time proportionally.
- Trusted sections rely on an explicit verification stamp in the section heading (`applied` change rows carry untouched keys forward automatically).
