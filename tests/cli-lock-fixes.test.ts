import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, describe, test } from 'node:test';
import { testService } from '../support/service-fixture.ts';

const dirs: string[] = [];
const CLI = join(process.cwd(), 'src', 'cli.ts');

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-cli-lock-'));
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function run(root: string, args: string[]) {
  const result = spawnSync(process.execPath, [CLI, ...args, '--root', root], {
    encoding: 'utf8',
    env: { ...process.env, AGENT_MEMORY_ROOT: root },
  });
  return { status: result.status, stdout: String(result.stdout), stderr: String(result.stderr) };
}

describe('CLI lock entry fixes', () => {
  test('cli_init_uses_the_lock_it_acquired', () => {
    const root = tempDir();
    const result = run(root, ['init', '--agent', 'agent_a']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(join(root, 'agents', 'agent_a', 'memories')), true);
  });

  test('cli_delete_passes_the_acquired_lock_to_the_service', () => {
    const root = tempDir();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    const card = service.create({
      contentClass: 'distilled',
      kind: 'event',
      title: 'delete me',
      body: 'body',
    });
    const result = run(root, ['delete', '--agent', 'agent_a', '--id', card.meta.id]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(card.filePath), false);
  });

  test('cli_reindex_uses_the_locked_service_entry', () => {
    const root = tempDir();
    const service = testService({ root, agentId: 'agent_a' });
    service.init();
    service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
    const result = run(root, ['reindex', '--agent', 'agent_a']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /entries=1/);
  });
});
