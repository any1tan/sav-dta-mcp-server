import { once } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import http from 'node:http';
import { runDatasetTool } from './dataset.mjs';
import { bearerTokenMatches, UserInputError } from './workspace.mjs';

export const SERVER_NAME = 'io.github.any1tan/sav-dta-mcp';
export const SERVER_VERSION = '1.0.0';
const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

const sourceProps = {
  inputPath: { type: 'string', minLength: 1, description: 'Workspace-relative .sav or .dta path.' },
};

export const TOOLS = [
  {
    name: 'inspect_dataset_codebook',
    description: 'Inspect a local SPSS .sav or Stata .dta dictionary, labels, missing rules, observation count, and SHA-256 without returning respondent rows.',
    inputSchema: { type: 'object', properties: sourceProps, required: ['inputPath'], additionalProperties: false },
  },
  {
    name: 'preview_dataset_rows',
    description: 'Preview at most 100 local survey rows (25 by default) with automatic and explicit PII column redaction.',
    inputSchema: {
      type: 'object',
      properties: {
        ...sourceProps,
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum rows to return; defaults to 25.' },
        redactColumns: { type: 'array', items: { type: 'string', maxLength: 128 }, maxItems: 100, description: 'Additional variable names to redact.' },
      },
      required: ['inputPath'],
      additionalProperties: false,
    },
  },
  {
    name: 'diff_survey_waves',
    description: 'Compare two local wave dictionaries for added, removed, or changed variables, labels, formats, and missing-value rules.',
    inputSchema: {
      type: 'object',
      properties: {
        leftPath: { type: 'string', minLength: 1, description: 'Workspace-relative earlier or left wave path.' },
        rightPath: { type: 'string', minLength: 1, description: 'Workspace-relative later or right wave path.' },
      },
      required: ['leftPath', 'rightPath'],
      additionalProperties: false,
    },
  },
  {
    name: 'export_codebook_artifact',
    description: 'Export a PII-safe local codebook as Markdown or CSV inside the configured workspace without overwriting unless requested.',
    inputSchema: {
      type: 'object',
      properties: {
        ...sourceProps,
        outputPath: { type: 'string', minLength: 1, description: 'Workspace-relative output path ending in .md or .csv.' },
        format: { type: 'string', enum: ['md', 'csv'], description: 'Defaults from the output extension.' },
        overwrite: { type: 'boolean', description: 'Defaults to false.' },
      },
      required: ['inputPath', 'outputPath'],
      additionalProperties: false,
    },
  },
];

function plainObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }

function validateArgs(schema, value) {
  if (!plainObject(value)) return 'arguments must be a JSON object';
  for (const key of schema.required || []) if (!Object.hasOwn(value, key)) return `Missing required field: ${key}`;
  for (const [key, fieldValue] of Object.entries(value)) {
    const field = schema.properties?.[key];
    if (!field) {
      if (schema.additionalProperties === false) return `Unexpected field: ${key}`;
      continue;
    }
    if (field.type === 'string') {
      if (typeof fieldValue !== 'string') return `${key} must be a string`;
      if (field.minLength !== undefined && fieldValue.length < field.minLength) return `${key} is too short`;
      if (field.maxLength !== undefined && fieldValue.length > field.maxLength) return `${key} is too long`;
      if (field.enum && !field.enum.includes(fieldValue)) return `${key} must be one of ${field.enum.join(', ')}`;
    } else if (field.type === 'integer') {
      if (!Number.isInteger(fieldValue)) return `${key} must be an integer`;
      if (field.minimum !== undefined && fieldValue < field.minimum) return `${key} must be at least ${field.minimum}`;
      if (field.maximum !== undefined && fieldValue > field.maximum) return `${key} must be at most ${field.maximum}`;
    } else if (field.type === 'boolean' && typeof fieldValue !== 'boolean') return `${key} must be a boolean`;
    else if (field.type === 'array') {
      if (!Array.isArray(fieldValue)) return `${key} must be an array`;
      if (field.maxItems !== undefined && fieldValue.length > field.maxItems) return `${key} has too many entries`;
      if (field.items?.type === 'string' && fieldValue.some(item => typeof item !== 'string' || item.length > (field.items.maxLength ?? Infinity))) return `${key} entries must be bounded strings`;
    }
  }
  return null;
}

