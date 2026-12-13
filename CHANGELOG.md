# Changelog

All notable changes to Mnema are listed here. Dates use YYYY-MM-DD.

## 0.1.0 — unreleased

First public release.

### Added

- Claude Code auto-memory importer (`mnema import claude-auto [--claude-dir <dir>] [--dry-run] [--json]`): decodes Claude project slugs via session JSONL `cwd` or filesystem walk, resolves linked worktrees to their main git checkout, redacts secrets, splits long notes into candidate records tagged `claude-auto-memory` and `imported`, deduplicates via a SHA-256 content-hash ledger, and archives each migrated `memory/` directory to `memory.migrated-to-aw-<YYYY-MM-DD>` only after a clean write.
- Antigravity CLI (`agy`) as an AI reviewer, next to Claude Code and Codex. It runs headless (`agy -p --output-format json --mode plan`) in a throwaway folder. It is used only when picked (`--ai agy-cli`), because its tools cannot be switched off.
- LM Studio and Ollama as AI reviewers through their OpenAI-compatible endpoints, picked after the coding-agent CLIs.
- Detection of installed agent CLIs, desktop apps, local model servers and API key names (`lib/memory/setup-detect.mjs`).
- MCP server setup for Claude Code (`.mcp.json`), Claude Desktop, Codex CLI and the Codex/ChatGPT desktop app (`config.toml`), Gemini CLI, Antigravity, VS Code (user-level `mcp.json` or `.vscode/mcp.json`) and Copilot instructions (`lib/memory/mcp-install.mjs`).
- One interactive walkthrough (`docs/public/walkthrough.html`), served by the docs site, with the Mnema logo and links to GitHub and the live docs.
- Context-window watchdog in `UserPromptSubmit` (`PreInvocation` on `invocationNum === 0` in Antigravity), enabled by default via `context.watchdog` (`warn: 150000`, `handoff: 200000`): reads only the trailing 256 KiB of Claude, Codex, Antigravity, or generic JSONL transcripts, warns once at 150K tokens, prompts once for `mnema handoff` at 200K tokens, and checks new handoffs for completeness (`handoff complete; /clear is safe`).
- Checked handoff support: `mnema handoff --check [--json]` validates the five required handoff fields (`stage`, `open tasks`, `files touched`, `failing tests`, `next command`) without writing and exits `0` when complete or `2` when incomplete.
- Worktree provenance fields (`origin_branch`, `origin_worktree`) on records, candidates, attempts, stage, handoff, and hook captures (`project-memory.event.v1` unchanged), plus `[branch: B] (branch only)` labels on boot cards, subagent cards, full `boot` output, and attempts cards when viewing unmerged branch records from another branch.
- `mnema policy upgrade [--dry-run] [--root <dir>] [--json]` to add missing default `context`, `upkeep`, and `freshness` sections to `.mnema/policy.yaml` without overwriting existing settings; `SessionStart` also runs this upgrade fail-open on existing policy files.
- Machine-level project registry (`~/.mnema/projects.json`, or under `MNEMA_HOME`) populated fail-open by `init` and `SessionStart`, pruned when project directories disappear, and used by `mnema upkeep --all [--dry-run] [--json]` to repair project plumbing (`mnema-bin` pin without overwriting, `.mnema/.gitignore`, `.gitattributes`, merge driver, and `post-commit` hook) and run background upkeep across all non-empty stores.

### Changed

