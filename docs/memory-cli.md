---
title: "Memory CLI"
description: "Every mnema command and option, taken from the CLI usage text."
keywords: ["mnema","memory cli","project memory","commands"]
---

# Memory CLI

`mnema` manages project memory. The usage below is captured from the CLI usage output. The `mnema` commands are listed in the order the CLI prints them.

## mnema init

```text
mnema init [--root <dir>] [--yes]
               creates project memory; at a terminal (or with --yes) it then runs the guided `mnema setup`
```

## mnema append

```text
mnema append [--candidate] [--root <dir>] [--file <json-or-jsonl>]
               writes straight to the accepted ledger (events.jsonl); with --candidate the records go to the
               inbox instead, as unreviewed candidates (any status or review decision in them is dropped)
```

## mnema amend

```text
mnema amend <accepted-id> [--statement <text>] [--subject <text>] [--type <type>] [--scope <scope>]
                [--confidence <level>] [--tags <tag[,tag]>] [--evidence <kind:ref> [--quote <text>]]...
                [--reason <text>] --reviewer agent|human [--root <dir>] [--json]
               corrects a current accepted record: appends an accepted successor that supersedes it and marks
               the old one superseded, in one step; at least one change is required; evidence is kept unless --evidence is given. --reviewer
               is required unless a person is at an interactive terminal (then human). Never hand-edit
               events.jsonl; a candidate in the inbox is changed with review edit instead
```

## mnema validate

```text
mnema validate [--root <dir>] [--file <json-or-jsonl> | --stdin]
               --file and --stdin check records without writing: one JSON object, a JSON array, or JSONL;
               supersedes, superseded_by, and archived_supersedes validate against the ledger and cold archive
```

## mnema list

```text
mnema list [--root <dir>] [--status <status[,status]>] [--all] [--json]
```

## mnema show

```text
mnema show <id> [--root <dir>]       (also an archive chunk id, mem_archive_...)
```

## mnema boot

```text
mnema boot [--root <dir>] [--task <text>] [--include-candidates] [--budget <chars>] [--no-rerank] [--explain] [--lite] [--json]
               --explain without a task reports why each briefing section chose what it did
               --lite prints the small session card (stage, handoff, a few traps and decisions), or "memory empty" when the store and inbox are empty
```

## mnema search

```text
mnema search <query> [--root <dir>] [--include-candidates] [--historical] [--no-archive] [--no-rerank] [--limit <n>] [--full] [--federated [--store <dir>]] [--json]
               prints one line per result; --full prints the long form with evidence; --historical includes
               superseded, expired, and non-rejected cold-archived records
               --federated also searches the shared store and sharing.federated_projects (off by default)
               archive docs (doc_import.classes) are searchable as dated chunks, labelled AS OF <date> (archive);
               --no-archive leaves them out
               --no-rerank skips the optional model rerank (retrieval.rerank in policy.yaml) for this call; it applies to
               search and boot --task only
```

## mnema tool

```text
mnema tool find <query> [--root <dir>] [--include-candidates] [--limit <n>] [--json]
               boot, search, and tool find also take [--adapters <embeddings,code-graph|none>] [--explain]
               [--no-index]; --adapters overrides policy.yaml retrieval adapters for one call
```

## mnema guard

```text
mnema guard --cmd <command> [--path <path>]... [--script <name>]... [--tag <tag>]...
               [--precondition <text>]... [--root <dir>] [--json]
               exit 0 allow/warn, 2 block/needs_human, 3 needs_review, 1 error
```

## mnema index

```text
mnema index rebuild [--root <dir>]
```

## mnema import

```text
mnema import docs [paths...] [--include <glob>]... [--exclude <glob>]... [--ai auto|off] [--placeholder]
               [--time-budget <s>] [--dry-run] [--root <dir>] [--json]
               typed facts (decision, trap, invariant, operator_action, script, workflow, open_question,
               result, failure) citing file:lines with a verbatim quote; rules always, AI extraction through
               the reviewer provider when available (every AI quote is verified at its lines or dropped);
               with no paths it reads the project's tracked doc set (context.human_docs, docs already
               imported, root project docs) and never enters a nested checkout, tool, build or archive
               directory; --dry-run lists exactly which files would be imported;
               resumable: a re-run continues where a capped run stopped (.mnema/doc-coverage.json)
mnema import docs --plan [paths...] [--root <dir>] [--json]
               the cost of adopting, before anything is spent: docs and expected candidates per class,
               truncation, AI extraction and review calls, runs, provider, estimated time; writes nothing,
               calls no model
mnema import scripts [paths...] [--root <dir>]
mnema import git [--root <dir>] [--limit <n>]
mnema import sessions <paths...> [--root <dir>]
mnema import tests <paths...> [--root <dir>]
mnema import bundle <bundle-dir> [--dry-run] [--root <dir>]
               verifies checksums and validates; never overwrites existing records
mnema import claude-auto [--claude-dir <dir>] [--dry-run] [--json]
               imports Claude Code auto-memory notes (<dir>/projects/<slug>/memory/*.md, default
               ~/.claude) into each git repository's memory store as reviewable candidates, deduplicated
               by SHA-256 content hash and redacted for secrets, then archives each migrated memory/
               directory to memory.migrated-to-aw-<YYYY-MM-DD>
```

