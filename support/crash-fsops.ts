import { nodeFsOps } from '../src/core/fsops.ts';
import type { FsOpsV1b } from '../src/core/fsops.ts';

/**
 * Test-only crash harness. Production `checkpoint` is a no-op; this wrapper
 * terminates the current process immediately after the named step. It must be
 * used in a real child process, never in the test runner process.
 */
export function createCrashFsOps(
  checkpoints: readonly string[],
  base: FsOpsV1b = nodeFsOps,
): FsOpsV1b {
  const targets = new Set(checkpoints);
  return {
    ...base,
    checkpoint(name) {
      if (targets.has(name)) {
        // Use SIGKILL on POSIX; on Windows the runner observes exit 99.
        if (process.platform !== 'win32') process.kill(process.pid, 'SIGKILL');
        process.exit(99);
      }
    },
  };
}