export function createJsonRpcHandler({ tools = TOOLS, toolRunner = runDatasetTool, context = {}, requireInitialized = true } = {}) {
  let state = requireInitialized ? 'new' : 'ready';
  return async function dispatch(message, options = {}) {
    if (!plainObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string' ||
      ('id' in message && message.id !== null && typeof message.id !== 'string' && !Number.isSafeInteger(message.id))) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const { id, method } = message;
    const params = message.params === undefined ? {} : message.params;
    if (id === undefined) {
      if (method === 'notifications/initialized' && (state === 'negotiated' || options.stateless)) state = 'ready';
      return undefined;
    }
    if (!plainObject(params)) return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params' } };
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (method === 'initialize') {
      if ((!options.stateless && state !== 'new') || typeof params.protocolVersion !== 'string' || !plainObject(params.capabilities) ||
        !plainObject(params.clientInfo) || typeof params.clientInfo.name !== 'string' || typeof params.clientInfo.version !== 'string') {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid initialize parameters' } };
      }
      if (!options.stateless) state = 'negotiated';
      return {
        jsonrpc: '2.0', id,
        result: {
          protocolVersion: SUPPORTED_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : SUPPORTED_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: 'Files are read only inside the configured workspace. Codebook tools never return respondent rows; row previews are bounded and redact likely identifiers.',
        },
      };
    }
    if (!options.stateless && state !== 'ready') return { jsonrpc: '2.0', id, error: { code: -32002, message: 'Initialize the MCP session first.' } };
    if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools } };
    if (method !== 'tools/call') return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
    const paramsError = plainObject(params) ? null : 'Tool params must be an object';
    const tool = tools.find(item => item.name === params.name);
    if (paramsError) return { jsonrpc: '2.0', id, error: { code: -32602, message: paramsError } };
    if (!tool) return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${String(params.name)}` } };
    const toolArgs = params.arguments ?? {};
    const invalid = validateArgs(tool.inputSchema, toolArgs);
    if (invalid) return { jsonrpc: '2.0', id, error: { code: -32602, message: invalid } };
    try {
      const result = await toolRunner(tool.name, toolArgs, options.context || context);
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result } };
    } catch (error) {
      const safeMessage = error instanceof UserInputError ? error.message : 'The dataset could not be processed. Check the workspace path and file format.';
      return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: safeMessage }] } };
    }
  };
}

async function writeMessage(output, message) {
  if (!message) return;
  const line = JSON.stringify(message) + '\n';
  if (!output.write(line)) await once(output, 'drain');
}

export async function serveStdio({ input = process.stdin, output = process.stdout, context = {}, tools = TOOLS, toolRunner = runDatasetTool } = {}) {
  const dispatch = createJsonRpcHandler({ context, tools, toolRunner, requireInitialized: true });
  let pending = '';
  const decoder = new StringDecoder('utf8');
  for await (const chunk of input) {
    pending += decoder.write(Buffer.from(chunk));
    if (Buffer.byteLength(pending) > MAX_BODY_BYTES) {
      await writeMessage(output, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Message exceeds the 8 MiB limit.' } });
      return;
    }
    let newline;
    while ((newline = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, newline).trim();
      pending = pending.slice(newline + 1);
      if (!line) continue;
      let reply;
      try { reply = await dispatch(JSON.parse(line), { context }); }
      catch { reply = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }; }
      await writeMessage(output, reply);
    }
  }
  pending += decoder.end();
  if (pending.trim()) {
    try { await writeMessage(output, await dispatch(JSON.parse(pending), { context })); }
    catch { await writeMessage(output, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
  }
}

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(body);
}

async function readJson(request) {
  const pieces = [];
  let size = 0;
  for await (const piece of request) {
    size += piece.length;
    if (size > MAX_BODY_BYTES) throw new UserInputError('MCP request exceeds 8 MiB.', 'payload_too_large');
    pieces.push(piece);
  }
  try { return JSON.parse(Buffer.concat(pieces).toString('utf8')); }
  catch { throw new UserInputError('Request body must contain valid JSON.', 'invalid_json'); }
}

export async function startHttpServer(options = {}) {
  const host = options.host || '127.0.0.1';
  const port = options.port ?? 0;
  const token = options.token || process.env.ANY1TAN_API_TOKEN || '';
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UserInputError('Port must be an integer from 0 to 65535.', 'invalid_port');
  if (!LOOPBACK.has(host) && (!options.allowRemote || !token)) {
    throw new UserInputError('Remote binding requires --allow-remote and a non-empty bearer token.', 'unsafe_bind');
  }
  const context = { workspaceRoot: options.workspaceRoot, cliMode: true };
  const dispatch = createJsonRpcHandler({ tools: options.tools || TOOLS, toolRunner: options.toolRunner || runDatasetTool, context, requireInitialized: false });
  const server = http.createServer(async (request, response) => {
    const pathname = new URL(request.url || '/', `http://${host}`).pathname;
    if (request.method === 'GET' && pathname === '/health') {
      sendJson(response, 200, { ok: true, name: SERVER_NAME, version: SERVER_VERSION, tools: TOOLS.length });
      return;
    }
    if (!bearerTokenMatches(token, request.headers.authorization)) {
      sendJson(response, 401, { error: 'unauthorized', message: 'A valid Bearer token is required.' });
      return;
    }
    if (request.method === 'GET' && pathname === '/api/v1/tools') {
      sendJson(response, 200, { tools: TOOLS });
      return;
    }
    if (request.method === 'POST' && pathname === '/mcp') {
      try {
        const body = await readJson(request);
        const reply = await dispatch(body, { stateless: true, context });
        if (reply === undefined) { response.writeHead(202, { 'cache-control': 'no-store' }); response.end(); }
        else sendJson(response, 200, reply);
      } catch (error) {
        const status = error?.code === 'payload_too_large' ? 413 : 400;
        sendJson(response, status, { jsonrpc: '2.0', id: null, error: { code: -32700, message: error.message || 'Request could not be parsed.' } });
      }
      return;
    }
    sendJson(response, 404, { error: 'not_found' });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const ready = {
    event: 'ready', name: SERVER_NAME, version: SERVER_VERSION,
    host, port: actualPort,
    url: `http://${host.includes(':') ? `[${host}]` : host}:${actualPort}`,
    mcp: `http://${host.includes(':') ? `[${host}]` : host}:${actualPort}/mcp`,
    authRequired: Boolean(token),
  };
  process.stderr.write(JSON.stringify(ready) + '\n');
  return { server, ready };
}