## mnema export

```text
mnema export <bundle-dir> [--root <dir>]
               events, inbox, policy, and schema lock with sha256 manifest; no cache or projections
```

## mnema record

```text
mnema record <type> --subject <text> --statement <text> --evidence <kind:ref> [--quote <text>]
                [--evidence <kind:ref> [--quote <text>]]... [--scope <scope>] [--confidence <level>]
                [--tags <tag[,tag]>] [--supersedes <id[,id]>] [--candidate] [--created-by agent|human] [--root <dir>] [--json]
```

## mnema review

```text
mnema review list [--root <dir>] [--json]
mnema review accept <id> [--root <dir>] --reviewer agent|human
mnema review reject <id> [--root <dir>] --reviewer agent|human
mnema review supersede <id> --supersedes <id[,id]> [--root <dir>] --reviewer agent|human
mnema review merge <id> --from <id[,id]> [--root <dir>] --reviewer agent|human
               --reviewer is required unless a person is at an interactive terminal (then human); an agent
               may not review a candidate an earlier session left for a human (--reviewer human only)
mnema review edit <id> [--statement <text>] [--subject <text>] [--type <type>] [--scope <scope>]
                       [--confidence <level>] [--tags <tag[,tag]>] [--root <dir>]
mnema review auto [--dry-run] [--limit <n>] [--no-ai] [--retry-escalated] [--since <iso|24h|7d>] [--root <dir>] [--json]
               verifies evidence, merges duplicates, tiers risk, optionally asks the AI reviewer, and
               accepts, rejects, merges, or escalates each unreviewed candidate as reviewer auto
               --since: only candidates created at or after <iso|24h|7d> are reviewed; older ones stay in the inbox
mnema review triage [--before <iso> [--keep-types <type[,type]>|none]] [--dry-run] [--root <dir>] [--json]
               no AI, whole inbox: rejects candidates that cite only archive or transient docs (doc_import.classes),
               then the deterministic checks (quote gone: reject, exact duplicate: merge); prints counts per reason
               --before: baseline cut. Every unreviewed (or auto-escalated) candidate created before <iso> that the
               checks above leave open is rejected as reviewer auto ("baseline cut <iso>: superseded by the reviewed
               baseline"), except --keep-types candidates (default trap,invariant,decision,operator_action) with no
               accepted near-duplicate: they stay for review. Accepted records are never touched.
mnema review digest [--since <iso|24h|7d>] [--root <dir>] [--json]
               escalated items and what auto-review did; writes .mnema/projections/review-digest.md
```

## mnema reconcile

```text
mnema reconcile [--doc <path>]... [--fact <id>]... [--ai auto|off] [--dry-run] [--root <dir>] [--json]
               checks each accepted fact against what its source document says NOW: a quote the document
               no longer carries, a value one of the document's current facts contradicts, or a later
               dated line about the same setting. Retires or supersedes what it is sure of (reviewer
               auto, citing the old and the new evidence) and files the rest as review candidates that
               label the record PENDING CORRECTION. Runs at the end of 'import docs' over the docs that
               run re-read, so upkeep does it nightly; with no --doc it takes every document whose
               content changed since its last reconciliation. The live-state pass then asks a model
               whether the documents still state each current VALUE memory serves (a limit, a version,
               a roster, what is staged), including in another document, and supersedes one only with a
               verbatim quote verified against the file; a claim without that quote escalates. --ai off
               (or reconcile.ai: off) leaves the deterministic checks alone
```

## mnema freshness

```text
mnema freshness check [--dry-run] [--root <dir>] [--json]
               re-fingerprints the evidence of accepted records: fresh, moved (re-anchored), changed, or
               gone; baselines records reviewed without a fingerprint; appends to .mnema/freshness.jsonl
mnema freshness recheck [--dry-run] [--limit <n>] [--no-ai] [--root <dir>] [--json]
               reruns possibly stale records through auto-review: reconfirm, retire, or escalate
mnema freshness status [--root <dir>] [--json]
               recorded freshness plus what a check would find now; writes nothing
```

