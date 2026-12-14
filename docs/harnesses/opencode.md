---
title: OpenCode
description: What mnema setup writes for OpenCode hooks, and how to remove it.
sidebar_position: 5
---

# OpenCode

```bash
npx mnema setup --apps opencode
```

## What setup writes

| File | What |
| --- | --- |
| `.opencode/plugins/mnema/` (`package.json`, `index.mjs`) (project) or `~/.config/opencode/plugins/mnema/` (`--scope user`; respects `OPENCODE_CONFIG_DIR` / `XDG_CONFIG_HOME`) | Mnema's OpenCode v2.5.1 server plugin (`define({ id, setup })`). Existing `opencode.jsonc` files are never touched, and overwritten user plugin files are backed up as `mnema-<file>.mnema-backup-<stamp>` in `plugins/`. |

The plugin hooks:

- `session.context`: runs `session-start` once per session (and initializes project memory automatically in git repos when user-level hooks are active), caches and re-injects the boot card on each step, drains queued advisory guard notes, and runs `user-prompt-submit` when a new user prompt arrives.
- `tool.execute.before` / `shell.create.before`: runs the guard and docs-access check (`pre-tool-use`), blocking on `deny` or `ask` (or queueing `additionalContext` notes in user mode), and optionally rewrites shell commands through `rtk` when `rtk.json` is enabled.
- `session.compaction`: captures unrecorded outcomes from OpenCode's SQLite transcript (`opencode.db`), adds compaction instructions, and resets cached boot state so the next turn re-boots cleanly.
- `session.idle`: captures repeated shell failures, edited files, and new scripts from `opencode.db`.

Hooks fail open: if Mnema is not installed or errors, OpenCode continues normally.

## Remove it

Re-run `mnema setup`, deselect OpenCode and confirm. Or run `mnema hooks uninstall --targets opencode` (or `--user --targets opencode`). Your `opencode.jsonc` and other plugins stay untouched.
