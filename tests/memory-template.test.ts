import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { checkRepo, initializeRepoFromTemplate, loadRepo } from '../src/memory-repo/index.ts';
import { createMemoryTools } from '../src/dsh-adapter/index.ts';

const TEMPLATE = join(process.cwd(), 'adapters', 'dsh', 'templates', 'repo');

describe('repository template', () => {
  test('creates a valid repo with generic contracts and workspace', () => {
    const base = mkdtempSync(join(tmpdir(), 'agentmemory-template-'));
    const target = join(base, 'agent');
    try {
      const result = initializeRepoFromTemplate(TEMPLATE, target, 'template_agent');
      assert.equal(result.record.agent_id, 'template_agent');
      assert.equal(loadRepo(target).record.agent_id, 'template_agent');
      assert.equal(checkRepo(target).valid, true);
      assert.match(readFileSync(join(target, 'contracts', 'strong-rules.md'), 'utf8'), /template_agent/);
      assert.equal(existsSync(join(target, 'workspace', 'README.md')), true);
      assert.equal(existsSync(join(target, 'workspace', 'skills')), true);
      assert.deepEqual(checkRepo(target).entries, 0);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('refuses to overwrite an existing repository', () => {
    const base = mkdtempSync(join(tmpdir(), 'agentmemory-template-'));
    const target = join(base, 'agent');
    try {
      initializeRepoFromTemplate(TEMPLATE, target, 'template_agent');
      assert.throws(
        () => initializeRepoFromTemplate(TEMPLATE, target, 'template_agent'),
        /already exists/,
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('exposes memory_repo_init without a session binding', async () => {
    const base = mkdtempSync(join(tmpdir(), 'agentmemory-template-'));
    const target = join(base, 'agent');
    try {
      const tool = createMemoryTools({
        presetBindingsPath: join(base, 'presets.json'),
        sessionsPath: join(base, 'sessions.json'),
        templateDir: TEMPLATE,
      }).find((item) => item.name === 'memory_repo_init');
      assert.notEqual(tool, undefined);
      const result = await tool!.execute(
        { target_path: target, agent_id: 'template_agent' },
        {},
      ) as { repo_root: string; agent_id: string; files: number };
      assert.deepEqual(result, {
        repo_root: target,
        agent_id: 'template_agent',
        files: result.files,
      });
      assert.equal(loadRepo(target).record.agent_id, 'template_agent');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