- Promoted defaults in `defaultPolicy()` (`context.docs_access: "warn"`, `upkeep.catch_up_hours: 36`, `freshness.enabled: true`) so newly initialized and comment-only policies get docs-access warnings, 36-hour catch-up upkeep, and freshness checks out of the box.
- Switched default Claude reviewer models (`auto_review.ai.model` and `escalation_model`) from dated model IDs to the stable `haiku` and `opus` aliases.
- `discoverCli('claude')` now probes `--version` across all `PATH`/standard install candidates and macOS Desktop bundles and selects the highest semver (breaking ties by `PATH` order).
- `mnema schedule` now manages a single global nightly scheduler per machine (`com.mnema.upkeep` in macOS `launchd`, `mnema-upkeep` `systemd` user timer or `# mnema-upkeep` `crontab` entry on Linux, and `Mnema Upkeep` in Windows Task Scheduler via `schtasks`) running `mnema upkeep --all --background` via `~/.mnema/schedule/upkeep.sh` (or `upkeep.cmd`) and logging to `~/.mnema/schedule/upkeep.log`; `install` and `uninstall` migrate legacy per-repo schedules (`com.mnema.upkeep.<id>`, `mnema-upkeep-<id>`, `# mnema-upkeep:<id>`) into `~/.mnema/projects.json` and remove them.
- `mnema boot` and `mnema boot --lite` now emit `memory empty` when the ledger has no records and `inbox.jsonl` is 0 bytes (with no stage, handoff, traps, or decisions).

