import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import {
  bindPreset,
  initHostBindings,
  listPresetBindings,
  loadHostBindings,
  resolvePreset,
} from '../src/host/bindings.ts';
import { initMemoryRepo } from '../src/memory-repo/index.ts';

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'host-bindings-'));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const NOW = new Date('2026-12-01T00:00:00.000Z');

function setup() {
  const base = temp();
  const feiyuRepo = join(base, 'feiyu');
  const claudeRepo = join(base, 'claude');
  const gptRepo = join(base, 'gpt');
  initMemoryRepo(feiyuRepo, 'agent_feiyu', { now: NOW });
  initMemoryRepo(claudeRepo, 'agent_claude', { now: NOW });
  initMemoryRepo(gptRepo, 'agent_gpt', { now: NOW });
  const bindingsPath = join(base, 'host', 'preset-bindings.json');
  initHostBindings(bindingsPath, 'agent_feiyu', NOW);
  return { base, feiyuRepo, claudeRepo, gptRepo, bindingsPath };
}

describe('preset -> agent -> repository bindings', () => {
  test('primary Agent may use multiple presets', () => {
    const s = setup();
    const standard = bindPreset(s.bindingsPath, {
      presetId: 'standard',
      agentId: 'agent_feiyu',
      repoRoot: s.feiyuRepo,
      now: NOW,
    });
    const cordis = bindPreset(s.bindingsPath, {
      presetId: 'cordis',
      agentId: 'agent_feiyu',
      repoRoot: s.feiyuRepo,
      now: NOW,
    });
    assert.equal(standard.agent_id, 'agent_feiyu');
    assert.equal(cordis.agent_id, 'agent_feiyu');
    assert.equal(resolvePreset(s.bindingsPath, 'standard').repo.agent_id, 'agent_feiyu');
    assert.equal(resolvePreset(s.bindingsPath, 'cordis').repo.agent_id, 'agent_feiyu');
    assert.equal(listPresetBindings(s.bindingsPath).length, 2);
  });

  test('primary Agent presets must all share one repository', () => {
    const s = setup();
    bindPreset(s.bindingsPath, {
      presetId: 'standard',
      agentId: 'agent_feiyu',
      repoRoot: s.feiyuRepo,
      now: NOW,
    });
    const alt = join(s.base, 'feiyu-alt');
    initMemoryRepo(alt, 'agent_feiyu', { now: NOW });
    assert.throws(
      () => bindPreset(s.bindingsPath, {
        presetId: 'creator',
        agentId: 'agent_feiyu',
        repoRoot: alt,
        now: NOW,
      }),
      { name: 'ValidationError' },
    );
  });

  test('external Agent gets exactly one preset', () => {
    const s = setup();
    bindPreset(s.bindingsPath, {
      presetId: 'claude',
      agentId: 'agent_claude',
      repoRoot: s.claudeRepo,
      now: NOW,
    });
    assert.throws(
      () =>
        bindPreset(s.bindingsPath, {
          presetId: 'claude-alt',
          agentId: 'agent_claude',
          repoRoot: s.claudeRepo,
          now: NOW,
        }),
      { name: 'ValidationError' },
    );
  });

  test('a preset cannot silently rebind to another repository', () => {
    const s = setup();
    bindPreset(s.bindingsPath, {
      presetId: 'gpt',
      agentId: 'agent_gpt',
      repoRoot: s.gptRepo,
      now: NOW,
    });
    assert.throws(
      () =>
        bindPreset(s.bindingsPath, {
          presetId: 'gpt',
          agentId: 'agent_claude',
          repoRoot: s.claudeRepo,
          now: NOW,
        }),
      { name: 'ValidationError' },
    );
  });

  test('binding rejects a repository owned by another Agent', () => {
    const s = setup();
    assert.throws(
      () =>
        bindPreset(s.bindingsPath, {
          presetId: 'wrong',
          agentId: 'agent_feiyu',
          repoRoot: s.claudeRepo,
          now: NOW,
        }),
      { name: 'ValidationError' },
    );
  });

  test('resolve fails for an unbound preset', () => {
    const s = setup();
    assert.throws(() => resolvePreset(s.bindingsPath, 'missing'), { name: 'NotFoundError' });
  });

  test('binding file is strict and survives a reload', () => {
    const s = setup();
    bindPreset(s.bindingsPath, {
      presetId: 'standard',
      agentId: 'agent_feiyu',
      repoRoot: s.feiyuRepo,
      now: NOW,
    });
    const loaded = loadHostBindings(s.bindingsPath);
    assert.equal(loaded.primary_agent_id, 'agent_feiyu');
    assert.equal(loaded.bindings['standard']?.repo_root, s.feiyuRepo);
  });

  test('refuses to initialize a second binding file', () => {
    const s = setup();
    assert.throws(() => initHostBindings(s.bindingsPath, 'agent_feiyu', NOW), {
      name: 'ValidationError',
    });
  });
});
