---
title: Supported Apps
description: Which AI coding apps Mnema connects to, what each gets, and what setup writes.
sidebar_position: 0
---

# Supported apps

`mnema setup` detects the apps on your machine and connects them. All of them read the same `.mnema/` memory in your repository, so you can switch tools, or mix tools across a team, without losing context.

Three things can be connected, depending on the app:

- **Hooks** run automatically: they give the agent the boot card at session start, run the guard before commands and edits, and save outcomes when a session ends or the chat is compacted.
- **MCP** (the Model Context Protocol) is a standard way for an app to call tools. Mnema's MCP server, `mnema-mcp`, lets the agent search memory, run the guard, record facts and review notes on demand.
- **Instructions** are a short block in the app's instruction file that tells the agent to use Mnema.

| App | How Mnema reaches it | Instructions | Page |
| :--- | :--- | :--- | :--- |
| Claude Code (CLI) | Hooks + CLI (automatic); MCP optional | `CLAUDE.md` | [Claude Code](./claude-code.md) |
| Claude Desktop | MCP only | - | [Other apps](./other-apps.md#claude-desktop) |
| Codex CLI / IDE extension | Hooks + CLI (automatic); MCP optional; approve hooks once | `AGENTS.md` | [Codex CLI](./codex.md) |
| ChatGPT / Codex desktop | MCP only (global); its chats do not run project hooks, use the Codex CLI or IDE extension for hooks | - | [Other apps](./other-apps.md#chatgpt--codex-desktop) |
| Antigravity (CLI and desktop) | Hooks + CLI (automatic); MCP optional | `.agents/rules` | [Antigravity](./antigravity.md) |
| Cursor (also Grok Build) | Hooks + CLI (automatic); MCP optional | `.cursor/rules/mnema.mdc` | [Cursor](./cursor.md) |
| GitHub Copilot CLI | Hooks + CLI (automatic) | `~/.copilot/copilot-instructions.md` | [GitHub Copilot](./copilot.md) |
| OpenCode | Plugin hooks + CLI (automatic); MCP optional | - | [OpenCode](./opencode.md) |
| VS Code / GitHub Copilot | MCP + Copilot hooks (when `.github/hooks/aw-hooks.json` or user hooks are present) | `.github/copilot-instructions.md` | [Other apps](./other-apps.md#vs-code-and-github-copilot) |
| Any stdio MCP client | MCP only | - | [Other apps](./other-apps.md#any-other-mcp-client) |
| Git | `post-commit` hook, merge driver | - | below |

Apps with hooks reach memory automatically through hooks and the `mnema` command line, so MCP is optional for them: add it with `mnema setup --mcp`. Apps without hooks are MCP-only and get MCP by default. An existing MCP entry is never removed by a re-run.

## MCP scope: all projects or one

`--mcp-scope user|project` picks where MCP entries go (the wizard asks "all projects (global) or this project only?"). The default is **user** (global). `--scope` only controls hooks.

- **Global entries** carry no `--root`. The server finds the project itself: `--root`, then `MNEMA_ROOT`, then the folder the client reports through MCP roots (the first one holding `.mnema/`), then the folder it was started in. VS Code and Cursor user files use `--root ${workspaceFolder}`.
- **Project entries** (`.mcp.json`, `.codex/config.toml`, `.vscode/mcp.json`, `.cursor/mcp.json`) are shared with your team.
- Claude Desktop and Antigravity have only one user-level file, so a project choice falls back to it (pinned to this project with `--root`). Claude Code keeps user-level servers in `~/.claude.json`, which Mnema does not edit: setup prints the `claude mcp add --scope user` command instead.

## Project or user scope (hooks)

- **Project (default).** Hook files go inside the repository, with no machine-specific paths in the hook files, so teammates get Mnema when they clone.
- **User (`--scope user`).** Config goes into your home directory and applies to every project. User hooks only act in repositories that have a `.mnema/` folder.

Desktop apps have a single config file, so they always use the user file and point at one project with `--root`. Setup never silently repoints an entry that names another project; see [Other apps](./other-apps.md#claude-desktop).

## Git hooks

`mnema setup` also installs a `post-commit` hook (imports each commit as a note and rechecks facts that cite changed files) and a merge driver named `mnema-ledger`, wired through `.gitattributes`, so concurrent branch edits to `.mnema/*.jsonl` merge by record ID. Remove the hook with `mnema hooks uninstall --targets git`.

## Removing an app

Re-run `mnema setup`, deselect the app and confirm: only Mnema's own entries are removed and your other settings stay. Each page lists the exact files. Every user-level file is backed up once as `<file>.mnema-backup` before the first change.
