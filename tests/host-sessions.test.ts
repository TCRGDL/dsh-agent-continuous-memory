import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import {
  bindPreset,
  initHostBindings,
} from '../src/host/bindings.ts';
import {
  bindSession,
  initSessionBindings,
  loadSessionBindings,
  resolveSession,
} from '../src/host/sessions.ts';
import { initMemoryRepo, loadRepoContracts } from '../src/memory-repo/index.ts';
import { openSessionContext, renderSessionBootstrap } from '../src/host/context.ts';

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'host-sessions-'));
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
  initMemoryRepo(feiyuRepo, 'agent_feiyu', { now: NOW });
  initMemoryRepo(claudeRepo, 'agent_claude', { now: NOW });
  const presetPath = join(base, 'host', 'presets.json');
  const sessionsPath = join(base, 'host', 'sessions.json');
  initHostBindings(presetPath, 'agent_feiyu', NOW);
  bindPreset(presetPath, { presetId: 'standard', agentId: 'agent_feiyu', repoRoot: feiyuRepo, now: NOW });
  bindPreset(presetPath, { presetId: 'claude', agentId: 'agent_claude', repoRoot: claudeRepo, now: NOW });
  initSessionBindings(sessionsPath, NOW);
  return { base, feiyuRepo, claudeRepo, presetPath, sessionsPath };
}

describe('session -> preset -> repository binding', () => {
  test('binds a session and resolves its contracts and repository', () => {
    const s = setup();
    const binding = bindSession(s.presetPath, s.sessionsPath, {
      host: 'cli',
      sessionId: 'session-1',
      presetId: 'standard',
      now: NOW,
    });
    assert.equal(binding.agent_id, 'agent_feiyu');
    assert.equal(binding.repo_root, s.feiyuRepo);

    const resolved = resolveSession(s.presetPath, s.sessionsPath, 'cli', 'session-1');
    assert.equal(resolved.repo.agent_id, 'agent_feiyu');
    const contracts = loadRepoContracts(resolved.binding.repo_root);
    assert.match(contracts.strongRules, /Strong Rules/);
    assert.match(contracts.handbook, /Memory Handbook/);
  });

  test('session bootstrap contains P0/P1 but no entry index', () => {
    const s = setup();
    bindSession(s.presetPath, s.sessionsPath, {
      host: 'cli',
      sessionId: 'session-1',
      presetId: 'standard',
      now: NOW,
    });
    const context = openSessionContext(s.presetPath, s.sessionsPath, 'cli', 'session-1');
    const text = renderSessionBootstrap(context);
    assert.match(text, /agent_id: agent_feiyu/);
    assert.match(text, /Strong Rules/);
    assert.match(text, /Memory Handbook/);
    assert.doesNotMatch(text, /entries\//);
    assert.doesNotMatch(text, /evt-/);
  });

  test('session binding is idempotent and refuses a silent rebind', () => {
    const s = setup();
    bindSession(s.presetPath, s.sessionsPath, {
      host: 'cli',
      sessionId: 'session-1',
      presetId: 'standard',
      now: NOW,
    });
    assert.equal(
      bindSession(s.presetPath, s.sessionsPath, {
        host: 'cli',
        sessionId: 'session-1',
        presetId: 'standard',
        now: NOW,
      }).preset_id,
      'standard',
    );
    assert.throws(
      () =>
        bindSession(s.presetPath, s.sessionsPath, {
          host: 'cli',
          sessionId: 'session-1',
          presetId: 'claude',
          now: NOW,
        }),
      { name: 'ValidationError' },
    );
  });

  test('same session id in different host namespaces stays independent', () => {
    const s = setup();
    bindSession(s.presetPath, s.sessionsPath, {
      host: 'cli',
      sessionId: 'same-id',
      presetId: 'standard',
      now: NOW,
    });
    bindSession(s.presetPath, s.sessionsPath, {
      host: 'dsh',
      sessionId: 'same-id',
      presetId: 'claude',
      now: NOW,
    });
    assert.equal(resolveSession(s.presetPath, s.sessionsPath, 'cli', 'same-id').repo.agent_id, 'agent_feiyu');
    assert.equal(resolveSession(s.presetPath, s.sessionsPath, 'dsh', 'same-id').repo.agent_id, 'agent_claude');
    assert.equal(loadSessionBindings(s.sessionsPath).bindings.length, 2);
  });

  test('missing session binding fails closed', () => {
    const s = setup();
    assert.throws(() => resolveSession(s.presetPath, s.sessionsPath, 'cli', 'missing'), {
      name: 'NotFoundError',
    });
  });
});
