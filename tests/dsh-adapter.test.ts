import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { createMemoryTools } from '../src/dsh-adapter/index.ts';
import {
  bindPreset,
  initHostBindings,
} from '../src/host/bindings.ts';
import {
  bindSession,
  initSessionBindings,
  loadSessionBindings,
} from '../src/host/sessions.ts';
import { initMemoryRepo } from '../src/memory-repo/index.ts';

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-adapter-'));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const NOW = new Date('2026-12-01T00:00:00.000Z');

function setup() {
  const base = temp();
  const a = join(base, 'a');
  const b = join(base, 'b');
  initMemoryRepo(a, 'feiyu', { now: NOW });
  initMemoryRepo(b, 'gpt', { now: NOW });
  const presetBindingsPath = join(base, 'host', 'presets.json');
  const sessionsPath = join(base, 'host', 'sessions.json');
  initHostBindings(presetBindingsPath, 'feiyu', NOW);
  bindPreset(presetBindingsPath, { presetId: 'feiyu', agentId: 'feiyu', repoRoot: a, now: NOW });
  bindPreset(presetBindingsPath, { presetId: 'gpt', agentId: 'gpt', repoRoot: b, now: NOW });
  initSessionBindings(sessionsPath, NOW);
  bindSession(presetBindingsPath, sessionsPath, { host: 'dsh', sessionId: 's-feiyu', presetId: 'feiyu', now: NOW });
  bindSession(presetBindingsPath, sessionsPath, { host: 'dsh', sessionId: 's-gpt', presetId: 'gpt', now: NOW });
  return { a, b, presetBindingsPath, sessionsPath };
}

function tool(tools: ReturnType<typeof createMemoryTools>, name: string) {
  const found = tools.find((candidate) => candidate.name === name);
  assert.ok(found, `missing tool ${name}`);
  return found;
}

describe('DSH adapter tool boundary', () => {
  test('uses exec.agent.id and never exposes binding paths in tool schemas', async () => {
    const s = setup();
    const tools = createMemoryTools({
      presetBindingsPath: s.presetBindingsPath,
      sessionsPath: s.sessionsPath,
    });
    assert.equal(tools.some((candidate) => candidate.name === 'memory_context'), true);
    const schema = JSON.stringify(
      tools.filter((candidate) => candidate.name !== 'memory_repo_init')
        .map((candidate) => candidate.parameters),
    );
    for (const forbidden of ['session_id', 'sessionId', 'agent_id', 'bindings', 'sessions', 'repo_root']) {
      assert.equal(schema.includes(forbidden), false, forbidden);
    }
    const initSchema = JSON.stringify(tool(tools, 'memory_repo_init').parameters);
    assert.match(initSchema, /target_path/);
    assert.match(initSchema, /agent_id/);

    const exec = { agent: { id: 's-feiyu' } };
    const context = await tool(tools, 'memory_context').execute({}, exec) as { text: string };
    assert.match(context.text, /agent_id: feiyu/);
    assert.match(context.text, /P0 strong rules/);
  });

  test('memory tools resolve through the execution session and isolate Agents', async () => {
    const s = setup();
    const tools = createMemoryTools({
      presetBindingsPath: s.presetBindingsPath,
      sessionsPath: s.sessionsPath,
    });
    const feiyu = { agent: { id: 's-feiyu' } };
    const gpt = { agent: { id: 's-gpt' } };
    const added = await tool(tools, 'memory_add').execute({
      title: 'adapter test',
      summary: 'only feiyu',
      type: 'fact',
      scope: 'agent',
      body: 'private body',
    }, feiyu) as { id: string };
    assert.match(added.id, /^evt-/);

    const feiyuHits = await tool(tools, 'memory_search').execute({ query: 'adapter' }, feiyu) as { entries: Array<Record<string, unknown>> };
    assert.equal(feiyuHits.entries.length, 1);
    assert.equal('body' in feiyuHits.entries[0]!, false);
    assert.equal(feiyuHits.entries[0]?.['id'], added.id);

    const gptHits = await tool(tools, 'memory_search').execute({ query: 'adapter' }, gpt) as { entries: Array<Record<string, unknown>> };
    assert.deepEqual(gptHits.entries, []);

    const read = await tool(tools, 'memory_read').execute({ id: added.id }, feiyu) as { body: string };
    assert.equal(read.body, 'private body');
    await assert.rejects(
      async () => tool(tools, 'memory_read').execute({ id: added.id }, gpt),
      { name: 'NotFoundError' },
    );
  });

  test('memory_delete removes the Entry and its search result', async () => {
    const s = setup();
    const tools = createMemoryTools({
      presetBindingsPath: s.presetBindingsPath,
      sessionsPath: s.sessionsPath,
    });
    const exec = { agent: { id: 's-feiyu' } };
    const added = await tool(tools, 'memory_add').execute({
      title: 'delete via adapter',
      summary: 'delete',
      type: 'fact',
      scope: 'agent',
      body: 'body',
    }, exec) as { id: string };
    const deleted = await tool(tools, 'memory_delete').execute({ id: added.id }, exec) as { id: string };
    assert.equal(deleted.id, added.id);
    const hits = await tool(tools, 'memory_search').execute({ query: 'delete via' }, exec) as { entries: unknown[] };
    assert.equal(hits.entries.length, 0);
    await assert.rejects(async () => tool(tools, 'memory_read').execute({ id: added.id }, exec), { name: 'NotFoundError' });
  });

  test('auto-binds an unbound session from the user-selected preset', async () => {
    const s = setup();
    const tools = createMemoryTools({
      presetBindingsPath: s.presetBindingsPath,
      sessionsPath: s.sessionsPath,
      autoBind: true,
      resolvePresetForSession: () => 'feiyu',
    });
    const context = await tool(tools, 'memory_context').execute(
      {},
      { agent: { id: 'new-window', session: {} } },
    ) as { text: string };
    assert.match(context.text, /agent_id: feiyu/);
    assert.equal(
      loadSessionBindings(s.sessionsPath).bindings.some(
        (binding) => binding.session_id === 'new-window' && binding.agent_id === 'feiyu',
      ),
      true,
    );
  });

  test('missing SessionId fails closed and never falls back to a default Agent', async () => {
    const s = setup();
    const tools = createMemoryTools({
      presetBindingsPath: s.presetBindingsPath,
      sessionsPath: s.sessionsPath,
    });
    await assert.rejects(
      async () => tool(tools, 'memory_context').execute({}, {}),
      /HOST_SESSION_UNAVAILABLE/,
    );
    await assert.rejects(
      async () => tool(tools, 'memory_context').execute({}, { agent: { id: 'unbound' } }),
      { name: 'NotFoundError' },
    );
  });
});
