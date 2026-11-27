/**
 * Test-only child: run one normal delete and kill this process at a named
 * checkpoint. The parent observes the on-disk scene and restarts recovery.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentLock } from '../src/core/lock.ts';
import { MemoryService } from '../src/core/memory-service.ts';
import { testFsOps } from './fsops-fixture.ts';
import type { FsOpsV1b } from '../src/core/fsops.ts';

const [root, agentId, memoryId, target] = process.argv.slice(2);
if (root === undefined || agentId === undefined || memoryId === undefined || target === undefined) {
  process.exit(2);
}
const lock = AgentLock.acquire(root);
const ops: FsOpsV1b = {
  ...testFsOps,
  checkpoint: (name: string) => {
    if (name !== target) return;
    writeFileSync(join(root, 'crash-proof.json'), JSON.stringify({ checkpoint: name, pid: process.pid }));
    process.stdout.write(`checkpoint:${name}\n`);
    process.kill(process.pid, 'SIGKILL');
  },
};
new MemoryService({ root, agentId, lock, fsOps: ops }).remove(memoryId);