## mnema stage

```text
mnema stage ["<text>"] [--root <dir>] [--json]
               records the project stage (one line, up to 500 characters); with no text prints the current one;
               accepted at once, latest wins, never enters the review queue
```

## mnema handoff

```text
mnema handoff ["<text>" | --file <path> | --stdin | --check] [--root <dir>] [--json]
               records what the next session needs (up to 6000 characters and 80 lines); with no input prints
               the latest handoff; --check verifies the 5 required fields without writing (exit 0 complete, 2 incomplete)
```

With `--check`, `mnema handoff` inspects the current handoff read-only for the five required fields (`stage`, `open tasks`, `files touched`, `failing tests`, `next command`, where `"none"` is valid for `failing tests`), exiting `0` when complete or `2` with the missing field list when incomplete or absent.

## mnema attempt

```text
mnema attempt "<idea>" --thread <name> --verdict running|disproved|confirmed|inconclusive
                [--result "<numbers>"] [--ref "<path or note>"] [--root <dir>] [--json]
               records one idea tested in a line of work and its outcome; accepted at once, latest wins per
               thread and idea (running -> disproved supersedes); the session-start hook shows recent threads
               as a card rebuilt from these records, so what was ruled out survives context compaction
mnema attempt [--thread <name>] [--all] [--root <dir>] [--json]
               with no idea prints the attempts card: threads active in the last 30 days, or every thread
               with --all (no size cap)
```

## mnema close-session

```text
mnema close-session [--summary <file|->] [--decision <text>]... [--learned <text>]...
                [--trap <text>]... [--failed <text>]... [--invariant <text>]... [--script <text>]...
                [--artifact <text>]... [--next <text>]... [--changed <text>]... [--regenerate <text>]...
                [--command <text>]... [--no-learning <reason>] [--commits <n>] [--strict] [--dry-run] [--candidate]
                [--created-by agent|human] [--root <dir>] [--json]
                exit 0 closed, 2 strict check failed, 1 error
```

## mnema doctor

```text
mnema doctor [--harness claude] [--root <dir>] [--json]
```

Without `--harness`, checks the project memory store for conflicts, disputes, doc contradictions, stale records, and crash leftovers. With `--harness claude`, runs seven read-only checks across the machine's Claude Code setup:

1. `hooks`: all 7 user-level Claude hooks installed in `settings.json`, executable/readable CLI target, and valid literal script paths inside configured hooks.
2. `auto_memory`: `autoMemoryEnabled` and `autoDreamEnabled` both explicitly `false`.
3. `auto_compact_window`: positive finite `autoCompactWindow` configured in `settings.modelSettings`, `settings.autoCompactWindow`, `settings.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW`, or `CLAUDE_CODE_AUTO_COMPACT_WINDOW`.
4. `scheduler`: global upkeep scheduler installed and loaded, and every registered project in `~/.mnema/projects.json` exists, has a non-empty store, and is not stale.
5. `unmigrated_notes`: dry-run check via `import claude-auto` for pending Claude auto-memory notes (skipping off-limits paths without printing note text).
6. `global_files`: non-AW agents/rules, symlinks pointing outside `~/.agents/`, and project-directory path leaks in `~/.claude/{CLAUDE.md,agents/*.md,rules/**/*.md}`.
7. `hook_errors`: `error` lines in `<store>/cache/hook.log` and matching `hook_non_blocking_error` entries in recent session transcript tails over the last 7 days.

## mnema project

```text
mnema project docs [--root <dir>] [--include-candidates] [--check]
mnema project docs --sync-blocks <doc...> [--check] [--root <dir>] [--json]
               --check writes nothing; exit 0 current, 2 out of date, 1 error
```

## mnema docs

```text
mnema docs drift [doc paths...] [--root <dir>] [--json]
               default docs: README.md, AGENTS.md, CLAUDE.md, docs/; exit 0 no drift, 2 drift, 1 error
mnema docs intent <doc paths...>
               deprecated: internal docs are no longer unlocked by edit intent; read or write them only when
               the user explicitly asks in the current turn (built product_docs frameworks are allowed)
```

## mnema instructions

```text
mnema instructions propose|status [--root <dir>] [--json]
mnema instructions apply --yes [--root <dir>] [--json]
               propose writes .mnema/proposals/agent-instructions.{patch.md,json}: the memory
               protocol section plus a diff replacing only passages that load context from docs;
               apply needs --yes, refuses files changed since the proposal, and backs each file up
```

