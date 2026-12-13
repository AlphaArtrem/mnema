---
title: Codex CLI
description: What mnema setup writes for the Codex CLI, and how to remove it.
sidebar_position: 2
---

# Codex CLI

```bash
npx mnema setup --apps codex
```

This page covers the Codex CLI and IDE extension: hooks + CLI (automatic). The ChatGPT desktop app shares the Codex config file but is MCP only (its chats do not run project hooks); see [Other apps](./other-apps.md#chatgpt--codex-desktop).

## What setup writes

| File | What |
| --- | --- |
| `.codex/hooks.json` (project) or `$CODEX_HOME/hooks.json`, default `~/.codex/hooks.json` (`--scope user`) | Mnema's hooks, with a POSIX command and a PowerShell command for Windows. |
| `.codex/config.toml` (project) or `$CODEX_HOME/config.toml`, default `~/.codex/config.toml` | One block between `# >>> mnema mcp (managed by mnema setup)` and `# <<< mnema mcp`, containing `[mcp_servers.mnema]`. Written only with `--mcp` (or when already present). |

If you already have your own `[mcp_servers.mnema]` table, setup leaves it alone and warns.

The hooks:

- `SessionStart` (startup, resume, clear, compact, fork): adds the boot card.
- `UserPromptSubmit`: notices reads of docs you did not ask for.
- `PreToolUse` (`Bash`, `apply_patch`, `Edit`, `Write`, `Read`, `Grep`, `Glob`, `exec_command`, `shell`, `local_shell`): runs the guard.
- `Stop`: captures session outcomes (Codex limits `SessionEnd`).
- `PreCompact`: saves unrecorded state before the chat is compacted.
- `SubagentStart`: gives child agents a small boot card.

:::warning[Approve the hooks once]
Codex does not run new or changed hooks until you approve them. In the Codex CLI or IDE extension, run `/hooks` and approve Mnema's hooks. Setup prints this reminder after it writes the hooks.
:::

MCP is optional: `--mcp` writes it to `~/.codex/config.toml` for all projects (no `--root`; each run uses the folder Codex starts in) or, with `--mcp-scope project`, to `.codex/config.toml`.

## Remove it

Re-run `mnema setup`, deselect Codex and confirm. Or run `mnema hooks uninstall --targets codex` and delete the block between the `mnema mcp` marker lines in `config.toml`.
