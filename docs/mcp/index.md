---
title: Connect Any App via MCP
description: Connect Windsurf, VS Code Copilot, Zed, Cline, Roo Code, Continue, Claude Desktop, or any stdio MCP client to Mnema.
sidebar_position: 5
---

# Connecting Unsupported Apps via MCP

Even if your editor or agent framework does not have native lifecycle hooks yet, **any tool that supports the Model Context Protocol (MCP)** over standard input/output (`stdio`) can connect directly to Mnema via `mnema-mcp`.

`mnema-mcp` is a standalone, zero-dependency Node.js stdio JSON-RPC 2.0 server backed by the exact same `.mnema/` records file, policy engine, redaction filter, and hybrid search as the CLI.

---

## Standard Connection Command

Initialize your repository once:

```bash
cd /path/to/your-project
mnema init
```

Then configure your MCP client with **either** a global install or zero-install `npx`:

```json
{
  "mcpServers": {
    "mnema": {
      "command": "mnema-mcp",
      "args": ["--root", "/path/to/your-project"]
    }
  }
}
```

Using `npx` without installing globally:

```json
{
  "mcpServers": {
    "mnema": {
      "command": "npx",
      "args": ["-y", "--package=mnema", "mnema-mcp", "--root", "/path/to/your-project"]
    }
  }
}
```

:::tip[Project-Relative Roots]
If your MCP client starts `mnema-mcp` with the workspace folder as its working directory (`cwd`), you can omit `--root`—`mnema-mcp` uses `MNEMA_ROOT` or `process.cwd()` automatically. Pass `--root /abs/path` when using a global/desktop config shared across workspaces.
:::

---

## Copy-Paste Configs for Popular Apps

### Windsurf (`~/.codeium/windsurf/mcp_config.json`)

```json
{
  "mcpServers": {
    "mnema": {
      "command": "npx",
      "args": ["-y", "--package=mnema", "mnema-mcp", "--root", "/path/to/your-project"]
    }
  }
}
```

### VS Code / GitHub Copilot (`.vscode/mcp.json`)

VS Code supports `${workspaceFolder}` natively inside workspace MCP definitions:

```json
{
  "servers": {
    "mnema": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "--package=mnema", "mnema-mcp", "--root", "${workspaceFolder}"]
    }
  }
}
```

### Zed (`~/.config/zed/settings.json` or `.zed/settings.json`)

```json
{
  "context_servers": {
    "mnema": {
      "command": {
        "path": "npx",
        "args": ["-y", "--package=mnema", "mnema-mcp", "--root", "/path/to/your-project"]
      }
    }
  }
}
```

### Cline / Roo Code (`cline_mcp_settings.json`)

```json
{
  "mcpServers": {
    "mnema": {
      "command": "npx",
      "args": ["-y", "--package=mnema", "mnema-mcp", "--root", "/path/to/your-project"],
      "disabled": false
    }
  }
}
```

### Continue (`.continue/config.yaml`)

```yaml
mcpServers:
  - name: mnema
    command: npx
    args:
      - "-y"
      - "--package=mnema"
      - mnema-mcp
      - "--root"
      - "/path/to/your-project"
```

### Claude Desktop (`claude_desktop_config.json`)

- **macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows:** `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "mnema": {
      "command": "mnema-mcp",
      "args": ["--root", "/path/to/your-project"]
    }
  }
}
```

---

## Exposed MCP Tools

Once connected, your agent receives strict JSON-schema tools backed by `lib/memory/mcp-tools.mjs`:

| Tool | Purpose | Read/Write |
| :--- | :--- | :--- |
| `mnema_boot` | Retrieve the budgeted start card for a session or `--task` | Read |
| `mnema_search` | Hybrid lexical + FTS5 (+ optional embeddings/rerank) memory lookup | Read |
| `mnema_tool_lookup` | Find canonical repo scripts & warnings about retired tools | Read |
| `mnema_guard` | Pre-action safety check before running commands or touching paths | Read |
| `mnema_record` | Submit a new candidate memory (`decision`, `trap`, `invariant`, etc.) to inbox | Write (inbox) |
| `mnema_review` | Accept, reject, supersede, merge, or edit candidates (with evidence verification) | Write (records file) |
| `mnema_session_close` | Capture session decisions, learnings, failures, and open questions cleanly | Write (inbox) |
| `mnema_docs_drift` | Detect stale or contradicted claims in human docs vs. accepted memory | Read |
| `mnema_freshness_status` | Inspect evidence freshness and items needing recheck | Read |
| `mnema_review_digest` | Summarize queued/escalated items awaiting human review | Read |
| `mnema_review_auto_preview` | Preview dry-run auto-review verdicts without writing | Read |
| `mnema_report` | Generate structured health and coverage metrics | Read |
| `mnema_thread_list` | List cross-app work threads (open ones, or all with `all: true`) | Read |
| `mnema_resume` | List resumable work threads, or give a short brief of one thread | Read |
| `mnema_thread_show` | Show one work thread and its latest events | Read |
| `mnema_thread_new` | Start a work thread, optionally tied to a git branch | Write (thread journal) |
| `mnema_thread_note` | Append a note to a work thread | Write (thread journal) |
| `mnema_status` | Check memory initialization, store path, git state and record counts | Read |
| `mnema_bootstrap_repo` | Turn a non-git folder into a git repo with memory, or record that memory was declined | Write (new repo or decline marker) |

See [MCP Tool Reference](../memory-mcp-tools.md) and [Project Memory MCP Details](../project-memory-mcp.md) for every field schema.

---

## Recommended Workspace Rule for Hookless Apps

In apps without native `SessionStart`, `PreToolUse`, or `Stop` hooks (such as Windsurf, VS Code Copilot, Zed, or Cline), add these five lines to the app's custom rules (`.windsurfrules`, `.github/copilot-instructions.md`, `.clinerules`, or system prompt) so the model calls Mnema reliably:

```markdown
## Project Memory (Mnema MCP)
1. Call `mnema_boot` at the start of every task and verify cited facts in the codebase before trusting them.
2. Call `mnema_search` before reading docs; call `mnema_tool_lookup` before writing a new script.
3. Call `mnema_guard` before destructive, deployment, database, or previously failed shell commands. Stop if the guard returns `block` or `needs_human`.
4. Call `mnema_record` for non-obvious pitfalls, architectural decisions, or disproved approaches during work.
5. Call `mnema_session_close` before wrapping up to record outcomes cleanly into `.mnema/inbox.jsonl`.
```

For Git safety even in hookless editors, still run `mnema setup git` so `post-commit` freshness verification and the `mnema-ledger` Git merge driver run automatically.
