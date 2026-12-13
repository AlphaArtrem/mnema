---
title: Mnema Project Memory
description: Git-native, checked project memory for AI coding agents. Set it up with one command.
sidebar_label: Overview
sidebar_position: 0
slug: /
---

# Mnema

Mnema gives your AI coding agents a shared memory of your project: decisions, traps, failed experiments, scripts and open questions. It lives in a `.mnema/` folder in your Git repository, so every tool and teammate reads the same memory.

## Set it up

```bash
npx mnema setup          # guided: detects your apps and asks a few questions
npx mnema setup --yes    # no questions: accept the detected defaults
```

Run `npx mnema setup` again any time to change what is connected. You need Node.js 22.5 or newer and Git. No API key is needed. See [Installation](./installation.md) for options, or the [Interactive Walkthrough](pathname:///walkthrough.html) for a two-minute visual tour.

## What you get

- **A boot card** at the start of each session: project stage, handoff notes, traps and decisions in about 20 lines.
- **A guard** that warns or blocks before a risky command or edit, such as a retired script.
- **Memory that survives compaction.** Experiments and measurements are saved before a long chat is summarized.
- **Facts with evidence.** Each fact cites file lines and a quote, and is rechecked after commits so stale notes are flagged.
- **Optional AI.** Review and meaning-based search use an AI that is already on your machine, and fall back to local checks without one. See [Which AI It Uses](./ai-providers.mdx).

## Pick your app

[Claude Code](./harnesses/claude-code.md), [Codex CLI](./harnesses/codex.md), [Cursor](./harnesses/cursor.md) and [Antigravity](./harnesses/antigravity.md) get automatic hooks. [Other apps](./harnesses/other-apps.md) (Claude Desktop, ChatGPT/Codex desktop, Gemini CLI, VS Code and Copilot, and any MCP client) connect through the MCP server. The [comparison table](./harnesses/index.md) shows what each app gets.

## How it works

1. **Capture.** Agents, people, hooks and importers add notes to a review queue (`.mnema/inbox.jsonl`). Nothing is trusted yet.
2. **Review.** Automatic review checks each note against the project's files, merges duplicates and accepts low-risk, verified notes. Anything risky waits for a person in a review digest.
3. **Use.** Accepted facts go into the boot card, search, the guard and generated docs. The accepted record is `.mnema/events.jsonl`, an append-only text file you can read, diff and commit.
4. **Stay fresh.** After commits and nightly, Mnema checks the files each fact cites. A fact whose source changed is labelled possibly stale until it is rechecked.

Design choices: text first, review before trust, caches can always be deleted and rebuilt, the guard never asks a model whether a command is dangerous, and retrieved memory is always presented as project data, never as instructions.

## The Pieces

| Path | What it holds |
| --- | --- |
| `events.jsonl` | The accepted memory (source of truth). |
| `inbox.jsonl` | Notes waiting for review. |
| `policy.yaml` | Guard mode and rules, plus review, retrieval and upkeep settings. Every key: [Memory configuration](./memory-config.md). |
| `projections/` | Generated Markdown: boot card, scripts, traps, open questions, handoff, review digest. |
| `cache/` | Rebuildable search indexes and embeddings. Safe to delete. |

## Record types

`decision`, `trap`, `invariant`, `failure`, `script`, `workflow`, `experiment`, `result`, `open_question`, `operator_action`, `artifact` and `supersession` (a note that replaces an earlier one).

## Current Limitations

Some parts are tested with fakes and recorded input rather than live sessions: the nightly schedule on a real machine, live hook sessions in every app, the Codex and Antigravity CLI reviewers, and similarity thresholds for local embedding models. Native Windows has no nightly scheduler, and Claude Code hooks on Windows need Git Bash. `mnema ai set-key` works on macOS only. Measured results and weaknesses are in the [Adoption Benchmark Report](./design/adoption-benchmark-report.md).

## Pages in this section

- [Installation](./installation.md) and [Quickstart](./quickstart.mdx)
- [Which AI It Uses](./ai-providers.mdx)
- [Adopting Project Memory](./project-memory-adoption.md): bring an existing project and its docs in.
- [Hooks And The Guard](./hooks-and-guard.md), [MCP Server](./project-memory-mcp.md), [Maintenance](./project-memory-maintenance.md), [Federation](./federation.md), [Troubleshooting](./troubleshooting.md)
- Reference: [CLI usage](./memory-cli.md) and [MCP tool list](./memory-mcp-tools.md)
