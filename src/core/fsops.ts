/**
 * Filesystem seam.
 *
 * Stage 1a kept a minimal subset for cards. Stage 1b-1 grows the same object
 * into the complete boundary used by deletion, recovery, indexes and the
 * upcoming tombstone ledger. Production and tests must call the same methods;
 * there is no second filesystem implementation.
 */

import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, relative, resolve } from 'node:path';
import { SecurityError } from './errors.ts';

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

export interface DurabilityCapabilities {
  fileFsync: true;
  dirSync: 'supported' | 'unsupported';
  platform: 'win32' | 'linux' | 'darwin' | 'other';
}

/** Shared limit for the root tombstone ledger and archive payloads. */
export const TOMBSTONE_MAX_BYTES = 16 * 1024 * 1024;

export interface FsOpsV1b extends FsOps {
  stat(path: string): BigIntStats;
  realpath(path: string): string;
  mkdir(path: string, mode: number): void;
  /** Sorted names, so scans are deterministic. */
  readdir(path: string): string[];
  openAppend(path: string, rootReal: string): number;
  fsyncDir(path: string): void;
  durability(): DurabilityCapabilities;
  clock(): Date;
  newTxid(now: Date): string;
  nonce(): string;
  /** Production is a no-op; tests may terminate the process here. */
  checkpoint(name: string): void;
}

interface AppendTarget {
  path: string;
  rootReal: string;
  parentReal: string;
  dev: bigint;
  ino: bigint;
}

const appendTargets = new Map<number, AppendTarget>();

let cachedDurability: DurabilityCapabilities | null = null;

function platformName(): DurabilityCapabilities['platform'] {
  if (process.platform === 'win32') return 'win32';
  if (process.platform === 'linux') return 'linux';
  if (process.platform === 'darwin') return 'darwin';
  return 'other';
}

function probeDirectorySync(): boolean {
  if (process.platform === 'win32') return false;
  let fd: number | null = null;
  try {
    fd = openSync(process.cwd(), constants.O_RDONLY);
    fsyncSync(fd);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // The probe result is already known; a failed close does not change it.
      }
    }
  }
}

