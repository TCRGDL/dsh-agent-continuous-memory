/**
 * Minimal filesystem seam (stage 1a-4).
 *
 * This is deliberately **not** a general filesystem abstraction: it exposes only
 * the operations the write/verify path already performs, so a test can inject a
 * failure at a named step without monkey-patching `node:fs` or sleeping on real
 * I/O errors. Stage 1b will grow it into the full FsOps layer.
 *
 * Rules:
 *   - methods are synchronous, matching the current code;
 *   - the production implementation delegates straight to `node:fs`;
 *   - callers keep using `fs-safe` helpers, which default to `nodeFsOps`.
 */

import {
  closeSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
  constants,
} from 'node:fs';
import type { BigIntStats } from 'node:fs';

export interface FsOps {
  /** `lstat` with bigint stats; ENOENT and other errors propagate unchanged. */
  lstat(path: string): BigIntStats;
  /** Open a file read-only and refuse to follow a final symlink. */
  openRead(path: string): number;
  /** Create a file that must not already exist (O_EXCL). */
  openExclusive(path: string, mode: number): number;
  fstat(fd: number): BigIntStats;
  /** May write fewer bytes than asked; callers must loop. */
  write(fd: number, buffer: Buffer, offset: number, length: number): number;
  fsync(fd: number): void;
  close(fd: number): void;
  /** Read the whole descriptor through the already-open handle. */
  readAll(fd: number): Buffer;
  rename(from: string, to: string): void;
  unlink(path: string): void;
}

export const nodeFsOps: FsOps = {
  lstat: (path) => lstatSync(path, { bigint: true }),
  openRead: (path) => openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)),
  openExclusive: (path, mode) => openSync(path, 'wx', mode),
  fstat: (fd) => fstatSync(fd, { bigint: true }),
  write: (fd, buffer, offset, length) => writeSync(fd, buffer, offset, length),
  fsync: (fd) => fsyncSync(fd),
  close: (fd) => closeSync(fd),
  readAll: (fd) => readFileSync(fd),
  rename: (from, to) => renameSync(from, to),
  unlink: (path) => unlinkSync(path),
};

export interface FaultPlan {
  /** Which operation should fail. */
  op: keyof FsOps;
  /** 1-based occurrence of that operation; the fault fires exactly once. */
  at: number;
  /** Error to throw; defaults to an EIO. */
  error?: NodeJS.ErrnoException;
}

export interface FaultingFsOps extends FsOps {
  /** How many times each operation was attempted (faults included). */
  readonly calls: Readonly<Record<keyof FsOps, number>>;
}

function ioError(message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = 'EIO';
  return error;
}

/**
 * Wrap a real `FsOps` so that listed operations throw at a chosen call index.
 *
 * The counters are per operation, not global: a plan on `write` is unaffected by
 * intervening `rename` calls, which keeps tests readable when a single helper
 * performs several filesystem steps.
 */
export function createFaultFsOps(base: FsOps, plans: readonly FaultPlan[]): FaultingFsOps {
  const calls = {} as Record<keyof FsOps, number>;
  const pending = new Map<keyof FsOps, FaultPlan[]>();
  for (const plan of plans) {
    const list = pending.get(plan.op) ?? [];
    list.push(plan);
    pending.set(plan.op, list);
  }

  const wrap = <K extends keyof FsOps>(op: K): FsOps[K] => {
    return ((...args: Parameters<FsOps[K]>) => {
      calls[op] = (calls[op] ?? 0) + 1;
      const queue = pending.get(op);
      const index = queue?.findIndex((plan) => plan.at === calls[op]) ?? -1;
      if (queue && index >= 0) {
        const [plan] = queue.splice(index, 1);
        throw plan?.error ?? ioError(`injected ${op} failure at call ${calls[op]}`);
      }
      return (base[op] as (...inner: Parameters<FsOps[K]>) => ReturnType<FsOps[K]>)(...args);
    }) as FsOps[K];
  };

  return {
    lstat: wrap('lstat'),
    openRead: wrap('openRead'),
    openExclusive: wrap('openExclusive'),
    fstat: wrap('fstat'),
    write: wrap('write'),
    fsync: wrap('fsync'),
    close: wrap('close'),
    readAll: wrap('readAll'),
    rename: wrap('rename'),
    unlink: wrap('unlink'),
    calls,
  };
}
