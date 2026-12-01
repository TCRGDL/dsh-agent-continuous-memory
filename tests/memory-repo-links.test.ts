import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import {
  createEntry,
  initMemoryRepo,
  loadRepoContracts,
  scanEntries,
} from '../src/memory-repo/index.ts';

const dirs: string[] = [];
const links: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'memory-links-'));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const link of links) {
    try {
      unlinkSync(link);
    } catch {
      // already removed
    }
  }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function makeDirLink(target: string, link: string): boolean {
  try {
    symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    links.push(link);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES' || code === 'ENOSYS') return false;
    throw error;
  }
}

describe('repository link containment', () => {
  test('contracts cannot be redirected to another Agent repository', (t) => {
    const base = temp();
    const fish = join(base, 'fish');
    const gpt = join(base, 'gpt');
    initMemoryRepo(fish, 'agent_fish', { now: new Date('2026-12-01T00:00:00Z') });
    initMemoryRepo(gpt, 'agent_gpt', { now: new Date('2026-12-01T00:00:00Z') });
    rmSync(join(gpt, 'contracts'), { recursive: true, force: true });
    if (!makeDirLink(join(fish, 'contracts'), join(gpt, 'contracts'))) {
      t.skip('directory links are not available in this environment');
      return;
    }
    assert.throws(() => loadRepoContracts(gpt), { name: 'SecurityError' });
  });

  test('Entries cannot be written through a linked entries/agent directory', (t) => {
    const base = temp();
    const fish = join(base, 'fish');
    const gpt = join(base, 'gpt');
    initMemoryRepo(fish, 'agent_fish', { now: new Date('2026-12-01T00:00:00Z') });
    initMemoryRepo(gpt, 'agent_gpt', { now: new Date('2026-12-01T00:00:00Z') });
    rmSync(join(gpt, 'entries', 'agent'), { recursive: true, force: true });
    if (!makeDirLink(join(fish, 'entries', 'agent'), join(gpt, 'entries', 'agent'))) {
      t.skip('directory links are not available in this environment');
      return;
    }
    assert.throws(
      () =>
        createEntry(gpt, {
          title: 'must not cross',
          summary: 'link attempt',
          type: 'fact',
          scope: 'agent',
          body: 'body',
        }),
      { name: 'SecurityError' },
    );
    assert.deepEqual(scanEntries(fish), []);
  });
});
