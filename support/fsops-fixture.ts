import { nodeFsOps } from '../src/core/fsops.ts';
import type { DurabilityCapabilities, FsOpsV1b } from '../src/core/fsops.ts';

/**
 * Test fixture capability: exercises the supported-durability branch without
 * pretending that a real Windows directory fsync succeeded. Tests that need
 * the unsupported branch inject a different FsOps explicitly.
 */
export const testFsOps: FsOpsV1b = {
  ...nodeFsOps,
  durability: (): DurabilityCapabilities => ({
    ...nodeFsOps.durability(),
    dirSync: 'supported',
  }),
  fsyncDir: () => {},
};
