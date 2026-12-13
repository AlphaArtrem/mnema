---
title: Claude Code
description: What mnema setup writes for Claude Code, and how to remove it.
sidebar_position: 1
---

# Claude Code

```bash
npx mnema setup --apps claude-code
```

Or choose Claude Code in the wizard. Claude Desktop is covered in [Other apps](./other-apps.md#claude-desktop).

## What setup writes

| File | What |
| --- | --- |
| `.claude/settings.json` (project) or `~/.claude/settings.json` (`--scope user`) | Mnema's hooks, merged with your own settings. |
| `.mcp.json` (project) | Only with `--mcp` (or an existing entry): the `mnema` MCP server entry. Hooks and the `mnema` CLI cover memory without it. With the default global scope Mnema does not edit `~/.claude.json`; it prints the `claude mcp add --scope user` command, and `--mcp-scope project` writes `.mcp.json`. |

The hooks:

- `SessionStart` (startup, resume, clear, compact): adds the boot card plus current stage and handoff.
- `UserPromptSubmit`: notices reads of docs you did not ask for and points the agent at memory first.
- `PreToolUse` (`Bash`, `Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `Read`, `Grep`, `Glob`): runs the guard before the action.
- `Stop` and `SessionEnd`: capture newly run scripts and repeated shell failures.
- `PreCompact`: saves unrecorded session state and lists what is not yet in memory, so exact numbers survive the summary.
- `SubagentStart`: gives subagents a compact project card.

For the user scope, Mnema does not edit `~/.claude.json`. Setup prints the command instead:

```bash
claude mcp add --scope user mnema -- npx -y --package=mnema mnema-mcp
```

The global entry has no `--root`: the server uses the project Claude Code is started in.

## Remove it

Re-run `mnema setup`, deselect Claude Code and confirm. Or:

```bash
mnema hooks uninstall --targets claude
```

Then delete the `mnema` entry from `.mcp.json`. Only Mnema's entries are removed.

## Windows

Claude Code runs command hooks through Git Bash. Install Git for Windows and Node.js 22.5 or newer and put both on your `PATH`.
