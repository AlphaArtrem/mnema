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
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { memoryPaths } from './store.mjs';
import { resolveStoreSegments } from './layout.mjs';
import { JSON_RPC_ERRORS, createMcpHandler, errorResponse } from './mcp-protocol.mjs';

// A single message larger than this is rejected rather than parsed.
const MAX_MESSAGE_BYTES = 1024 * 1024;
// How much of an oversized message is searched for its request id.
const ID_PREFIX_CHARS = 4096;

// The JSON-RPC id of an oversized message, read from a bounded prefix
// without parsing the message, so the client can match the error to its
// request. Clients write `id` before `params`; an `"id"` key found after
// `"params"` could belong to a tool argument, so it is not trusted. Returns
// null when no safe id is found.
function requestIdFromPrefix(line) {
  const prefix = line.slice(0, ID_PREFIX_CHARS);
  const match = /"id"\s*:\s*("(?:[^"\\]|\\.){0,256}"|-?\d{1,16})\s*[,}]/.exec(prefix);
  if (!match) return null;
  const params = prefix.indexOf('"params"');
  if (params !== -1 && params < match.index) return null;
  try {
    return JSON.parse(match[1]);
  } catch (error) {
    log(`mnema-mcp: unreadable id in an oversized message (${error.message})`);
    return null;
  }
}

export function usage() {
  return [
    'Usage: mnema-mcp [--root <dir>]',
    '',
    'Serves project memory over MCP stdio. The root defaults to MNEMA_ROOT,',
    'then the client\'s workspace roots (when it offers them), then the current directory. Run `mnema init` in the root first.',
  ].join('\n');
}

function parseServerArgs(argv) {
  let root = process.env.MNEMA_ROOT || process.cwd();
  let explicit = Boolean(process.env.MNEMA_ROOT);
  let origin = process.env.MNEMA_ROOT ? 'env' : 'cwd';
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--root') {
      const value = argv[++index];
      if (!value) throw new Error('--root requires a directory');
      root = value;
      explicit = true;
      origin = 'flag';
      continue;
    }
    if (arg === '--help' || arg === '-h') return { help: true };
    throw new Error(`Unknown option: ${arg}`);
  }
  return { root: resolve(root), explicit, origin };
}

function log(message) {
  process.stderr.write(`${message}\n`);
}

async function warnIfUninitialized(root) {
  try {
    await stat(memoryPaths(root).events);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    log(`mnema-mcp: no project memory at ${memoryPaths(root).dir}; tools will report ledger.missing until mnema init runs.`);
  }
}

async function hasMemory(folder) {
  for (const segments of [resolveStoreSegments(folder), ['.mnema']]) {
    try {
      if ((await stat(resolve(folder, ...segments))).isDirectory()) return true;
    } catch {
      // continue
    }
  }
  return false;
}

// Picks the project folder from a roots/list result: the first root holding
// `.mnema/`; else the startup folder when it holds `.mnema/` (a root without
// memory must not displace a cwd that has it); else the first file:// root;
// null when there is no file:// root.
async function pickRoot(roots, fallback) {
  const folders = [];
  for (const entry of Array.isArray(roots) ? roots : []) {
    if (typeof entry?.uri !== 'string' || !entry.uri.startsWith('file://')) continue;
    try {
      folders.push(fileURLToPath(entry.uri));
    } catch (error) {
      log(`mnema-mcp: ignoring unreadable root ${entry.uri} (${error.message})`);
    }
  }
  for (const folder of folders) {
    if (await hasMemory(folder)) return resolve(folder);
  }
  if (folders.length > 0 && fallback && await hasMemory(fallback)) return fallback;
  return folders.length > 0 ? resolve(folders[0]) : null;
}

