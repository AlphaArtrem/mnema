---
title: GitHub Copilot
description: What mnema setup writes for GitHub Copilot CLI and VS Code Copilot hooks, and how to remove it.
sidebar_position: 4
---

# GitHub Copilot

```bash
npx mnema setup --apps copilot
```

## What setup writes

| File | What |
| --- | --- |
| `.github/hooks/aw-hooks.json` (project) or `~/.copilot/hooks/aw-hooks.json` (`--scope user`) | Mnema's hooks (for both `bash` and `powershell`). |

The hooks:

- `sessionStart`: adds the boot card (and initializes project memory automatically in git repos when user-level hooks are active).
- `userPromptSubmitted`: checks prompt context, docs access requests, and context-window watchdogs.
- `preToolUse`: runs the guard and docs-access check, answering Copilot CLI (`permissionDecision` / `additionalContext`) or VS Code (`hookSpecificOutput`) with `deny` (blocked command or retired script) or `ask` (needs a person).
- `postToolUse`: records human-doc edit intents when a tool edits a human doc.
- `agentStop` / `sessionEnd`: captures repeated shell failures and new scripts from the session transcript (`events.jsonl`).

Hooks fail open: if Mnema is not installed or errors, Copilot receives `{}` and exits 0 (permissions are never auto-approved).

## Remove it

Re-run `mnema setup`, deselect GitHub Copilot CLI and confirm. Or run `mnema hooks uninstall --targets copilot` (or `--user --targets copilot`). Your other hook entries stay.
