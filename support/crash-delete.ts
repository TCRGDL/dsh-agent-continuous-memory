/**
 * Test-only child: run one normal delete and kill this process at a named
 * checkpoint. The parent observes the on-disk scene and restarts recovery.
 */
import { AgentLock } from '../src/core/lock.ts';
import { MemoryService } from '../src/core/memory-service.ts';
import { nodeFsOps } from '../src/core/fsops.ts';
import type { FsOpsV1b } from '../src/core/fsops.ts';

const [root, agentId, memoryId, target] = process.argv.slice(2);
if (root === undefined || agentId === undefined || memoryId === undefined || target === undefined) {
  process.exit(2);
}
const lock = AgentLock.acquire(root);
const ops: FsOpsV1b = {
  ...nodeFsOps,
  checkpoint: (name: string) => {
    if (name !== target) return;
    process.kill(process.pid, 'SIGKILL');
  },
};
new MemoryService({ root, agentId, lock, fsOps: ops }).remove(memoryId);
