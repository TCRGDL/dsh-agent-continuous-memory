import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { loadRepoContracts } from '../memory-repo/contracts.ts';
import {
  createEntry,
  loadRepo,
  readEntry,
  searchEntries,
} from '../memory-repo/index.ts';
import type { CreateEntryInput, EntryImportance, EntryScope, EntryType } from '../memory-repo/types.ts';
import {
  ENTRY_IMPORTANCES,
  ENTRY_SCOPES,
  ENTRY_TYPES,
} from '../memory-repo/types.ts';
import { ValidationError } from '../core/errors.ts';

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

const SERVER_INFO = { name: 'agentmemory', version: '0.1.4' };
const PROTOCOL_VERSION = '2025-06-18';

const TOOLS = [
  {
    name: 'memory_context',
    description: 'Load the Agent P0/P1 contracts. Does not load the entry index.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'memory_add',
    description: 'Create one durable memory Entry in this Agent\'s repository.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        title: { type: 'string' },
        summary: { type: 'string', maxLength: 200 },
        type: { type: 'string', enum: [...ENTRY_TYPES] },
        scope: { type: 'string', enum: [...ENTRY_SCOPES] },
        project: { type: ['string', 'null'] },
        tags: { type: 'array', items: { type: 'string' } },
        importance: { type: 'string', enum: [...ENTRY_IMPORTANCES] },
        body: { type: 'string' },
      },
      required: ['title', 'summary', 'type', 'scope', 'body'],
    },
  },
  {
    name: 'memory_search',
    description: 'Search the generated index; returns metadata only.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        scope: { type: 'string', enum: [...ENTRY_SCOPES] },
        project: { type: 'string' },
        type: { type: 'string', enum: [...ENTRY_TYPES] },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
    },
  },
  {
    name: 'memory_read',
    description: 'Read one full Entry by id.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
  },
];

function objectArgs(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ValidationError('tool arguments must be an object');
  }
  return value as Record<string, unknown>;
}

function stringArg(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ValidationError(`${key} must be a non-empty string`);
  }
  return value;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new ValidationError(`${key} must be a string`);
  return value;
}

function optionalStringArray(args: Record<string, unknown>, key: string): string[] | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new ValidationError(`${key} must be a string array`);
  }
  return value as string[];
}

function enumArg<T extends string>(value: unknown, allowed: readonly T[], key: string): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new ValidationError(`${key} must be one of ${allowed.join(', ')}`);
  }
  return value as T;
}

function addInput(args: Record<string, unknown>): CreateEntryInput {
  const scope = enumArg<EntryScope>(args['scope'], ENTRY_SCOPES, 'scope');
  const type = enumArg<EntryType>(args['type'], ENTRY_TYPES, 'type');
  return {
    title: stringArg(args, 'title'),
    summary: stringArg(args, 'summary'),
    type,
    scope,
    ...(args['project'] === undefined ? {} : { project: args['project'] as string | null }),
    ...(optionalStringArray(args, 'tags') === undefined ? {} : { tags: optionalStringArray(args, 'tags') }),
    ...(args['importance'] === undefined
      ? {}
      : { importance: enumArg<EntryImportance>(args['importance'], ENTRY_IMPORTANCES, 'importance') }),
    body: stringArg(args, 'body'),
  };
}

function contextText(repoRoot: string): string {
  const repo = loadRepo(repoRoot);
  const contracts = loadRepoContracts(repoRoot);
  return [
    '# Agent session',
    `agent_id: ${repo.record.agent_id}`,
    'session: mcp/window',
    '',
    '# P0 strong rules',
    contracts.strongRules,
    '',
    '# P1 memory handbook',
    contracts.handbook,
    '',
  ].join('\n');
}

function toolResult(value: unknown, isError = false): unknown {
  return {
    content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
    ...(isError ? { isError: true } : {}),
  };
}

function callTool(repoRoot: string, name: string, args: Record<string, unknown>): unknown {
  switch (name) {
    case 'memory_context':
      return toolResult(contextText(repoRoot));
    case 'memory_add': {
      const entry = createEntry(repoRoot, addInput(args));
      return toolResult({ id: entry.meta.id, path: entry.path, status: entry.meta.status });
    }
    case 'memory_search':
      return toolResult({
        entries: searchEntries(repoRoot, {
          ...(optionalString(args, 'query') === undefined ? {} : { query: optionalString(args, 'query') }),
          ...(optionalStringArray(args, 'tags') === undefined ? {} : { tags: optionalStringArray(args, 'tags') }),
          ...(args['scope'] === undefined ? {} : { scope: enumArg<EntryScope>(args['scope'], ENTRY_SCOPES, 'scope') }),
          ...(optionalString(args, 'project') === undefined ? {} : { project: optionalString(args, 'project') }),
          ...(args['type'] === undefined ? {} : { type: enumArg<EntryType>(args['type'], ENTRY_TYPES, 'type') }),
          ...(args['limit'] === undefined ? {} : { limit: args['limit'] as number }),
        }),
      });
    case 'memory_read': {
      const entry = readEntry(repoRoot, stringArg(args, 'id'));
      return toolResult({ meta: entry.meta, body: entry.body, path: entry.path });
    }
    default:
      throw new ValidationError(`unknown tool: ${name}`);
  }
}

/** Handle one JSON-RPC request. Returns null for notifications. */
export async function handleMcpRequest(repoRoot: string, raw: unknown): Promise<JsonRpcResponse | null> {
  const request = raw as JsonRpcRequest;
  if (request === null || typeof request !== 'object' || request.jsonrpc !== '2.0') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } };
  }
  if (request.id === undefined) return null;
  const id = request.id;
  const method = request.method;
  if (typeof method !== 'string') {
    return { jsonrpc: '2.0', id, error: { code: -32600, message: 'invalid method' } };
  }
  try {
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      };
    }
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    if (method === 'tools/call') {
      const params = request.params as Record<string, unknown> | undefined;
      if (params === undefined || typeof params !== 'object') {
        throw new ValidationError('tools/call params must be an object');
      }
      return {
        jsonrpc: '2.0',
        id,
        result: callTool(repoRoot, stringArg(params, 'name'), objectArgs(params['arguments'] ?? {})),
      };
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } };
  } catch (error) {
    return {
      jsonrpc: '2.0',
      id,
      result: toolResult(error instanceof Error ? error.message : String(error), true),
    };
  }
}

/** Serve a newline-delimited MCP stdio session. */
export function runMcpServer(repoRoot: string): void {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let chain = Promise.resolve();
  rl.on('line', (line) => {
    chain = chain.then(async () => {
      if (line.trim() === '') return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'parse error' },
        }) + '\n');
        return;
      }
      const response = await handleMcpRequest(repoRoot, parsed);
      if (response !== null) process.stdout.write(JSON.stringify(response) + '\n');
    });
  });
}

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const repo = arg('repo');
  if (repo === undefined || repo.trim() === '') {
    process.stderr.write('usage: node src/mcp/server.ts --repo <memory repo>\n');
    process.exit(2);
  }
  loadRepo(repo);
  runMcpServer(repo);
}