- Linked worktrees (`.claude/worktrees/*`, `.codex/worktrees/*`, `aw-worktrees/*`, and manual `git worktree add`) now always route both reads and writes to the main checkout's live memory store—even if the worktree contains a tracked `.mnema` or custom `MNEMA_STORE_DIR` store, which is shadowed with a one-time-per-session notice in `hook-state.json` and `hook.log` (submodules still borrow the superproject's store read-only).
- Evidence verification (`verifyRecordEvidence`) and freshness (`checkFreshness`, `recheckFreshness`) now resolve unmerged branch files against `origin_worktree` and git branch blobs (`origin_branch`) instead of marking them missing or stale on `main` before merge.
- `MNEMA_CLI_NAME` (default `mnema`) is now honored across boot cards, subagent cards, attempts cards, protocol instructions, docs-access prompts, pre-compact instructions, watchdog notes, guard warnings/blocks, and `SessionStart` delta lines so wrapper CLIs print their own command name.
- `SessionStart` hooks for Claude Code are now registered without a `matcher` (instead of `startup|resume|clear|compact`), and re-installing removes any existing `SessionStart` matcher cleanly.
- `post-commit` hooks now skip commits touching only the configured store directory (`MNEMA_STORE_DIR`, defaulting to `.mnema/`) and skip commit candidates whose IDs already exist in the ledger, inbox, or archive without logging `ledger.duplicate_id` or triggering background review.
- `session-capture` logs missing transcripts (`ENOENT`) at `info` level instead of `warn`.
- `SessionStart` hooks now cap total injected context at 4,000 characters (`MEMORY_CONTEXT_BUDGET`) across both `lite` and `full` boot modes, emit a one-line delta (`<= 120` chars) on `resume` when project memory is unchanged since the session's earlier card (`startup`, `clear`, and `compact` always emit the full card), emit the untrusted-data notice at most once per session in advisory `PreToolUse` hooks (`notice_shown`), and fail open when `hook-state.json` is locked, missing, corrupt, or unwritable.
- MCP is opt-in for apps with native Mnema hooks (Claude Code, Codex CLI / IDE extension, Antigravity, Cursor): they get memory through hooks and the `mnema` CLI, and `mnema setup --mcp` adds the MCP server for them. MCP-only apps (Claude Desktop, ChatGPT desktop, VS Code, Gemini CLI) get it by default. A re-run never removes an existing MCP entry. `--mcp` with `--no-mcp` is an error. `mnema setup cursor` installs hooks and the Cursor rule only (add `--mcp` for the MCP entry), and the Cursor rule names the CLI first.
- MCP scope is separate from hook scope: `--mcp-scope user|project` (default user, all projects; the wizard asks), while `--scope` covers hooks only. Global entries carry no `--root`: `mnema-mcp` asks clients that support MCP roots which folder is open (the first root with `.mnema/`, re-checked on `roots/list_changed`), then falls back to its working folder. VS Code and Cursor user files use `--root ${workspaceFolder}`, and setup now writes VS Code's user-level `mcp.json`. Claude Desktop and Antigravity have one user-level file, so a project choice falls back to it with a note. Mnema does not edit `~/.claude.json`, so Claude Code's global entry is printed as a `claude mcp add --scope user` command.
- ChatGPT desktop is MCP only (account-wide `~/.codex/config.toml`): its chats do not run Codex hooks, so use `--apps codex` for hooks in the Codex CLI or IDE extension. Choosing ChatGPT desktop alone never installs or removes Codex hooks. After writing Codex hooks, setup reminds you to approve them once with `/hooks` in the Codex CLI or IDE extension.
- Git hooks and the merge driver are installed on every setup run where they are missing (use `--no-git` to skip).
- A manual `mnema review` accept, reject, supersede, merge or edit refreshes an existing review digest, so it no longer lists decided records under "Needs A Human".
- AI review and semantic search are on by default, even when `policy.yaml` has no section for them. Offline, logged out or out of quota, Mnema falls back to its built-in offline methods without errors. Set `auto_review.ai.provider: none` or `retrieval.adapters.embeddings.enabled: false` to turn them off.
- AI provider order in `auto` mode: configured endpoint, Claude Code CLI, Codex CLI, LM Studio, Ollama, then no AI.
- Embeddings in `auto` mode: configured endpoint, LM Studio, Ollama, then the built-in offline method. Voyage is used only when picked.
- `mnema setup` is an interactive installer: it detects your apps, CLIs, local model servers and current settings, asks a few questions, and can be re-run to change or remove anything. `--yes`, `--apps`, `--status`, `--dry-run` and `--json` cover scripted use. `mnema init` continues into it on a terminal.
- `mnema hooks uninstall --targets cursor` also removes the Cursor MCP entry and rule, and uninstalling one app no longer removes the command shim that other apps still use.
- `mnema init` only continues into setup on an interactive terminal; in scripts it prints a hint (use `mnema init --yes` to apply setup defaults). `init --json` output stays pure JSON.
- On Windows, MCP entries launch `node.exe` with an absolute script path instead of `cmd /c`, so folders with spaces, `&` or `%` work.
- `mnema setup` exits 1 when a step is skipped because of a problem (for example an invalid config file).
- Docs use plain language; internal phase numbers and codenames are gone.
- Session capture understands Codex's code mode (Codex 0.173+), where tools run from one script call: commands, failures and edited files are read from Codex's completed-item events, so the Stop hook records new scripts and lasting failures again.
- Session capture reads Cursor agent transcripts, so Cursor's `stop` hook records new scripts and edited files (Cursor transcripts carry no tool results, so failures are not captured from Cursor).
- Setup detects Cursor's macOS app under its newer name, Grok Build.app.
- Antigravity's MCP entry goes to `~/.gemini/config/mcp_config.json`, the file the Antigravity 2.x app and the `agy` CLI read. The old `~/.gemini/antigravity/` path is no longer read by either.
- An empty MCP config file (Antigravity creates one) is filled in, not refused as invalid JSON.
- Antigravity session capture ignores file writes that a hook denied or that failed, so they no longer show up as new scripts.
- MCP entries for a development checkout use the stable `node` link on PATH (for example `/opt/homebrew/bin/node`) when it is the same binary, so a Homebrew Node upgrade no longer breaks them.
- `mnema ai status --help` and the docs list the current reviewer and embeddings order.
- The concurrency test uses the offline embedder for its auto-review step and accepts a candidate that auto-review already merged, so it no longer depends on which local model servers the machine runs or on worker timing.
- `mnema hooks status` and `mnema setup --status` (plus the interactive app picker) now detect user-level hooks for Claude Code, Codex, Cursor, and Antigravity, reporting `installed (user-level)` and `connected (user-level)` when no project-level hooks or project MCP entry are present while keeping project-level `installed` and uninstall planning unchanged.
- `mnema ai status` no longer prints the false warning `(no auto_review section: hooks do not trigger auto-review)` when `policy.yaml` omits `auto_review`; it now reports `(using defaults; no auto_review section)`.
