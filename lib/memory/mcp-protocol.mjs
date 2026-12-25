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
  // MCP: resources/read for a uri the server does not serve.
  resourceNotFound: -32002,
});

const SERVER_INSTRUCTIONS = [
  'Project memory tools for this repository.',
  MEMORY_DATA_NOTICE,
  'Call mnema_boot at task start when no session card is in your context, mnema_tool_lookup before writing a new script, and mnema_guard before a risky command or edit. mnema_record accepts a cited fact at once and may replace the current one; pass candidate: true to queue a claim you have not verified.',
].join(' ');

// A server started with a fixed root (Antigravity and Claude Desktop keep one
// entry for every project) says which project it serves: its client may have
// another one open.
function serverInstructions(rootSource, rootOrigin) {
  if (!['flag', 'env'].includes(currentOrigin(rootOrigin))) return SERVER_INSTRUCTIONS;
  const root = typeof rootSource === 'function' ? rootSource() : rootSource;
  return `${SERVER_INSTRUCTIONS} This server is bound to the project at ${root}; do not use it for work in another project.`;
}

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

async function handleToolsCall(rootSource, tools, params, log, rootOrigin) {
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
      const result = await callMemoryTool(root, tool, params.arguments, {
        rootOrigin: currentOrigin(rootOrigin),
        // An interrupted write or spooled hook captures are recovered before the
        // tool reads memory (write-layer.mjs); nothing pending costs two stats.
        beforeCall: async (storeRoot) => {
          for (const entry of await recoverPendingWrites(storeRoot)) log(`mnema-mcp: recovered ${entry.kind} (${entry.action})`);
        },
      });
      // SEP-1865: a tool may name its UI resource in _meta; pass it through
      // unless the handler already set its own.
      return { result: tool._meta && result?._meta === undefined ? { ...result, _meta: tool._meta } : result };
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

// rootOrigin (how the root was chosen: 'flag' | 'env' | 'client' | 'cwd') may
// be a function because the client can change roots mid-session. Fail closed:
// anything unknown is treated as 'client'.
function currentOrigin(rootOrigin) {
  const origin = typeof rootOrigin === 'function' ? rootOrigin() : rootOrigin;
  return ['flag', 'env', 'client', 'cwd'].includes(origin) ? origin : 'client';
}

function validateOverlayTool(tool) {
  if (!isPlainObject(tool) || typeof tool.name !== 'string' || tool.name === '') throw new Error('overlay tool needs a name');
  if (typeof tool.handler !== 'function') throw new Error(`overlay tool ${tool.name} needs a handler`);
  if (!isPlainObject(tool.inputSchema) || typeof tool.inputSchema.type !== 'string') throw new Error(`overlay tool ${tool.name} needs an inputSchema`);
}

function validateOverlayResource(resource) {
  if (!isPlainObject(resource) || typeof resource.uri !== 'string' || resource.uri === '') throw new Error('overlay resource needs a uri');
  if (typeof resource.name !== 'string' || typeof resource.mimeType !== 'string') throw new Error(`overlay resource ${resource.uri} needs name and mimeType`);
  if (typeof resource.read !== 'function' && typeof resource.text !== 'string') throw new Error(`overlay resource ${resource.uri} needs read() or text`);
}

function resourceDescriptor({ uri, name, title, description, mimeType, _meta }) {
  return {
    uri,
    name,
    ...(title === undefined ? {} : { title }),
    ...(description === undefined ? {} : { description }),
    mimeType,
    ...(isPlainObject(_meta) ? { _meta } : {}),
  };
}

// Returns a handler for one parsed JSON-RPC message. It resolves to a response
// object, or null for notifications (which never get a response).
//
// The handler also carries registerOverlay({ tools, resources }) so a host
// (AW2) can add its own tools and SEP-1865 resources. Shape:
//   tool:     { name, description, inputSchema, handler(root, args, ctx), annotations?, _meta? }
//   resource: { uri, name, mimeType, title?, description?, _meta?, read() | text }
//             read() returns a string or { text, _meta? }.
// A name or uri that clashes with anything already registered throws.
export function createMcpHandler({ root, tools = MEMORY_TOOLS, log = () => {}, rootOrigin = 'client' }) {
  const toolList = [...tools];
  const resourceList = [];

  async function handleMessage(message) {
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
          capabilities: {
            tools: { listChanged: false },
            ...(resourceList.length > 0 ? { resources: { listChanged: false } } : {}),
          },
          serverInfo: SERVER_INFO,
          instructions: serverInstructions(root, rootOrigin),
        });
      }
      if (method === 'ping') return resultResponse(id, {});
      if (method === 'tools/list') return resultResponse(id, { tools: listToolDefinitions(toolList) });
      if (method === 'tools/call') {
        const outcome = await handleToolsCall(root, toolList, params, log, rootOrigin);
        return outcome.error
          ? errorResponse(id, ...outcome.error)
          : resultResponse(id, outcome.result);
      }
      if (method === 'resources/list') return resultResponse(id, { resources: resourceList.map(resourceDescriptor) });
      if (method === 'resources/read') {
        // params._meta is accepted and ignored; it is never echoed.
        if (!isPlainObject(params) || typeof params.uri !== 'string') {
          return errorResponse(id, JSON_RPC_ERRORS.invalidParams, 'resources/read requires params.uri');
        }
        const resource = resourceList.find((entry) => entry.uri === params.uri);
        if (!resource) return errorResponse(id, JSON_RPC_ERRORS.resourceNotFound, 'Resource not found');
        const body = typeof resource.read === 'function' ? await resource.read() : resource.text;
        const text = typeof body === 'string' ? body : body?.text;
        if (typeof text !== 'string') throw new Error(`resource ${resource.uri} returned no text`);
        const meta = isPlainObject(body) && isPlainObject(body._meta) ? body._meta : resource._meta;
        return resultResponse(id, {
          contents: [{ uri: resource.uri, mimeType: resource.mimeType, text, ...(isPlainObject(meta) ? { _meta: meta } : {}) }],
        });
      }
      return errorResponse(id, JSON_RPC_ERRORS.methodNotFound, `Method not found: ${method}`);
    } catch (error) {
      log(`mnema-mcp: ${method} failed: ${error.stack ?? error.message}`);
      return errorResponse(id, JSON_RPC_ERRORS.internalError, `Internal error while handling ${method}`);
    }
  }

  // Validates everything first so a failed registration changes nothing.
  handleMessage.registerOverlay = ({ tools: extraTools = [], resources = [] } = {}) => {
    const names = new Set(toolList.map((tool) => tool.name));
    for (const tool of extraTools) {
      validateOverlayTool(tool);
      if (names.has(tool.name) || Object.hasOwn(PLANNED_TOOLS, tool.name)) throw new Error(`overlay tool name clashes with an existing tool: ${tool.name}`);
      names.add(tool.name);
    }
    const uris = new Set(resourceList.map((resource) => resource.uri));
    for (const resource of resources) {
      validateOverlayResource(resource);
      if (uris.has(resource.uri)) throw new Error(`overlay resource uri clashes with an existing resource: ${resource.uri}`);
      uris.add(resource.uri);
    }
    toolList.push(...extraTools);
    resourceList.push(...resources);
  };
  return handleMessage;
}
