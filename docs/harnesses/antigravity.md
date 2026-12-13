---
title: Antigravity
description: What mnema setup writes for Antigravity (CLI and desktop), and how to remove it.
sidebar_position: 4
---

# Antigravity

Covers the Antigravity desktop app and its `agy` command-line tool.

```bash
npx mnema setup --apps antigravity
```

## What setup writes

| File | What |
| --- | --- |
| `.agents/hooks.json` (project) or `~/.gemini/config/hooks.json` (`--scope user`; respects `GEMINI_CONFIG_DIR`) | Mnema's hooks under a `mnema` key, next to any other hook bundles. |
| `~/.gemini/config/mcp_config.json` | Only with `--mcp` (or an existing entry): the `mnema` MCP server, read by both the app and `agy`. Antigravity has one config file for all projects (so `--mcp-scope project` falls back to it), so the entry carries `--root <project>` and the full path to `node`. Setup keeps an entry that points at another project unless you pick Antigravity to repoint it. An empty file (Antigravity creates one) is filled in. Older Antigravity builds used `~/.gemini/antigravity/mcp_config.json`; Antigravity moves it to the new path itself. |

The hooks:

- `SessionStart`: adds the boot card.
- `PreInvocation`: on turn 0 (`invocationNum === 0`), watches for reads of docs you did not ask for and runs the context watchdog; later tool-loop invocations emit `{}`.
- `PreToolUse` (`run_command`, `edit_file`, `write_file`, `read_file`): runs the guard.
- `PostInvocation`: delivers non-blocking guard notes.
- `Stop`: captures session outcomes, scripts and repeated failures.

`agy` runs the same project hooks and MCP server as the app; check with `agy mcp list`.

User-level hooks refuse symlinks and other unsafe files, and ignore untrusted environment overrides.

## Remove it

Re-run `mnema setup`, deselect Antigravity and confirm. Or run `mnema hooks uninstall --targets antigravity` and delete the `mnema` entry from `mcp_config.json`.

## AI review through `agy`

Mnema can also use the `agy` CLI as an AI reviewer, but only when you pick it (`mnema setup --ai agy-cli`, or choose it in the setup menu); `auto` never picks it, because `agy` cannot be run with its tools switched off. It needs one interactive `agy` sign-in first. See [Which AI It Uses](../ai-providers.mdx).
