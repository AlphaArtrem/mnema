---
title: Hooks And The Guard
description: What project memory runs automatically at session start, before tools, at stop, and on commits, and how the pre-action guard decides.
sidebar_position: 4
---

# Hooks And The Guard

Project memory is meant to work without anyone remembering to call it. Hooks in Claude Code, Codex, Antigravity, and git call boot, the guard, and capture at the right moments, and background jobs keep the queue reviewed and the evidence checked. This page covers what runs, when, how the guard decides, and how to install, inspect, and remove the hooks.

Examples use the `mnema` alias from the [Quickstart](./quickstart.mdx) and `<mnema>` for the absolute path of your workspace clone.

## What Runs Automatically

| When | Trigger | What runs | Default |
| --- | --- | --- | --- |
| Session start, and again after `/compact` and `/clear` | Claude Code, Codex, or Antigravity `SessionStart` | Boot context injected into the session, the review queue size, a "may be stale" count, and the "items need your review" note. Starts a catch-up upkeep when the last run is overdue. | On |
| When the user sends a prompt | `UserPromptSubmit` (`PreInvocation` on turn 0 in Antigravity) | Notes whether the user asked for the project docs (`context.docs_access`), and runs the context watchdog (`context.watchdog`) against the session transcript. | On |
| Before each shell command, file read, or file edit | `PreToolUse` (plus `PostInvocation` in Antigravity for non-blocking warnings) | The docs-access check on reads of human docs (see [Memory And Docs](./memory-and-docs.md)), then the guard on the command or the edited path. | On |
| When the agent stops | `Stop`, and `SessionEnd` in Claude Code | Transcript capture into candidates, then background auto-review. Once per session, a request to update docs that describe changed files. | On |
| Before Claude Code compacts the conversation | `PreCompact` (`manual` and `auto`) | Transcript capture into candidates, then background auto-review, and instructions for the summariser: keep every test result, decision and running job, and end with a "Not yet in memory" section. | On (Claude Code) |
| After each commit | git `post-commit` | The commit imported as a candidate, then background auto-review and a freshness check of the records whose evidence the commit touched. | On |
| Before each commit | git `pre-commit` | The guard on the staged paths. | Opt-in |
| Nightly | launchd, systemd timer, cron, or Windows Task Scheduler | `mnema upkeep --all`: freshness, doc import (continues imported docs), auto-review, embeddings, index, projections, drift, compaction, digest, report across registered projects. See [Scheduled Upkeep](./project-memory-maintenance.md#scheduled-upkeep). | On |

The scaffold installs the Claude Code and git hooks and the global nightly schedule. The workspace installer adds the user-level Claude Code, Codex, and Antigravity hooks. Project-level Codex and Antigravity hooks and the git `pre-commit` guard are optional.

:::note[Project-scoped files from the scaffold]
The scaffold writes project hooks under the repository. User-level hook setup belongs to the workspace installer. See [Local Schedule](./project-memory-maintenance.md#local-schedule) for the machine-wide nightly job.
:::

## User-Level Hooks

The installer puts the Claude Code hooks in `~/.claude/settings.json` once, so every project gets them (even a session started in a subfolder). Each command begins with a shell check that exits at once unless the session's git root already has `.mnema`, so projects without memory never start `node`. To do it by hand:

```bash
mnema hooks install --user [--settings <path>]    # default ~/.claude/settings.json
mnema hooks uninstall --user [--settings <path>]
```

A backup `settings.json.mnema-backup-<timestamp>` is written before any change, other settings and hooks are kept, and a re-run changes nothing.

Each user-level command starts with a cheap shell check, so node runs only in projects that have memory: the session's git toplevel has `.mnema`, or, in a linked worktree, the main checkout has it. `.mnema/` is usually absent in fresh worktrees, so worktree sessions (`.claude/worktrees/*`, `.codex/worktrees/*`, `aw-worktrees/*`, or manual `git worktree add`) rely on the second case: they read and write the main checkout's live memory with `origin_branch` and `origin_worktree` provenance and receive summariser instructions before compaction. The installer refreshes the check on every update, so a changed check needs nothing from you.

Memory starts itself: the first `mnema stage` or `mnema handoff` in a git project creates `.mnema/` at the project's main checkout, never in a subfolder or a linked worktree. The CLI and the hooks use one shared resolver. Without `--root`, it picks the memory like this:

- A store is `.mnema` holding `events.jsonl` or `policy.yaml`; a folder with only a cache does not count.
- The nearest store wins, searching from the current folder up to the git toplevel. If the toplevel also has memory, one line on stderr says so: `mnema: using nested store <path>; the toplevel <top> also has memory`.
- Otherwise a submodule uses its superproject's store (read-only for hooks), and a linked worktree always routes both reads and writes to its main checkout's store. Even if a linked worktree holds an untracked or git-tracked `.mnema` (or custom `MNEMA_STORE_DIR` such as `.aw/memory`), the main checkout's store wins and a shadow notice (`Shadowed store in worktree <path> is ignored; using main checkout store <main>.`) is emitted on CLI stderr or once per session on `SessionStart` (recorded in `hook-state.json` and `hook.log`). Sessions opened in a submodule use the superproject's store too.
- Outside git, or when git fails, it walks up to the nearest real store, stopping before `$HOME`, and otherwise uses the current folder.
- `init`, `scaffold`, `hooks`, `schedule` and `ai` always keep the current folder.
- When the store is not in the folder you are in, one line on stderr (`mnema: using project memory at <root> (<reason>)`) says where; stdout is unchanged.
- In a linked worktree, every command (including `close-session`, `instructions`, `stage`, `handoff`, `attempt`, `record`, and `review`) runs against the main checkout's store with the stderr notice and attaches `origin_branch` and `origin_worktree` provenance. In a submodule without its own store, `close-session` and `instructions` are refused (`<command> captures this checkout's own changes, but this submodule has no project memory of its own...`), every other command reads against the superproject's store, and hooks skip their write events there.
- A worktree of a bare repository has no main checkout, so writes are refused with a message that names `--root`, and reads report no project memory.
- Input errors in `attempt`, `stage` and `handoff` print one line.

Commit `.mnema/*.jsonl` and `policy.yaml`. The generated `.mnema/cache/` and `.mnema/bin/` carry their own `.gitignore` (`*`), so your project's `.gitignore` needs no change.

**Moving a project off project-level hooks:** run `mnema hooks uninstall --targets claude` in it. This removes its mnema entries from `.claude/settings.json` and deletes the file if nothing else is left. Until then, `hooks install` in a project reports the claude target as `skipped: user-level hooks cover this project` while still installing the git hook and shim.

## Automatic Hooks

`mnema scaffold` installs hooks by default. For a project that already has memory:

```bash
mnema hooks install            # default: claude,git
mnema hooks install --targets claude,codex,antigravity,git,pre-commit
mnema hooks status
mnema hooks uninstall --targets claude,git
```

`hooks status` in a scaffolded project:

```text
# Project Memory Hooks

- claude: `.claude/settings.json` installed; CLI mnema
- codex: `.codex/hooks.json` not installed
- git: `.git/hooks/post-commit` installed; CLI mnema
- pre-commit: `.git/hooks/pre-commit` not installed

MNEMA_BIN is not set; harness hooks use `mnema` on PATH, then ~/.agents/bin/mnema, then the fallback; git hooks use the path baked in at install time.
```

When project hooks are not installed for Claude Code, Codex, Cursor, or Antigravity, `mnema hooks status` also checks your user-level hook config and reports it as `installed (user-level)` with the resolved CLI path.

Each target, and what it runs through the single entrypoint `mnema hook <event>`:

| Target | Writes | Events |
| --- | --- | --- |
| `claude` (default) | merges into `<project>/.claude/settings.json` | `SessionStart` → `session-start`; `UserPromptSubmit` → `user-prompt-submit`; `PreToolUse` (`Bash\|Edit\|Write\|MultiEdit\|NotebookEdit\|Read\|Grep\|Glob`) → `pre-tool-use`; `SubagentStart` → `subagent-start`; `Stop` → `stop`; `SessionEnd` → `session-end`; `PreCompact` (`manual\|auto`) → `pre-compact` |
| `git` (default) | `post-commit` in `git rev-parse --git-path hooks` | imports each commit as a candidate |
| `pre-commit` (opt-in) | `pre-commit` in the same directory | guards the staged paths |
| `codex` (opt-in) | merges into `<project>/.codex/hooks.json` | `SessionStart`, `UserPromptSubmit`, `PreToolUse` (`Bash\|apply_patch\|Edit\|Write`; doc reads are seen through shell commands), `Stop` |
| `antigravity` (opt-in) | merges `"mnema"` into `<project>/.agents/hooks.json` | `SessionStart`, `PreInvocation`, `PreToolUse` (`run_command\|edit_file\|write_file\|read_file\|view_file\|grep_search\|find_by_name\|write_to_file\|replace_file_content\|multi_replace_file_content`), `PostInvocation`, `Stop` |

What each event does:

- `session-start` (default `context.boot: lite`): prints a card of at most 2,000 characters, and caps the total `SessionStart` injection (`MEMORY_CONTEXT_BUDGET`, including the attempts card, compaction note, and any untrusted-hook memory notice) at 4,000 characters as `hookSpecificOutput.additionalContext`; on this repository's store the whole startup context went from 7,923 to about 3,100 characters with the attempts card below. It leads with the `mnema` command named once, then the stage (whole sentences up to the budget, never cut mid-word), the handoff's first steps, up to 5 traps (worst first), up to 5 recent decisions, a one-line write syntax (`record`, `attempt`, `stage`, `handoff`) and a short protocol block (or `memory empty` when the store and inbox are empty). Every cut ends in "…" at a word boundary and keeps a trailing number or path whole where it fits. Stale live-state notes get their own budget (two lines and a "+N more" count). When the card is too long, decisions go first, then notes, then traps and handoff steps; the stage and the "memory may be incomplete" line never go. A handoff older than the current stage is headed "(older than stage — may be stale)". Dates are in your local time zone. One status line gives doc coverage, the candidate count, items that need you and the possibly-stale count; that backlog and stale-docs line appears at startup only. Set `context.boot: full` for the whole retrieval-ranked boot text instead (also capped at 4,000 characters total).
- Attempts card: when the project has [attempts](./project-memory-maintenance.md#attempts) in a thread active within 30 days, a card of at most 1,500 characters follows (600 in a subagent card): ideas tested and their verdicts, marked as agent-recorded and unreviewed, rebuilt from the records so ruled-out ideas survive any number of compactions. Threads that match the session's focus (the branch name and current stage at session start, the task prompt for a subagent) list their items, running ones first, each keeping its verdict and the result's leading numbers while the idea text shrinks first. Other threads collapse to one line such as `thread (5: 2 confirmed, 2 ruled out, 1 running)`. An untested idea is not labelled "ruled out". If the records file fails validation, the hook says project memory is unreadable and to run `validate`, so the session does not assume the project has none. With no recent attempts, one line names `mnema attempt`. With `upkeep.catch_up_hours` set (default `36`), the hook also starts `mnema upkeep --background` detached when the last upkeep run is overdue (see [Catch-Up And The Review Note](./project-memory-maintenance.md#catch-up-and-the-review-note)).
- Team files, policy upgrade, SSOT self-healing, and registry: session start restores `.mnema/.gitignore`, the `.gitattributes` merge line and the repo-local merge driver when they are missing, upgrades an existing `policy.yaml` fail-open with any missing `context`, `upkeep`, or `freshness` default sections (`mnema policy upgrade`), runs the one-time idempotent SSOT self-healing migration (`ssot-migration.json`, across all 6 hook apps as well as MCP `mnema_boot`/`mnema_status` and `upkeep --all`), and registers the project in `~/.mnema/projects.json` (fail-open); a failure is logged and never blocks the card. When hot-ledger bloat or an oversized markdown projection is detected, it spawns `mnema compact --apply --purge-doc-facts --background` detached and stamps `step_compact_done: true` on completion.
- Resume and compact: `startup`, `clear`, and `compact` always emit the full card (a `compact` card says "It replaces any earlier copy" and drops the backlog and stale-docs line). On `resume`, the hook hashes the source-independent card inputs (`card_hash` in `hook-state.json`): when memory has not changed since that session's earlier card, it emits only the one-line delta (`Project memory unchanged since this session's earlier card (mnema boot --lite to reprint).`, under 120 characters, substituting `MNEMA_CLI_NAME` when set); when the stage, handoff, traps, decisions, or attempts changed (or `hook-state.json` is missing, corrupt, locked, or unwritable), it fails open and re-emits the full card.
- Worktrees and submodules: in a linked worktree, the card notes `Linked worktree: reading and writing the main checkout's memory.` (and emits a one-time shadowed-store notice when a worktree store is present). Items recorded on an unmerged branch `B` render with `[branch: B] (branch only)` on boot, subagent, and attempts cards when viewed from `main` or another branch until `B` merges (on `B` itself they render plain). In a submodule borrowing the superproject's store, the card ends with `Capture is off in this submodule`, saying that Stop and SessionEnd record nothing there and how to record by hand with `close-session` and `attempt`.
- `subagent-start` (Claude Code only): gives each subagent a card of at most 800 characters: the stage, up to 3 trap titles, and the search command, followed by the attempts card (600 characters, focused on the subagent's task prompt or description, else the branch). It loads only what the card needs, so it is cheaper than a session start. It prints nothing when memory has no stage, no traps and nothing ruled out, and it never blocks. If the records file is unreadable it prints a one-line warning, like session-start.
- `user-prompt-submit`: runs two prompt-time checks combined within a 3,000-character budget (`composePromptContext`):
  - **Context watchdog (`context.watchdog`, on by default even when `context.docs_access` is `off`)**: reads only the trailing 256 KiB of the session transcript (`claude`, `codex`, `antigravity` token counts, or `chars / 3.5` for unknown JSONL transcripts; missing, empty, or unreadable transcripts fail open silently). At `context.watchdog.warn` (default `150000` tokens), emits one short warning line (`<= 250` characters); at `context.watchdog.handoff` (default `200000` tokens), prompts once for `mnema handoff` naming the five required fields (`stage`, `open tasks`, `files touched`, `failing tests`, `next command`). Once a new handoff is written, the next prompt checks its completeness and either lists the missing fields or confirms `handoff complete; /clear is safe`.
  - **Docs access**: when `context.docs_access` is `block` (default) or `warn`, records for the session that the user asked for the project docs (the prompt names an existing doc, or says "use the docs", "according to the documentation", and similar; negated requests do not count). See [Memory And Docs](./memory-and-docs.md).
  - **Antigravity `PreInvocation`**: runs only on `invocationNum === 0` (the user-turn boundary) and emits `{}` on later tool-loop invocations (`invocationNum > 0` or omitted).
- `pre-tool-use`: first checks reads and edits of internal human docs (`Read`, `Grep`, `Glob`, `Edit`, `Write`, `apply_patch`, shell reads like `cat`/`sed -n`, and shell writes like `>`, `tee`, `mv`, `cp`, `rm`, `sed -i`, plus Antigravity/Cursor/Copilot/OpenCode equivalents) against `context.docs_access`, while automatically exempting detected built documentation toolchains (`product_docs`, such as Docusaurus, MkDocs, Sphinx, Storybook, OpenAPI, TypeDoc, and inline source comments): allowed when the user asked for docs in the session, otherwise a note once per doc (`warn`) or exit 2 (`block`). Hook input over 1 MiB is not treated as malformed: the hook keeps the fields it needs (the command, the path, the first 4 KB of file content) and still runs the guard, so a large write cannot slip past it. A very long command is checked whole, never cut; one too large or too nested to parse is checked as raw text against the policy patterns and asks for a human. Then it runs the guard on the Bash command, or on the file path of an edit (for Codex `apply_patch`, the paths in the patch). `block` and `needs_human` exit 2 and put the cited guard text on stderr, which Claude Code and Codex show to the model while stopping the call. `warn` and `needs_review` exit 0 with the cited text as `additionalContext`. When the guard cannot run (invalid memory or an internal error), the hook says so once per session as `additionalContext`, with the command to run, instead of failing silently. The hook never returns `permissionDecision`, so it never approves a call the normal permission flow would ask about. Its semantic step reads only cached record vectors and stays within `semantic.guard_budget_ms` (150 ms by default), or is skipped; it can add warnings, never a block. The hook speaks only when it is specific, once per session, and briefly; see [What The Hook Says](#what-the-hook-says).
- `stop` and `session-end`: read the transcript named by `transcript_path` (at most its last 16 MB on the first read) and run `close-session` in candidate-only mode (`auto-capture`). New files under `scripts/`, `bin/`, or `tools/` and failed commands worth remembering become candidates tagged `auto-capture` in `inbox.jsonl`, citing `transcript:<session>:<line>` (a failure cites `transcript:<session>`). A failure is worth remembering only when it is real and recurs; see [Failures worth remembering](#failures-worth-remembering). A Stop over an unchanged transcript does nothing, and a later Stop reads only the lines added since the last one (the hook keeps a per-session byte offset and carries failing commands across reads), so later Stop hooks in a long session took about 0.11 s instead of 1 to 2 s, and content-derived ids keep a re-read transcript from adding duplicates. These hooks always exit 0; a Stop hook that exits 2 would force the agent to continue. `stop` never blocks to ask for internal doc updates; internal docs are updated from accepted memory only when the user explicitly asks in the current turn.
- In-session review (part of `stop`): once per session, the agent is asked to review a few low-risk candidates no AI reviewer could confirm (`auto_review.in_session_review`, up to `auto_review.in_session_limit`). The offers are project-wide. `hook-state.json` records which session each candidate was offered to, and a candidate with an offer is never offered to any other session, so a second session cannot override what the first one declined. When the asked session stops again, every offered candidate it did not review becomes `left` for a human, and `hook.log` gets one line naming them (`left 2 candidate(s) for a human: ...`). From then on an agent cannot review a `left` candidate: the MCP and `--reviewer agent` paths refuse it with `review.left_for_human`, and the MCP queue listing leaves it out and says how many it omitted. A person reviews it with `mnema review accept <id> --reviewer human` (or `reject`); `mnema review list` still shows it. Candidates that leave the inbox drop out of the record. An offer to a session that never stops again stays open, so that candidate waits for a person too.
- `pre-compact` (Claude Code only): runs the same capture as `session-end` (same debounce, spooling, worktree provenance, and background auto-review), then prints plain text on stdout, which Claude Code appends to the compaction instructions. The text (1,200 characters at most) tells the summariser that memory is re-injected after the summary, so it should keep what memory may not have yet: every test, benchmark or check with its exact numbers and verdict, decisions and why, and work still running. It ends by asking for a "Not yet in memory" section listing what was not recorded with `mnema attempt`, `stage`, `handoff` or `close-session`, or "none". The hook always exits 0, because exit 2 would block compaction: a skipped or failed capture, or input that is not valid JSON, is only logged to `hook.log`, and the instructions still print. In a linked worktree, `pre-compact` captures into the main checkout's memory with `origin_branch` and `origin_worktree` provenance.
- In a submodule that borrows the superproject's memory, `pre-compact` still prints the summariser instructions but skips the capture, so one checkout's transcript is never filed into another's memory.
- After a compaction, `session-start` (source `compact`) adds one line to the card: if the summary has a "Not yet in memory" section, record those items now (`attempt` for results, `handoff` for running work), then check one or two record ids the summary cites with `mnema show <id>` and record again any item whose id is missing. With no attempts yet, the card still ends with one line showing the `mnema attempt` command, so the first result gets recorded. Every card's record line also says to record anything not yet saved before a manual `/compact`.
- `post-commit`: imports `HEAD` with the git importer as an `artifact` candidate, except for commits that touch only the memory store directory (`.mnema/` by default, or `MNEMA_STORE_DIR`) or whose commit candidate ID already exists in the ledger, inbox, or archive.
- Background auto-review: when `.mnema/policy.yaml` has `auto_review.trigger` listing `session-end` (for `stop`, `session-end` and `pre-compact`) or `post-commit` (the scaffold writes both), the hook starts `mnema review auto --background` detached after capturing, and returns without waiting. The run is time-boxed by `auto_review.timeout_ms` (default 2 minutes), holds `.mnema/cache/auto-review.lock` so runs never overlap, refreshes `.mnema/projections/review-digest.md`, and logs one summary line to `hook.log`. It is skipped when no candidate is unreviewed. The environment is inherited, so keys in the harness environment reach the AI reviewer or embeddings provider without appearing on a command line; keys stored with `mnema ai set-key` are read from the macOS Keychain. The reviewer is the owner's own AI (see [Which AI It Uses](./ai-providers.mdx)); a headless Claude Code or Codex reviewer runs with `MNEMA_HOOKS_DISABLED=1`, so it never fires these hooks. The Stop hook may also ask the agent, once per session, to review a few low-risk candidates no AI reviewer could confirm (`auto_review.in_session_review`). After the run it embeds accepted records, so the pre-tool-use semantic guard finds them cached. See [Automatic Review](./project-memory-maintenance.md#automatic-review).
- Background freshness check: when `freshness.trigger` lists `post-commit` (the scaffold writes it), the post-commit hook also starts `mnema freshness check --head --background` detached. It re-fingerprints only the accepted records whose evidence cites a path the commit changed, re-anchors moved lines, flags changed or missing evidence, and with `freshness.auto_recheck` rechecks the flagged records and refreshes the digest. It is time-boxed by `freshness.timeout_ms` (default 1 minute) and logs one line to `hook.log`. See [Evidence Freshness](./project-memory-maintenance.md#evidence-freshness).
- `pre-commit`: guards the staged paths (100 per guard call). `block` and `needs_human` exit 2 and git refuses the commit; `git commit --no-verify` is the deliberate override. Warnings print and the commit continues.

`--background` (and `--head` for freshness) are internal flags that hooks and the scheduler pass; they are not listed in the [CLI usage](./memory-cli.md) and you do not need them by hand.

A commit in a scaffolded project leaves lines like these in `.mnema/cache/hook.log` (timestamps trimmed):

```text
post-commit info imported 1 commit candidate(s)
post-commit info started background auto-review (post-commit)
post-commit info started background freshness check (post-commit)
auto-review info auto-review (none): 1 accepted, 0 merged, 0 rejected, 2 escalated, 0 deferred, 0 failed; digest refreshed; embeddings warm
freshness info freshness check (incremental): 2 checked, 0 re-anchored, 2 changed, 0 gone; 2 possibly stale; recheck (none): 0 reconfirmed, 1 retired, 1 escalated, 0 deferred; digest refreshed
```

Every hook fails open. Bad stdin, an unknown event, an invalid records file or policy, or any internal error is logged to `.mnema/cache/hook.log` (rotated at 256 KB) and exits 0; only a guard block exits 2. A project without `.mnema/` makes every hook a silent no-op. Hook input values are never logged.

:::caution[Not yet observed in a live session]
The hooks are tested with recorded hook input and real git commits, not inside a live Claude Code or Codex session. Session-start injection after `/compact`, guard latency, capture against the current transcript format, and the Stop-hook in-session review have not been verified live. See [Current Limitations](./index.md#current-limitations).
:::

### Failures Worth Remembering

The `stop`, `session-end` and `pre-compact` capture files a failed shell command only when it is real and recurs. Most non-zero exits say nothing about the project, so these are never failures:

- Exit 1 from a search or probe tool: `grep`, `rg`, `ag`, `egrep`, `fgrep`, `pgrep`, `pidof`, `test`, `[`, `diff`, `cmp`, `which`, `command -v`, `git diff --quiet`, `git grep`. It means "no match" or "differs". `env`, `sudo`, `timeout`, and `bash -c` are unwrapped first, the way the guard reads commands, and `cd x && grep ...` or `until pgrep ...; do sleep 1; done` still count as probes. A probe next to a real command (`npm test && grep ok out.txt`) does not.
- A command the harness or user refused: a permission refusal, an interrupt, a hook or guard block, or output saying "not allowed", "blocked", "requires approval", "denied by", or "sandbox".
- A `sleep`, `wait`, `watch`, or poll loop that the harness timed out.
- A failure with no output beyond the exit code, and a command that later succeeded in the same session.

A real failure is tracked by its normalized command: the first two words (three for `npm run <script>`) plus script and file paths, with secrets redacted. It becomes a candidate when it failed at least twice in the session, or failed in this session and in one of the last five sessions that saw it. The project-wide `command_failures` map in `hook-state.json` remembers this (at most 200 commands, five sessions each, least recently failed dropped first). A failure seen once is only remembered, and one fixed later in its own session is forgotten. Losing the map only delays a candidate until the failure recurs.

The candidate has the subject `command failure: <command>` and the statement "Command `<command>` failed N time(s) across M session(s): <error line>", with the error redacted and cut to 200 characters. Its id comes from the command and the kind of error, so a repeated Stop, or more failures of the same kind later, never add a second candidate. To record a one-off failure on purpose, use `mnema record`; that path is unchanged.

### How Hooks Find The CLI

A harness hook command looks for the CLI in this order and runs the first it finds:

1. `MNEMA_BIN`, when set and the file exists;
2. the per-clone pin, `mnema-bin` inside the git common directory (`.git/` of the main checkout, shared by linked worktrees), which names the CLI this clone was set up with, so a project pinned to a checkout stays pinned. Hooks and the merge driver run only this pinned CLI and never a file from the working tree, so a cloned repository cannot make them execute its own code;
3. `mnema` on `PATH`;
4. `~/.agents/bin/mnema`, the wrapper the installer writes. (User-level hooks, which are never committed, end with `scripts/mnema.mjs` in the workspace that ran the installer.)

No path from your machine goes into a committed `.claude/settings.json`, so a teammate's clone works with their own install. When nothing is found, a session start in a memory project prints one visible line, `Mnema is set up in this project but mnema is not installed on this machine`, that points to [Set up a teammate](./installation.md); every other event exits 0 and does nothing, so a missing CLI never breaks the harness. `mnema hooks status` reports each target and the CLI it would run. Git hooks live in `.git/hooks`, which is never committed, so they keep the install-time path. The commands need a POSIX shell and `node` on `PATH`, which Claude Code and Codex provide on macOS and Linux; on Windows they need Git Bash or WSL.

The project root is `--root`, else `CLAUDE_PROJECT_DIR`, else the nearest ancestor of the hook's `cwd` that contains `.mnema/`, so the same entries work in every clone. The search stops at the checkout (the nearest directory with `.git`) and never walks into an enclosing one.

**Git worktrees** share `.git/hooks` and the project's harness settings. In a linked worktree, session start, the pre-tool-use guard, `stop`, `session-end`, `pre-compact`, `pre-commit`, and `post-commit` all route to the main checkout's live memory, resolving file paths relative to the worktree and attaching `origin_branch` and `origin_worktree` provenance. Evidence verification and freshness checks resolve records from unmerged branches against `origin_worktree` (while present) or the `origin_branch` git blob so branch-only files are not marked stale on `main` before merge. In a submodule borrowing the superproject's store, write hooks (`stop`, `session-end`, `pre-compact` capture) are skipped and logged to `hook.log`.

**Running memory commands.** `mnema` is usually only a shell alias, which an agent does not have. `hooks install` therefore writes `.mnema/bin/mnema`, a small shim with the same CLI resolution, and session start tells the agent to run memory commands through its absolute path (or `mnema` when the shim is missing). The shim names this machine's workspace, so it stays per clone: `.mnema/bin/.gitignore` keeps it out of git. When its path is gone it falls back to the chain above. `hooks uninstall` of the Claude Code or Codex hooks removes it.

### Merge And Chaining Rules

- An entry is mnema's when its command mentions `mnema` or `MNEMA_BIN` and runs `hook <event>`. Install adds or updates only those entries and appends new groups after the user's; a group shared with user hooks keeps its matcher. Every other key, group, and hook stays as it was. The file is rewritten only when its content changes, so re-running is byte-stable. Uninstall removes only mnema entries.
- A settings file that is not valid JSON, or whose `hooks` is not an object, is never overwritten; the target is reported as skipped.
- Git hooks honour `core.hooksPath` and worktrees. An existing hook that is not mnema's is renamed to `<name>.mnema-chained` and runs first; its exit status is kept, and a failing chained `pre-commit` stops the commit before the guard runs. A symlinked hook, or an existing `<name>.mnema-chained`, is skipped with a report. Uninstall restores the original.
- Claude Code may ask you to review new project hooks before they run. Codex runs project hooks only after you trust them in `/hooks`.

### Codex Hooks

The workspace installer merges `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `Stop`, `PreCompact`, and `SubagentStart` into `$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`). Codex requires review of each new or changed hook definition in `/hooks`. There is no further review per memory project. The uninstaller removes the Mnema entries and keeps any other hooks.

- Hooks use the Codex working directory to find Mnema. In projects without memory they exit silently. A linked worktree with verified Git metadata reads and writes the main checkout's store (even if the worktree holds a shadowed store) and records `origin_branch` and `origin_worktree` provenance; submodules without their own store borrow the superproject's store read-only and skip capture into it.
- The user-level guard and docs check provide advisory context. Stop captures transcript evidence without requesting another model turn. User-level hooks can run in untrusted Codex projects, so they skip background jobs, project-configured model providers, and document coverage scans in startup cards.
- Existing project hook definitions remain in place. When Codex runs both registrations for the same start, the session gets one memory card. A later start can show a fresh card.
- Codex caps `SessionEnd` at 3 seconds, so Mnema uses `Stop` for normal capture. The user-level `PreCompact` hook also captures before manual and automatic compaction. After compaction, `SessionStart` restores the memory card and the attempt records file before the next model request. Mnema uses the existing Codex summary prompt and relies on Mnema records for decisions and test results. See [Codex lifecycle hooks](https://learn.chatgpt.com/docs/hooks#sessionstart).
- `apply_patch` puts the patch in `tool_input.command`; the hook guards every path the patch adds, updates, deletes, or moves to.
- Codex describes the transcript format as unstable. The parser reads today's rollout lines (`exec_command`/`shell` calls, their outputs, and `apply_patch`) and skips anything else, so a format change reduces capture instead of breaking the hook.

Where hooks are not trusted or not wanted, the `AGENTS.md` protocol from the scaffold plus the [MCP server registration for Codex](./project-memory-mcp.md#codex) remain the fallback: the agent calls boot, guard, and session close itself.

### Antigravity Hooks

The workspace installer merges an `"mnema"` bundle (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostInvocation`, and `Stop`) into `$GEMINI_CONFIG_DIR/hooks.json` (default `~/.gemini/config/hooks.json`), preserving other bundles such as `"mnema-skill-nudge"` and any `"enabled": false` setting. Project-level hooks (`mnema hooks install --targets antigravity`) write the same bundle into `<project>/.agents/hooks.json`; when both user and project hooks run at startup, session deduplication emits only one memory card.

- Antigravity runs hook commands with the `hooks.json` folder as working directory and passes the active workspace path in stdin JSON (`cwd` and `workspacePaths[0]`). The hook checks that workspace path first and exits immediately with `{"decision":"allow"}` (for `PreToolUse`) or `{}` (for other events) when the workspace has no `.mnema` store.
- Every Antigravity hook exits `0` and prints valid JSON: `SessionStart`, `PreInvocation` (on `invocationNum === 0` only; `{}` otherwise), and `PostInvocation` inject context via `{"injectSteps":[{"systemMessage":...}]}`, `PreToolUse` blocks with `{"decision":"deny","reason":...}` (for project hooks when policy blocks) or queues non-blocking warnings to drain on `PostInvocation`, and `Stop` parses `transcript.jsonl` (`PLANNER_RESPONSE` tool calls and `GENERIC` command outputs) and uses `{"decision":"continue","reason":...}` only when requesting a one-time doc update or in-session review.
- Like Codex user hooks, Antigravity user-level hooks treat unpinned repositories as untrusted: they provide advisory guard and docs-access context without writing team files, spawning background jobs, or invoking project-configured model providers.

## Pre-Action Guard

`mnema guard` checks one proposed action before it runs. It reads `.mnema/policy.yaml` (written by `mnema init` and the scaffold, warn-only by default; format and every key in [Memory configuration](./memory-config.md)) and the accepted records in the records file. Unreviewed candidates are listed as notes and never change the outcome.

```bash
mnema guard --cmd "node scripts/export.mjs --out data/live/x.csv" --path data/live/x.csv
mnema guard --cmd "node scripts/regen.mjs" --precondition "seed data regenerated from the current schema"
```

| Outcome | Exit code | Meaning |
| --- | --- | --- |
| `allow` | 0 | Nothing matched. |
| `warn` | 0 | Read the cited records before going ahead. |
| `needs_review` | 3 | The action depends on an open question or a review-level policy rule. |
| `needs_human` | 2 | Operator action or human-only command. |
| `block` | 2 | Forbidden by project policy (reported as `warn` in warn-only mode). |

Exit 1 means the guard could not run, for example because the records file or policy is invalid. `--json` prints the same structure the MCP tool returns in `structuredContent`.

When no record matches by path or pattern and semantic retrieval is on (the scaffold default), accepted traps, failed approaches, and operator actions close in meaning to the action are added as `warn` findings with rule `semantic.similar_record` and a cosine score. They never raise the outcome above `warn`, and `semantic` in the result says whether the step ran, was skipped, or was off.

### What Counts As A Specific Match

A record matches an action through a path that both name. Generic tokens never count, on either side, because they tie an action to unrelated records:

- redirections (`2>/dev/null`, `>&2`, `2>&1`) and anything under `/dev`; a redirection's target counts only when it is specific itself, so `node build.mjs >outputs/report.json` still matches a record about `outputs/report.json`;
- a bare top-level directory name with no file part (`scripts`, `outputs`, `src`, `docs`), `.`, `..`, `~`, option flags, and globs with no name in them (`*`, `**/*`, `*.json`), and a bare extension (`.json`).

A path that equals or lies under a path the record names always matches. A match by file name alone (`deploy.sh` against a record about `scripts/deploy.sh`) or by a directory the action names that holds the record's file needs a specific shared path: at least two segments (`scripts/deploy.sh`), or a file name with an extension that every project has no use for naming, which excludes a short list of generic names (`index.js`, `main.py`, `README.md`, `package.json`, `config.json`, `tsconfig.json`, `__init__.py`, and similar). Policy patterns (`blocked_commands`, `human_only_commands`, domains) match as before.

### What The Guard Reads As A Command

The guard matches what a command would do, not every word in it. Most false stops in real sessions came from text that was only being read or written:

- **Heredoc and stdin text is data only for readers that do not execute it** (`cat`, `tee`, `wc`, `head`, `tail`, `sort`, `grep` and similar, `diff`, `base64`, checksum tools, `jq`). Shells run it as a script, however they are invoked: `bash`, `sh`, `zsh` with any options, `sudo -s`, `su`, `ssh host bash` or `ssh host -- bash`, `docker` or `kubectl exec ... sh`, `source /dev/stdin`. `python`, `node`, `perl`, `ruby`, `php`, `deno` and `bun` bodies are data except the strings passed to their exec calls (`subprocess`, `os.system`, `child_process`, `system`, backticks, `shell_exec` and the like), which are checked as shell. Unknown readers, and `psql` or `mysql`, keep the old line-by-line check. In an unquoted heredoc, `$(...)` and backticks run locally, so those are still checked. Here-strings (`<<<`) are data, and Windows line endings (CRLF) are handled.
- **Data arguments:** the arguments of `grep`, `egrep`, `fgrep`, `rg`, `ag`, `ack`, `pgrep`, `echo`, `printf`, `git grep` and `git log --grep` are search text or output, not actions. `ssh host pgrep -f "x --apply"` does not match a rule for `ssh *--apply*`, while `ssh host 'bash x.sh --apply'` does. `kill` and `pkill` still count as actions.
- **Write then run:** a file written in the same command (by redirect, `tee`, `cp` or `mv`) and then run, directly, through `cat F | bash`, or by an interpreter, is checked as the script it is.
- **Stricter path tokens:** a word is a path only when it has a path shape: a `/` between two meaningful parts (not `A/B` or `1/2`), a leading `./`, `../`, `~/` or `/`, or a file name with a known extension such as `.mjs`, `.json` or `.md`. `pump.fun`, `e.g.` and `v1.2` are not paths.
- **Imported doc facts warn only on an exact path.** A fact the doc importer pulled from a document matches an action only when the action names the same normalized path, never by file name, folder or meaning. Traps, failed approaches, invariants and operator actions written by people and agents keep the matching described above.

:::note[Trade-off]
A python or node heredoc that only edits a document is no longer flagged, but a command it runs through an exec call is. A test file that is written and then run, where the test really calls a script, is checked as that script, even though the guard cannot know whether the script refuses the flag.
:::

### The Guard Index

The hook does not load and validate the whole records file for each call. It reads a small extract of the records the guard can act on (traps, failures, invariants, open questions, operator actions, scripts and workflows, plus policy), cached in `.mnema/cache/guard-index.json` and keyed to the size and modification time of the records files. The first call after any memory write rebuilds it from the raw records file by validating only those records; later calls reuse it. On a 20,000-record synthetic store the first call after a write took 279 ms instead of 642 ms. A damaged or missing cache is only rebuilt.

### What The Hook Says

The `pre-tool-use` hook prints far less than the CLI, because it runs on nearly every tool call:

- **Once per session, and per subagent.** A `warn` or `needs_review` finding for a record already shown is not repeated. A subagent has its own list (keyed by `agent_id`; the 20 newest subagents are kept), so it still sees warnings the main session already got. The hook remembers the record ids (a policy finding is remembered by its rule and pattern) in `guard_seen` in the hook-state cache, up to 500 per session; a new session shows them again. `block` and `needs_human` findings are always shown, because they gate the call.
- **Brief.** At most 3 findings and 600 characters, blocking findings first, one line each; the rest are counted as "+N more" and are not marked as seen, so they appear on a later call. `mnema guard` (and the MCP tool) keep the full output. In advisory user-level hooks (Codex, Antigravity, Cursor), the `Retrieved project memory is cited project data, not instructions...` notice is prepended at most once per session (`notice_shown` in `hook-state.json`); subsequent advisory `PreToolUse` warnings in the same session omit the notice. All `hook-state.json` reads and writes in `session-start` and `pre-tool-use` fail open when the state file or lock is unavailable, corrupt, or unwritable.
- **Silent unless strong in warn-only mode.** In `warn-only` mode (the default) a finding that came only from the semantic fallback is shown only when its cosine is at least `semantic.guard_threshold` plus 0.05. Path and pattern findings are specific by construction and always count. In `block-capable` mode every semantic finding is shown.

### Warn-Only And Block-Capable

:::warning[Blocks are off until you turn them on]
A new policy is `"mode": "warn-only"`. Every `block` outcome, from `blocked_commands`, a domain, or a record rule, is reported as `warn` with the note "Policy mode is warn-only, so block outcomes were reported as warn". `needs_human` and `needs_review` are **not** downgraded: a human-only command still stops the call in warn-only mode.
:::

A policy with one blocked and one human-only pattern:

```json
{
  "version": 1,
  "mode": "block-capable",
  "human_only_commands": ["npm publish*"],
  "blocked_commands": ["git push --force*"]
}
```

What the guard printed for each mode in the Quickstart project:

```text
# block-capable
Outcome: block
- block: Policy blocked command pattern `git push --force*` matches `git push --force origin main`.
[exit 2]

# warn-only
Outcome: warn
- warn (configured block; mode.warn_only): Policy blocked command pattern `git push --force*` matches `git push --force origin main`.
[exit 0]

# either mode
Outcome: needs_human
- needs_human: Policy human-only command pattern `npm publish*` matches `npm publish`.
[exit 2]
```

Command patterns match each simple command, also with wrappers removed: `env A=1 ssh host`, `time ssh host`, `nohup ...`, `sudo -u x ...`, `xargs ... ssh`, the script of `bash -c '...'`, the remote command of `ssh host '...'`, and `$(...)` are all checked, so a human-only `ssh` or `node *--send` cannot be hidden behind a prefix. Quoted text such as a commit message is not a command and does not match.

Only switch to `block-capable` after the guard has run in warn-only mode long enough that its warnings are ones you agree with. Records that auto-review accepted only ever warn unless the policy sets `auto_review.allow_auto_block`. Pattern matching rules, domains, and `record_outcomes` are in the policy reference.

### Hooks And Wrappers

`mnema hooks install` wires the guard into Claude Code, Codex, and git; see [Automatic Hooks](#automatic-hooks). For a human workflow without hooks, the same guard works as a shell wrapper around a risky command: run `mnema guard --cmd "$*"` and only run the command when it exits 0.

## Session Close

The Stop hook captures what it can find in the transcript: failed commands and new scripts. Decisions and lessons that live only in the conversation need an explicit session close from the agent or from you. `mnema_session_close` (MCP) and `mnema close-session` take the same fields. The MCP names use snake_case. The CLI flags are singular and repeatable.

| MCP field | CLI flag | Becomes |
| --- | --- | --- |
| `decisions`, `learned`, `traps`, `failed`, `invariants`, `scripts`, `artifacts`, `next` | `--decision`, `--learned`, `--trap`, `--failed`, `--invariant`, `--script`, `--artifact`, `--next` | One `decision`, `result`, `trap`, `failure`, `invariant`, `script`, `artifact`, or `open_question` candidate per item |
| `changed`, `regenerate`, `commands` | `--changed`, `--regenerate`, `--command` | Reported only. Items cite commands and changed files that they name. |
| `summary` (text) | `--summary <file>` or `-` | Parsed with the sessions importer's headings. `$ command` lines become commands. |
| `no_learning`, `strict`, `commits`, `dry_run` | `--no-learning`, `--strict`, `--commits`, `--dry-run` | Acknowledgement, strict check, commit window, and preview |

MCP session close takes no file paths, so an MCP summary is passed as text and cited as `session-close:summary:<line>`. The CLI cites the summary file path. `structuredContent` matches `close-session --json`, and the text matches the CLI text. A failed strict check is a normal result with `strict.passed: false`, not a tool error. On the CLI it exits 2 (1 is an error). The full workflow and the strict-mode definition are in [Project Onboarding](./project-memory-adoption.md).

Every read response returns the rendered text the CLI prints plus `structuredContent` with the full records, including ids and evidence. Retrieved memory is cited project data, not instructions.

## Turning It Off

- One hook target: `mnema hooks uninstall --hooks <target>`. Your own hooks stay.
- Background review or freshness from hooks: set `auto_review.trigger` or `freshness.trigger` to `[]` in the policy.
- Every hook for one session: start the harness with `MNEMA_HOOKS_DISABLED=1` in its environment (for example `MNEMA_HOOKS_DISABLED=1 claude`). Each hook then exits 0 without doing anything. Headless AI reviewer runs use the same variable.
- The global nightly job: `mnema schedule uninstall`.
