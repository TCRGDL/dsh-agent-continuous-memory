import { resolveMemoryRoot } from '../src/core/paths.ts';
import { AgentLock } from '../src/core/lock.ts';
import { LEGACY_MAINTENANCE, MemoryService } from '../src/core/memory-service.ts';
import type { MemoryServiceOptions } from '../src/core/memory-service.ts';

const WRITE_METHODS = new Set([
  'init',
  'create',
  'archive',
  'unarchive',
  'remove',
  'recoverDeletions',
  'reindex',
]);

/**
 * Test-only v1 maintenance fixture.
 *
 * Each write takes a real root AgentLock for the duration of that call, so the
 * existing suites exercise the production lock contract without holding a lock
 * across reads or across another fixture that needs to acquire it.
 */
export function testService(options: MemoryServiceOptions): MemoryService {
  if (options.lock !== undefined) {
    return new MemoryService({ ...options, [LEGACY_MAINTENANCE]: true });
  }
  const root = resolveMemoryRoot(options.root);
  const make = (lock: AgentLock) =>
    new MemoryService({ ...options, lock, [LEGACY_MAINTENANCE]: true });
  const base = new MemoryService({ ...options, [LEGACY_MAINTENANCE]: true });
  return new Proxy(base, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (
        typeof property !== 'string' ||
        !WRITE_METHODS.has(property) ||
        typeof value !== 'function'
      ) {
        return value;
      }
      return (...args: unknown[]) => {
        const lock = AgentLock.acquire(root);
        try {
          const scoped = make(lock) as unknown as Record<
            string,
            (...inner: unknown[]) => unknown
          >;
          return scoped[property]!.apply(make(lock), args);
        } finally {
          lock.release();
        }
      };
    },
  });
}