## mnema report

```text
mnema report [--html] [--as-of <iso>] [--root <dir>] [--json]
               --html also writes .mnema/projections/report.html
```

## mnema maintain

```text
mnema maintain [--check] [--as-of <iso>] [--root <dir>] [--json]
               validate, index, projections, docs drift, report; --check writes nothing
               exit 0 no problems, 2 problems found, 1 error or invalid memory
```

## mnema upkeep

```text
mnema upkeep [--all] [--dry-run] [--time-budget <seconds>] [--root <dir>] [--json]
               unattended nightly job: validate, freshness check and recheck, auto-review of the whole
               inbox, embeddings warm-up, index, projections, marker doc blocks, docs drift, compaction,
               digest, and report; writes .mnema/cache/upkeep-last.json; an overlapping run skips.
               --all runs background upkeep across every non-empty project in ~/.mnema/projects.json,
               pruning missing directories and repairing project plumbing; exit 0 for any findings, 1 only when memory is invalid
```

## mnema policy

```text
mnema policy upgrade [--dry-run] [--root <dir>] [--json]
               adds missing C4 default sections (context.docs_access: "block", upkeep.catch_up_hours: 36,
               freshness.enabled: true) to .mnema/policy.yaml without overwriting existing settings
```

## mnema embeddings

```text
mnema embeddings warm [--root <dir>] [--json]
               embeds every current accepted record into the embedding cache
```

## mnema ai

```text
mnema ai status [--root <dir>] [--json]
               shows which AI each memory role uses on this machine and why: the reviewer (a configured
               OpenAI-compatible endpoint, else the Claude Code CLI, the Codex CLI, LM Studio, Ollama, else
               machine checks only; the Antigravity CLI only when picked) and embeddings (configured endpoint,
               LM Studio, Ollama, else the built-in offline method; Voyage only when picked); never shows keys
mnema ai reset [<provider>] [--root <dir>] [--json]
               forgets that a provider was unavailable (out of quota, signed out, failing) so the next run
               asks it again; without a provider, clears all; prints what it cleared
mnema ai set-key <ENV_NAME>
               stores an API key in the macOS login Keychain (service mnema, account <ENV_NAME>);
               the key is read from stdin, never from an argument
```

## mnema schedule

```text
mnema schedule install|uninstall|status [--global] [--scheduler <launchd|systemd|cron|schtasks>] [--dry-run] [--root <dir>] [--json]
mnema schedule install --ci github [--dry-run] [--root <dir>]
               installs, removes, or reports the single global nightly upkeep job (mnema upkeep --all --background)
               in the user scheduler (launchd on macOS, a systemd user timer or crontab line on Linux, or Task Scheduler
               on Windows), migrating legacy per-repo schedules into ~/.mnema/projects.json (--global skips requiring
               a project root), or writes a GitHub Actions workflow only if absent
```

## mnema compact

```text
mnema compact [--apply] [--purge-doc-facts] [--background] [--dry-run] [--as-of <iso>] [--root <dir>] [--json]
               without --apply: summarizes old superseded, rejected, and expired records; never changes events.jsonl
               with --apply: archives rejected and >=30d inactive superseded/retired/expired records (plus unreferenced
               importer doc_facts with --purge-doc-facts) to events.archive.jsonl, migrates surviving links to
               archived_supersedes, compacts freshness, and rebuilds bounded projections and SQLite (VACUUM);
               --background runs silently and stamps ssot-migration.json
```

## mnema setup

```text
mnema setup [--yes | --interactive] [--apps <app[,app]>] [--scope project|user] [--no-hooks] [--no-mcp] [--no-git]
               [--schedule] [--ai <provider>] [--embeddings <provider>] [--status] [--dry-run] [--verbose] [--root <dir>] [--json]
mnema setup <claude|codex|cursor|antigravity|git|pre-commit|all>... [--user] [--dry-run] [--root <dir>] [--json]
```

Guided setup finds your AI apps, shows what is connected now, and lets you change it. Run it again any time.

