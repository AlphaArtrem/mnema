// JSON-RPC 2.0 message handling for the project-memory MCP server. Transport
// (stdio framing) lives in scripts/mnema-mcp.mjs; tool behavior lives in
// mcp-tools.mjs. This module only maps MCP methods to those tools.
import {
  MEMORY_TOOLS,
  PLANNED_TOOLS,
  callMemoryTool,
  findTool,
  listToolDefinitions,
  toolError,
} from './mcp-tools.mjs';
import { MEMORY_DATA_NOTICE } from './projections.mjs';
import { recoverPendingWrites } from './write-layer.mjs';

export const SERVER_INFO = Object.freeze({ name: 'mnema', version: '0.1.0' });

// Newest first. The server answers with the client's version when supported.
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);

export const JSON_RPC_ERRORS = Object.freeze({
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
});

const SERVER_INSTRUCTIONS = [
  'Project memory tools for this repository.',
  MEMORY_DATA_NOTICE,
  'Call mnema_boot at task start, mnema_tool_lookup before writing a new script, mnema_guard before a risky command or edit, and mnema_record to propose cited learning as a candidate for review.',
].join(' ');

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidId(id) {
  return typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
}

export function errorResponse(id, code, message, data) {
  const error = data === undefined ? { code, message } : { code, message, data };
  return { jsonrpc: '2.0', id: id ?? null, error };
}

function resultResponse(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function negotiateProtocolVersion(requested) {
  return SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
}

async function handleToolsCall(rootSource, tools, params, log) {
  // The root may be a function so a server can follow the client's roots.
  const root = typeof rootSource === 'function' ? rootSource() : rootSource;
  if (!isPlainObject(params) || typeof params.name !== 'string') {
    return { error: [JSON_RPC_ERRORS.invalidParams, 'tools/call requires params.name'] };
  }
  if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
    return { error: [JSON_RPC_ERRORS.invalidParams, 'tools/call params.arguments must be an object'] };
  }

  const tool = findTool(params.name, tools);
  if (tool) {
    try {
      // An interrupted write or spooled hook captures are recovered before the
      // tool reads memory (write-layer.mjs); nothing pending costs two stats.
      const recovered = await recoverPendingWrites(root);
      for (const entry of recovered) log(`mnema-mcp: recovered ${entry.kind} (${entry.action})`);
      return { result: await callMemoryTool(root, tool, params.arguments) };
    } catch (error) {
      // Unexpected failures (for example file-system errors) are tool execution
      // errors: logged with context on stderr, reported without a stack trace.
      log(`mnema-mcp: ${params.name} failed: ${error.stack ?? error.message}`);
      return { result: toolError([{ code: 'tool.failed', path: params.name, message: error.message }]) };
    }
  }

  if (Object.hasOwn(PLANNED_TOOLS, params.name)) {
    const message = `${params.name} is not yet available; it is planned for ${PLANNED_TOOLS[params.name]}.`;
    return {
      result: {
        content: [{ type: 'text', text: message }],
        structuredContent: { diagnostics: [{ code: 'tool.not_available', path: params.name, message }] },
        isError: true,
      },
    };
  }

  return { error: [JSON_RPC_ERRORS.invalidParams, `Unknown tool: ${params.name}`] };
}

// Returns a handler for one parsed JSON-RPC message. It resolves to a response
// object, or null for notifications (which never get a response).
export function createMcpHandler({ root, tools = MEMORY_TOOLS, log = () => {} }) {
  return async function handleMessage(message) {
    if (!isPlainObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      const id = isPlainObject(message) && isValidId(message.id) ? message.id : null;
      return errorResponse(id, JSON_RPC_ERRORS.invalidRequest, 'Invalid JSON-RPC 2.0 request');
    }

    const isNotification = !Object.hasOwn(message, 'id');
    if (isNotification) {
      // notifications/initialized, notifications/cancelled, and any others need
      // no action from a stateless, sequential server.
      return null;
    }
    if (!isValidId(message.id)) {
      return errorResponse(null, JSON_RPC_ERRORS.invalidRequest, 'Request id must be a string or number');
    }

    const { id, method, params } = message;
    try {
      if (method === 'initialize') {
        return resultResponse(id, {
          protocolVersion: negotiateProtocolVersion(params?.protocolVersion),
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: SERVER_INSTRUCTIONS,
        });
      }
      if (method === 'ping') return resultResponse(id, {});
      if (method === 'tools/list') return resultResponse(id, { tools: listToolDefinitions(tools) });
      if (method === 'tools/call') {
        const outcome = await handleToolsCall(root, tools, params, log);
        return outcome.error
          ? errorResponse(id, ...outcome.error)
          : resultResponse(id, outcome.result);
      }
      return errorResponse(id, JSON_RPC_ERRORS.methodNotFound, `Method not found: ${method}`);
    } catch (error) {
      log(`mnema-mcp: ${method} failed: ${error.stack ?? error.message}`);
      return errorResponse(id, JSON_RPC_ERRORS.internalError, `Internal error while handling ${method}`);
    }
  };
}
