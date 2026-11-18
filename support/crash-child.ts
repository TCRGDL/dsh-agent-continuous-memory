/**
 * Child process used by the crash harness tests. It performs a real append
 * through FsOps and optionally exits at a checkpoint.
 *
 * Usage: node support/crash-child.ts <target> [checkpoint]
 */
import { dirname, resolve } from 'node:path';
import { createCrashFsOps } from './crash-fsops.ts';

const target = resolve(process.argv[2] ?? '');
const checkpoint = process.argv[3];
const ops = createCrashFsOps(checkpoint === undefined ? [] : [checkpoint]);
const line = Buffer.from('crash-harness-line\n', 'utf8');
const fd = ops.openAppend(target, dirname(target));
try {
  ops.write(fd, line, 0, line.length);
  ops.fsync(fd);
} finally {
  ops.close(fd);
}
ops.checkpoint(checkpoint ?? '');
