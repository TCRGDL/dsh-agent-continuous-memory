/**
 * Test-only child: run v2 recovery and kill this process at a named checkpoint,
 * proving recovery itself is restartable and idempotent.
 */
import { AgentLock } from '../src/core/lock.ts';
import { MemoryService } from '../src/core/memory-service.ts';
import { nodeFsOps } from '../src/core/fsops.ts';
import type { FsOpsV1b } from '../src/core/fsops.ts';

const [root, agentId, target] = process.argv.slice(2);
if (root === undefined || agentId === undefined || target === undefined) process.exit(2);
const lock = AgentLock.acquire(root);
const ops: FsOpsV1b = {
  ...nodeFsOps,
  checkpoint: (name: string) => {
    if (name !== target) return;
    process.kill(process.pid, 'SIGKILL');
  },
};
new MemoryService({ root, agentId, lock, fsOps: ops }).recoverDeletions();
