---
title: Installation (macOS, Windows, Linux)
description: Set up Mnema with one guided command, or with flags for scripts, on macOS, Windows and Linux.
sidebar_position: 1
---

# Installing Mnema

You need Node.js 22.5 or newer (`node --version`) and Git. Mnema has no other dependencies.

## 1. Run the setup wizard

From your repository:

```bash
npx mnema setup
```

The wizard finds the AI apps on your machine, asks which to connect, and offers to turn on hooks, the MCP server (optional for apps with hooks), Git hooks and nightly upkeep. It also asks which AI to use for review and search (the default is automatic) and shows a summary before changing anything. If the repository has no `.mnema/` folder yet, it offers to create one. `npx mnema init` creates the project memory and, when you are at a terminal (outside CI), carries on into the wizard; with `--yes` it applies the detected defaults instead, and otherwise it only prints a hint to run `mnema setup`.

Re-run `npx mnema setup` whenever you want to change something. It shows what is connected now, only edits Mnema's own entries, and keeps your other settings.

To install the commands permanently instead of using `npx`:

```bash
npm install -g mnema
mnema setup
```

A global install puts `mnema` and `mnema-mcp` on your `PATH`. You can also install from GitHub: `npm install -g github:AlphaArtrem/mnema`.

## 2. Non-interactive setup

For scripts, CI and quick installs:

```bash
npx mnema setup --yes                                  # detected apps, default options
npx mnema setup --apps claude-code,cursor              # connect exactly these apps
npx mnema setup --status                               # report only; changes nothing
npx mnema setup --yes --dry-run                        # show the plan; changes nothing
```

| Flag | Meaning |
| --- | --- |
| `--yes` | Accept detected defaults, or keep the current state on a re-run. |
| `--apps a,b` | Apps to connect: `claude-code`, `claude-desktop`, `codex`, `chatgpt-desktop`, `gemini-cli`, `antigravity`, `cursor`, `vscode`. |
| `--mcp-scope user\|project` | Where MCP entries go: `user` (default, all projects; the server finds the project from the app) or `project` (this project only). Apps with a single user-level config (Claude Desktop, Antigravity) always use it. `--scope` controls hooks only. |
| `--mcp` | Also add the MCP server for apps that have hooks (Claude Code, Codex CLI / IDE extension, Antigravity, Cursor). Without it they get memory through hooks and the `mnema` CLI; Claude Desktop, ChatGPT desktop (its chats do not run project hooks), VS Code and Gemini CLI always get MCP. An existing MCP entry is kept on re-run. Cannot be combined with `--no-mcp`. |
| `--no-hooks` / `--no-mcp` / `--no-git` | Skip app hooks, the MCP server entry, or Git hooks and the merge driver. Git hooks are otherwise installed on every run where they are missing. |
| `--schedule` | Also install the global nightly upkeep job (off by default). |
| `--ai <provider>` | AI reviewer: `auto` (default), `claude-cli`, `codex-cli`, `agy-cli`, `lmstudio`, `ollama`, `openai`, `anthropic` or `none`. See [Which AI It Uses](./ai-providers.mdx). |
| `--embeddings <provider>` | Search provider; default `auto`. |
| `--scope project\|user` | Write into the repository (default) or into your home directory for all projects. |
| `--dry-run`, `--json` | Preview only, or machine-readable output. |

The older form `mnema setup claude`, `mnema setup codex` and so on still works.

## 3. Set up one app by hand

Each page lists what setup writes and how to remove it:

- [Claude Code](./harnesses/claude-code.md)
- [Codex CLI](./harnesses/codex.md)
- [Cursor](./harnesses/cursor.md)
- [Antigravity](./harnesses/antigravity.md)
- [Claude Desktop, ChatGPT/Codex desktop, Gemini CLI, VS Code and any MCP client](./harnesses/other-apps.md)

## Platform notes

**macOS.** Works in `zsh` and `bash`. Optional API keys can go in the login Keychain with `mnema ai set-key <ENV_VAR>`.

**Linux.** Global nightly upkeep uses a `systemd` user timer (`mnema-upkeep`) when available, otherwise a `crontab` line (`# mnema-upkeep`).

**Windows.** Setup works natively. Codex hooks include a PowerShell command, and Cursor and Antigravity hooks use cross-platform wrappers. Claude Code runs its hooks through Git Bash, so install Git for Windows (or use WSL). Global nightly upkeep uses Windows Task Scheduler (`Mnema Upkeep` via `schtasks`).

## Next steps

- Follow the [Quickstart](./quickstart.mdx) to record and review your first memory.
- See [Which AI It Uses](./ai-providers.mdx) to check or change the AI.
