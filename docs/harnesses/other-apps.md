---
title: Other apps and MCP clients
description: Connect Claude Desktop, ChatGPT/Codex desktop, Gemini CLI, VS Code with Copilot, or any stdio MCP client to Mnema.
sidebar_position: 5
---

# Other apps and MCP clients

These apps have no Mnema hooks and connect only through the MCP server, which setup adds by default. The MCP server is `mnema-mcp`, which lets the agent call tools such as `mnema_boot`, `mnema_search`, `mnema_guard`, `mnema_record` and `mnema_review`. Run `npx mnema setup` and pick them, or `npx mnema setup --apps claude-desktop,codex,chatgpt-desktop,gemini-cli,vscode`.

Setup writes this server entry (`command` plus `args`):

- from an `npx` run: `npx -y --package=mnema mnema-mcp --root <project>`
- with a global install: `mnema-mcp --root <project>`
- on Windows, the entry runs `node.exe` (found on your PATH) with the script directly, and for an `npx` install runs npm's `npx-cli.js` with that node. No shell is involved, so project folders with spaces, `&` or `%` work.
- project files and desktop apps (Claude Desktop, Antigravity) carry `--root <project>`. Global files (`~/.codex/config.toml`, `~/.gemini/settings.json`) leave `--root` out: they serve every project, and the server uses the client's MCP roots (the first holding `.mnema/`), else the folder the tool is started in. VS Code's user file uses `--root ${workspaceFolder}`.
- MCP is global by default; `--mcp-scope project` writes project files instead (desktop apps fall back to their one user file).
- desktop apps (Claude Desktop, Antigravity) start servers with a minimal PATH, so their entry uses the full path to `node` (found on your PATH) and to the Mnema script. For an `npx` install it uses the full path to `npx` and sets a safe `PATH`.

Setup refuses a config file that is not valid JSON instead of overwriting it, and backs up each user-level file once as `<file>.mnema-backup`.

## Claude Desktop

Writes `mcpServers.mnema` in:

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`
- Linux: `~/.config/Claude/claude_desktop_config.json`

There is one file for the whole app, so the entry points at one project with `--root`. If the entry already points at a different project, `mnema setup --yes` keeps it and says so; pick the app in the wizard (or run `mnema setup --apps claude-desktop`) to repoint it here. Restart Claude Desktop afterwards.

## ChatGPT / Codex desktop

The Codex desktop app (inside ChatGPT) reads `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`), the same file as the Codex CLI. Setup writes one managed `[mcp_servers.mnema]` block between `# >>> mnema mcp (managed by mnema setup)` and `# <<< mnema mcp`. ChatGPT desktop is MCP only (global): its chats do not run project hooks (`SessionStart` and `Stop` never fired in live tests), so it gets no hooks. For hooks use the Codex CLI or IDE extension (`--apps codex`); see [Codex CLI](./codex.md).

## Gemini CLI

Writes `mcpServers.mnema` in `.gemini/settings.json` (project) or `~/.gemini/settings.json` (the user file is the default; `--mcp-scope project` writes the project one).

## VS Code and GitHub Copilot

Writes the VS Code user file by default (`~/Library/Application Support/Code/User/mcp.json` on macOS, `%APPDATA%\Code\User\mcp.json` on Windows, `~/.config/Code/User/mcp.json` on Linux) with `--root ${workspaceFolder}`, or `.vscode/mcp.json` with `--mcp-scope project`:

```json
{
  "servers": {
    "mnema": { "type": "stdio", "command": "npx", "args": ["-y", "--package=mnema", "mnema-mcp", "--root", "/path/to/project"] }
  }
}
```

It also adds a managed block to `.github/copilot-instructions.md` that points Copilot at `AGENTS.md` and the Mnema boot card.

## Any other MCP client

Any client that launches stdio MCP servers (Windsurf, Zed, Cline, Continue, Roo Code and others) can use the same entry. Add it to that client's MCP config, usually under `mcpServers`:

```json
{
  "mcpServers": {
    "mnema": {
      "command": "npx",
      "args": ["-y", "--package=mnema", "mnema-mcp", "--root", "/path/to/project"]
    }
  }
}
```

With a global install, use `"command": "mnema-mcp"` and `"args": ["--root", "/path/to/project"]`. More in [Connect Any App via MCP](../mcp/index.md).

## Remove it

Re-run `mnema setup`, deselect the app and confirm. Or delete the `mnema` entry (and the `.github/copilot-instructions.md` block, if you use Copilot) by hand. Only Mnema's entries are touched; other servers stay.
