#!/usr/bin/env node
// Local stdio MCP server for project memory.
//
// Transport: newline-delimited JSON-RPC 2.0 on stdin/stdout. stdout carries only
// protocol messages; diagnostics go to stderr. Messages are handled one at a
// time, in order, so review writes never interleave.
//
// Project root: `--root <dir>`, else MNEMA_ROOT, else the working directory.
// With none of those, a client that declares the MCP `roots` capability is asked
// for its roots (and again on roots/list_changed): the first root holding
// `.mnema/` wins, else a working directory holding `.mnema/`, else the first
// file:// root, else the working directory.
// No tool argument can change the root.
import { startMcpServer, usage } from '../lib/memory/mcp-server.mjs';

try {
  await startMcpServer();
} catch (error) {
  process.stderr.write(`${error.message}\n\n${usage()}\n`);
  process.exit(1);
}