export const nodeFsOps: FsOpsV1b = {
  lstat: (path) => lstatSync(path, { bigint: true }),
  stat: (path) => statSync(path, { bigint: true }),
  openRead: (path) => openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)),
  openExclusive: (path, mode) => openSync(path, 'wx', mode),
  fstat: (fd) => fstatSync(fd, { bigint: true }),
  write: (fd, buffer, offset, length) => writeSync(fd, buffer, offset, length),
  fsync: (fd) => fsyncSync(fd),
  close: (fd) => {
    const target = appendTargets.get(fd);
    let problem: Error | null = null;
    if (target !== undefined) {
      try {
        const current = lstatSync(target.path, { bigint: true });
        if (!current.isFile() || current.isSymbolicLink() || current.nlink > 1n) {
          problem = new SecurityError('append target is no longer a plain single-link file');
        } else if (current.dev !== target.dev || current.ino !== target.ino) {
          problem = new SecurityError('append target changed before close; refusing to trust the write');
        } else {
          const parentPath = dirname(target.path);
          const parentStat = lstatSync(parentPath, { bigint: true });
          const parentNow = realpathSync.native(parentPath);
          const rootNow = realpathSync.native(target.rootReal);
          if (rootNow !== target.rootReal) {
            problem = new SecurityError('append root path changed before close');
          } else if (
            !parentStat.isDirectory() ||
            parentStat.isSymbolicLink() ||
            parentNow !== target.parentReal
          ) {
            problem = new SecurityError('append parent directory was replaced or moved before close');
          } else {
            const rel = relative(target.rootReal, parentNow);
            if (rel.startsWith('..') || rel === '..') {
              problem = new SecurityError('append parent no longer lies inside the original root');
            }
          }
        }
      } catch (error) {
        problem = new SecurityError(
          `append target could not be re-checked before close: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    closeSync(fd);
    appendTargets.delete(fd);
    if (problem !== null) throw problem;
  },
  readAll: (fd) => readFileSync(fd),
  rename: (from, to) => renameSync(from, to),
  unlink: (path) => unlinkSync(path),
  realpath: (path) => realpathSync.native(path),
  mkdir: (path, mode) => mkdirSync(path, { mode }),
  readdir: (path) => readdirSync(path).sort(),
  fsyncDir: (path) => {
    const fd = openSync(path, constants.O_RDONLY);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  },
  durability: () => {
    if (cachedDurability === null) {
      cachedDurability = Object.freeze({
        fileFsync: true,
        dirSync: probeDirectorySync() ? 'supported' : 'unsupported',
        platform: platformName(),
      });
    }
    return cachedDurability;
  },
  clock: () => new Date(),
  newTxid: (now) => `del-${now.getTime().toString(36)}-${randomBytes(4).toString('hex')}`,
  nonce: () => randomBytes(8).toString('hex'),
  checkpoint: () => {},
  openAppend: (path, rootReal) => {
    if (typeof rootReal !== 'string' || rootReal.length === 0) {
      throw new SecurityError('openAppend requires an explicit memory root');
    }
    const parent = dirname(path);
    const realParent = realpathSync.native(parent);
    if (realParent !== resolve(parent)) {
      throw new SecurityError('openAppend refuses a symlinked or non-canonical parent path');
    }
    const realRoot = realpathSync.native(rootReal);
    {
      const rel = relative(realRoot, realParent);
      if (rel.startsWith('..') || rel === '..') {
        throw new SecurityError('openAppend path escapes the memory root');
      }
    }
    let before: BigIntStats | null = null;
    try {
      before = lstatSync(path, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (before !== null) {
      if (before.isSymbolicLink() || !before.isFile()) {
        throw new SecurityError('openAppend target is not a plain file');
      }
      if (before.nlink > 1n) {
        throw new SecurityError('openAppend refuses a hard-linked file');
      }
    }
    const flags =
      constants.O_WRONLY |
      constants.O_APPEND |
      (constants.O_NOFOLLOW ?? 0) |
      (before === null ? constants.O_CREAT | constants.O_EXCL : 0);
    const fd = openSync(path, flags, 0o600);
    try {
      const after = fstatSync(fd, { bigint: true });
      if (!after.isFile() || after.nlink > 1n) {
        throw new SecurityError('openAppend target is not a single-link regular file');
      }
      if (before !== null && (after.dev !== before.dev || after.ino !== before.ino)) {
        throw new SecurityError('openAppend target was replaced between check and open');
      }
      if (process.platform !== 'win32' && (after.mode & 0o777n) !== 0o600n) {
        throw new SecurityError('openAppend refuses a file whose POSIX mode is not 0600');
      }
      if (after.size > TOMBSTONE_MAX_BYTES) {
        throw new SecurityError(`tombstone ledger exceeds ${TOMBSTONE_MAX_BYTES} bytes`);
      }
      appendTargets.set(fd, { path, rootReal: realRoot, parentReal: realParent, dev: after.dev, ino: after.ino });
      return fd;
    } catch (error) {
      try {
        closeSync(fd);
      } catch {
        // Preserve the original failure.
      }
      throw error;
    }
  },
};

export type FsOpsForTests = FsOpsV1b;

export interface FaultPlan {
  /** Which operation should fail. */
  op: keyof FsOpsV1b;
  /** 1-based occurrence of that operation; the fault fires exactly once. */
  at: number;
  /** Error to throw; defaults to an EIO. */
  error?: NodeJS.ErrnoException;
}

export interface FaultingFsOps extends FsOpsV1b {
  /** How many times each operation was attempted (faults included). */
  readonly calls: Readonly<Record<keyof FsOpsV1b, number>>;
}

function ioError(message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = 'EIO';
  return error;
}

/**
 * Wrap a real `FsOps` so that listed operations throw at a chosen call index.
 * Counters are per operation, preserving the stage 1a-4 semantics.
 */
export function createFaultFsOps(base: FsOpsV1b, plans: readonly FaultPlan[]): FaultingFsOps {
  const calls = {} as Record<keyof FsOpsV1b, number>;
  const pending = new Map<keyof FsOpsV1b, FaultPlan[]>();
  for (const plan of plans) {
    const list = pending.get(plan.op) ?? [];
    list.push(plan);
    pending.set(plan.op, list);
  }

  const wrap = <K extends keyof FsOpsV1b>(op: K): FsOpsV1b[K] => {
    return ((...args: Parameters<FsOpsV1b[K]>) => {
      calls[op] = (calls[op] ?? 0) + 1;
      const queue = pending.get(op);
      const index = queue?.findIndex((plan) => plan.at === calls[op]) ?? -1;
      if (queue && index >= 0) {
        const [plan] = queue.splice(index, 1);
        throw plan?.error ?? ioError(`injected ${op} failure at call ${calls[op]}`);
      }
      return (base[op] as (...inner: Parameters<FsOpsV1b[K]>) => ReturnType<FsOpsV1b[K]>)(
        ...args,
      );
    }) as FsOpsV1b[K];
  };

  return {
    lstat: wrap('lstat'),
    stat: wrap('stat'),
    openRead: wrap('openRead'),
    openExclusive: wrap('openExclusive'),
    fstat: wrap('fstat'),
    write: wrap('write'),
    fsync: wrap('fsync'),
    close: wrap('close'),
    readAll: wrap('readAll'),
    rename: wrap('rename'),
    unlink: wrap('unlink'),
    realpath: wrap('realpath'),
    mkdir: wrap('mkdir'),
    readdir: wrap('readdir'),
    openAppend: wrap('openAppend'),
    fsyncDir: wrap('fsyncDir'),
    durability: wrap('durability'),
    clock: wrap('clock'),
    newTxid: wrap('newTxid'),
    nonce: wrap('nonce'),
    checkpoint: wrap('checkpoint'),
    calls,
  };
}
