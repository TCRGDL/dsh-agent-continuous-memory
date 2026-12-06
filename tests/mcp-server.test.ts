import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { initMemoryRepo } from '../src/memory-repo/index.ts';
import { handleMcpRequest } from '../src/mcp/server.ts';

function setup(): { root: string; cleanup(): void } {
  const base = mkdtempSync(join(tmpdir(), 'agentmemory-mcp-'));
  const root = join(base, 'feiyu');
  initMemoryRepo(root, 'feiyu');
  return { root, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

async function rpc(root: string, id: number, method: string, params?: unknown): Promise<any> {
  const response = await handleMcpRequest(root, { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
  assert.notEqual(response, null);
  return response!;
}

describe('MCP memory bridge', () => {
  test('initializes and lists only the supported tools', async () => {
    const s = setup();
    try {
      const init = await rpc(s.root, 1, 'initialize');
      assert.equal(init.result.serverInfo.name, 'agentmemory');
      const list = await rpc(s.root, 2, 'tools/list');
      assert.deepEqual(list.result.tools.map((tool: { name: string }) => tool.name), [
        'memory_context',
        'memory_add',
        'memory_search',
        'memory_read',
      ]);
    } finally {
      s.cleanup();
    }
  });

  test('loads P0/P1 and reads back a written entry', async () => {
    const s = setup();
    try {
      const context = await rpc(s.root, 3, 'tools/call', { name: 'memory_context', arguments: {} });
      assert.match(context.result.content[0].text, /P0 strong rules/);
      const added = await rpc(s.root, 4, 'tools/call', {
        name: 'memory_add',
        arguments: {
          title: 'MCP 写入测试',
          summary: '通过 MCP 写入的一条记忆',
          type: 'fact',
          scope: 'agent',
          body: '这条记忆由 MCP 桥写入。',
        },
      });
      const id = JSON.parse(added.result.content[0].text).id as string;
      const read = await rpc(s.root, 5, 'tools/call', { name: 'memory_read', arguments: { id } });
      assert.equal(JSON.parse(read.result.content[0].text).meta.id, id);
      const search = await rpc(s.root, 6, 'tools/call', { name: 'memory_search', arguments: { query: 'MCP' } });
      assert.equal(JSON.parse(search.result.content[0].text).entries.length, 1);
    } finally {
      s.cleanup();
    }
  });

  test('unknown tools return a tool error, not a protocol crash', async () => {
    const s = setup();
    try {
      const result = await rpc(s.root, 7, 'tools/call', { name: 'memory_delete', arguments: {} });
      assert.equal(result.result.isError, true);
      assert.match(result.result.content[0].text, /unknown tool/);
    } finally {
      s.cleanup();
    }
  });
});