- At a terminal it asks questions: create project memory, which apps, lifecycle hooks, MCP server, git hooks and merge driver, nightly upkeep, the AI reviewer, and embeddings. It shows the plan and asks "Apply?" before writing. Removing an app that was connected needs that confirmation; only Mnema's own entries are removed.
- `--yes` accepts what it found (or keeps what is connected). `--apps claude-code,cursor` names apps directly. App names: `claude-code`, `claude-desktop`, `codex`, `chatgpt-desktop`, `antigravity`, `cursor`, `vscode`, `generic` (prints a config to copy).
- `--scope user` puts hooks in your user-level files instead of the project; MCP entries follow `--mcp-scope user|project` (default user) and `--mcp` adds MCP for apps that have hooks. `--no-hooks`, `--no-mcp`, `--no-git` skip a part. `--schedule` turns on nightly upkeep. `--ai` and `--embeddings` set the provider in your user settings.
- `--status` only reports (nothing is written) and labels apps covered only by user-level hooks as `connected (user-level)`. `--dry-run` shows the plan without writing. `--json` prints the full result as JSON; the text report shows one line per step, and `--verbose` lists every file touched. `--interactive` asks the questions even when input is piped.
- Desktop apps (Claude Desktop, Antigravity) have one entry for every project. If it points at another project, `--yes` keeps it and says so; name the app with `--apps` (or pick it in the wizard) to repoint it. Entries in user-level command-line files (`~/.codex/config.toml`) have no `--root`; on Windows the entry runs `node.exe` with the script directly (no shell).
- A step that is skipped because of a problem (an invalid config file, a hand-written entry mnema will not overwrite, a failed schedule) is shown with its reason and makes `mnema setup` exit with 1. If project memory cannot be created, nothing else is installed. `--interactive` cannot be combined with `--json` (exit 2); when stdout is not a terminal the prompts go to stderr.
- `mnema setup <targets>` works as before. With no arguments and no terminal it installs `claude` and `git` and prints a hint about `--yes`.

## mnema migrate

```text
mnema migrate [--apply] [--only subjects|as_of|links[,...]] [--root <dir>] [--json]
               brings an older memory store up to date, metadata only: backfills as_of (dated doc
               sections, commit author days) and completes one-sided supersession links; the subjects step
               (strips heading prefixes into section) is opt-in because it lowered retrieval: name it with
               --only subjects[,as_of,links]; a dry run (the default) reports counts and examples and writes
               nothing; --apply makes one journaled change under the memory lock after validating the result,
               backs up events.jsonl and inbox.jsonl to .mnema/cache/migrate-backup-<timestamp>/ and
               prints the rollback command; safe to repeat. Exit 1 if the result would not validate
```

## mnema share

```text
mnema share propose <id> [--subject <text>] [--statement <text>] [--tags <tag[,tag]>]
               [--store <dir>] [--created-by agent|human] [--root <dir>] [--json]
               needs sharing.enabled and the type in sharing.types; adds a shared candidate only
mnema share review list|accept|reject [<id>] [--reviewer agent|human] [--store <dir>] [--root <dir>] [--json]
mnema share export <draft-dir> [--store <dir>] [--root <dir>] [--json]
               writes reference drafts for accepted shared lessons; never writes .mnema-registry/
```

## mnema scaffold

```text
mnema scaffold adopt-existing --plan [--root <dir>] [--json]
               the same cost report for adopting this project; writes nothing (not even .mnema/)
mnema scaffold adopt-existing|create-new [--dry-run] [--with-docs] [--import <docs,scripts,git|none>]
               [--guard-mode warn-only|block-capable] [--human-only <command>]... [--root <dir>] [--json]
               [--hooks <claude,codex,git,pre-commit|none>] [--schedule <local|none>]
               inspects the repo, initializes memory, imports candidates only, writes projections,
               proposes agent instructions, installs hooks (default claude,git), registers the project in
               ~/.mnema/projects.json, and installs the global nightly upkeep schedule (default local; user-level,
               printed with how to remove it); never overwrites an existing file except to merge mnema hooks into .claude/settings.json
```

## mnema hooks

```text
mnema hooks install|uninstall [--targets <claude,codex,git,pre-commit>] [--dry-run] [--root <dir>] [--json]
mnema hooks install|uninstall --user [--settings <path>]   (gated Claude hooks for every project; default ~/.claude/settings.json)
mnema hooks status [--root <dir>] [--json]
               merges hooks into .claude/settings.json or .codex/hooks.json, keeping user hooks;
               status also checks user-level hook configs (claude, codex, cursor, antigravity) and
               reports them as installed (user-level) when no project hooks exist;
               git hooks honour core.hooksPath and chain an existing hook
```

## mnema hook

```text
mnema hook session-start|user-prompt-submit|pre-tool-use|stop|session-end|pre-compact|subagent-start|pre-commit|post-commit [--root <dir>]
               harness hook entrypoint: reads hook JSON on stdin; fails open (exit 0) on errors;
               exit 2 only when the guard blocks
```

This page is maintained by hand from the CLI usage text (`mnema --help`). Update it when a command or option changes.
