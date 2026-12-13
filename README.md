# Mnema

**Mnema gives your AI coding agents a shared, checked memory of your project that lives in Git, so every session, tool and teammate starts with what was already learned.**

## Quick start

```bash
npx mnema setup          # guided setup: detects your apps and asks a few questions
npx mnema setup --yes    # no questions: accept the detected defaults
# Re-run `npx mnema setup` any time to change what is connected.
```

Needs Node.js 22.5 or newer and Git. No API key and no other dependencies.

Live docs: <https://alphaartrem.github.io/mnema/> | Visual walkthrough: <https://alphaartrem.github.io/mnema/walkthrough.html>

## Supported apps

`mnema setup` finds the apps you have and connects each one the way it supports.

| App | How Mnema reaches it | Instructions |
| :--- | :--- | :---: |
| Claude Code (CLI) | Hooks + `mnema` CLI (automatic); MCP optional (`--mcp`) | `CLAUDE.md` |
| Codex CLI / IDE extension | Hooks + `mnema` CLI (automatic); MCP optional; approve the hooks once via `/hooks` | `AGENTS.md` |
| Antigravity (CLI and desktop) | Hooks + `mnema` CLI (automatic); MCP optional | `.agents/rules` |
| Cursor (also Grok Build) | Hooks + `mnema` CLI (automatic); MCP optional | Cursor rule |
| Claude Desktop | MCP only | - |
| ChatGPT desktop | MCP only (global); its chats do not run project hooks | - |
| Gemini CLI | MCP only | - |
| VS Code / GitHub Copilot | MCP only | Copilot instructions |
| Any stdio MCP client | MCP only | - |

Apps with hooks get memory automatically; add MCP with `mnema setup --mcp`. MCP is set up for all your projects by default (`--mcp-scope project` for this project only). Codex asks you to approve new hooks once (`/hooks`).

Details and the exact files written: [Supported apps](docs/harnesses/index.md).

## What you get

- **A boot card at session start**: stage, handoff notes, traps and decisions, in about 20 lines.
- **A guard before risky actions**: it warns, or blocks, when a command or edit hits a known trap or a retired script.
- **Memory that survives context compaction**: experiments and measurements are saved before the chat is summarized.
- **Facts that cite their evidence**: each fact points at file lines and a quote, and is rechecked after commits, so stale notes are flagged.
- **One memory in Git, shared across tools**: concurrent branch edits merge cleanly.
- **AI review and meaning-based search, on by default**: setup picks the best AI already on your machine (a signed-in agent CLI or a local model) and falls back to built-in checks when none is reachable. See [Which AI it uses](docs/ai-providers.mdx).

In our tests, an agent recalled 92.5% of earlier facts after five context compactions, against 36.2% without Mnema. On a 35-question retrieval test it put the right answer in the top five results 31 times (88.6%) and never returned a stale answer first. The guard checks a command in about 0.1 seconds. Method and numbers: [benchmark report](docs/design/adoption-benchmark-report.md).

## FAQ

**Does it need an API key?** No. AI features use a signed-in Claude Code or Codex CLI, or a local model (LM Studio, Ollama), if you have one. You can also pick the Antigravity CLI, or point it at an API.

**Does it work offline?** Yes. Without an AI it falls back to local checks and a built-in offline search.

**Where is my data stored?** In a `.mnema/` folder inside your repository. Setup writes only small config entries for the apps you pick, and your own settings are kept.

**How do I change settings?** Run `npx mnema setup` again. It shows the current state and lets you change it. `npx mnema setup --status` only reports.

**How do I remove it?** Run `npx mnema setup`, untick the apps you want to disconnect and confirm; their hooks and MCP entries are removed and your other settings stay. To remove everything, also run `mnema schedule uninstall` and delete `.mnema/`. [Per-app steps](docs/harnesses/index.md).

## More

- [Installation](docs/installation.md), [Quickstart](docs/quickstart.mdx), [Which AI it uses](docs/ai-providers.mdx)
- [Hooks and the guard](docs/hooks-and-guard.md), [Troubleshooting](docs/troubleshooting.md), [Command reference](docs/memory-cli.md)
- Run the tests: `npm test`

## License

Free to view, install and use as-is for personal or internal use. Modifying, repackaging, redistributing or selling needs written permission from the author. See [LICENSE](./LICENSE).