// Follows the client's roots when the root was not fixed by --root or MNEMA_ROOT.
export function createRootTracker(options, send) {
  // `settling` stays true from the roots/list request until its answer has
  // been applied to `root` (picking a root reads the disk), so a tool call never
  // runs in the gap with the old root.
  const state = { root: options.root, origin: options.origin, clientRoots: false, pending: null, nextId: 1, requestId: null, settling: false };
  const request = () => {
    if (options.explicit || !state.clientRoots) return;
    state.requestId = `mnema-roots-${state.nextId++}`;
    state.settling = true;
    state.pending = new Promise((done) => { state.finish = done; });
    send({ jsonrpc: '2.0', id: state.requestId, method: 'roots/list' });
  };
  return {
    getRoot: () => state.root,
    // How the current root was chosen; a root from the client is untrusted.
    getOrigin: () => state.origin,
    // Looks at a message before the protocol handler; true when it was consumed.
    async observe(message) {
      if (message?.method === 'initialize') state.clientRoots = Boolean(message.params?.capabilities?.roots);
      if (message?.method === 'notifications/initialized' || message?.method === 'notifications/roots/list_changed') request();
      if (message?.method !== undefined || message?.id !== state.requestId || state.requestId === null) return false;
      state.requestId = null;
      try {
        const picked = message.result ? await pickRoot(message.result.roots, options.root) : null;
        if (message.error) log(`mnema-mcp: roots/list failed (${message.error.message}); keeping ${state.root}`);
        state.root = picked ?? options.root;
        state.origin = picked ? 'client' : options.origin;
      } finally {
        state.settling = false;
        state.finish();
      }
      return true;
    },
    // A tool call waits briefly for an in-flight roots answer so it uses the right project.
    async settled() {
      if (!state.settling) return;
      await Promise.race([state.pending, new Promise((done) => setTimeout(done, 2000).unref())]);
    },
    isResponse: (message) => message?.method === undefined && message?.id !== undefined && message.id === state.requestId,
  };
}

async function handleLine(handleMessage, tracker, line, send) {
  if (line.trim() === '') return;
  if (Buffer.byteLength(line, 'utf8') > MAX_MESSAGE_BYTES) {
    send(errorResponse(requestIdFromPrefix(line), JSON_RPC_ERRORS.invalidRequest, `Message exceeds ${MAX_MESSAGE_BYTES} bytes`));
    return;
  }

  let message;
  try {
    message = JSON.parse(line);
  } catch (error) {
    send(errorResponse(null, JSON_RPC_ERRORS.parseError, `Parse error: ${error.message}`));
    return;
  }

  await tracker.observe(message);
  if (message?.method === 'tools/call') await tracker.settled();
  const response = await handleMessage(message);
  if (response) send(response);
}

// Runs the server until input closes. `overlay` adds host tools and resources:
// either { tools, resources } or an async ({ getRoot, getOrigin }) => { tools, resources }.
// It is registered once, before the first message; a registration failure
// throws (like an argument error) rather than serving a half-registered overlay.
// The factory runs at startup: getRoot() then returns the startup root, before
// any client roots arrive, so a tool should call getRoot (or use the handler's
// root argument) when it runs instead of storing the value.
export async function startMcpServer({ argv = process.argv.slice(2), overlay = null, input = process.stdin, output = process.stdout } = {}) {
  const options = parseServerArgs(argv);
  if (options.help) {
    output.write(`${usage()}\n`);
    return;
  }
  const send = (message) => output.write(`${JSON.stringify(message)}\n`);

  await warnIfUninitialized(options.root);
  const tracker = createRootTracker(options, send);
  const handleMessage = createMcpHandler({ root: tracker.getRoot, rootOrigin: tracker.getOrigin, log });
  if (overlay) {
    try {
      const resolved = typeof overlay === 'function'
        ? await overlay({ getRoot: tracker.getRoot, getOrigin: tracker.getOrigin })
        : overlay;
      handleMessage.registerOverlay(resolved);
    } catch (error) {
      // Throw before any input is read, so nothing is served half-registered;
      // the host decides how to exit.
      throw new Error(`mnema-mcp: overlay registration failed: ${error.message}`, { cause: error });
    }
  }
  const lines = createInterface({ input, crlfDelay: Infinity });

  // Serialize handling: each line waits for the previous one to finish. The
  // answer to our own roots/list request skips the queue, so a tool call that
  // is waiting for it cannot block it.
  let queue = Promise.resolve();
  lines.on('line', (line) => {
    if (line.includes('"result"') || line.includes('"error"')) {
      try {
        const message = JSON.parse(line);
        if (tracker.isResponse(message)) {
          tracker.observe(message).catch((error) => log(`mnema-mcp: roots answer failed: ${error.message}`));
          return;
        }
      } catch {
        // not JSON: the queue reports the parse error
      }
    }
    queue = queue
      .then(() => handleLine(handleMessage, tracker, line, send))
      .catch((error) => log(`mnema-mcp: failed to handle message: ${error.stack ?? error.message}`));
  });
  // When stdin closes the process exits on its own once the queue drains and
  // stdout flushes; calling process.exit here could drop buffered responses.
}

