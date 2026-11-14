/**
 * Internal card-write capability.
 *
 * `LocalMemoryStore` is publicly exported for read/diagnostic use, but a raw
 * `write(meta, body)` would let any caller bypass MemoryService's trusted
 * persona and root-lock checks. The capability is bound to one store instance,
 * one root and one agent, and the package's public `exports` map exposes only
 * the root entry point so deep source files are not supported entry points.
 */

import { SecurityError } from '../core/errors.ts';

const WRITE_CAPABILITY = Symbol('agentmemory-store-write');

export interface StoreWriteCapability {
  readonly root: string;
  readonly agentId: string;
  readonly store: object;
  readonly [WRITE_CAPABILITY]: true;
}

export function issueStoreWriteCapability(
  store: object,
  root: string,
  agentId: string,
): StoreWriteCapability {
  return Object.freeze({
    root,
    agentId,
    store,
    [WRITE_CAPABILITY]: true as const,
  });
}

export function assertStoreWriteCapability(
  store: object,
  root: string,
  agentId: string,
  value: unknown,
): asserts value is StoreWriteCapability {
  if (
    typeof value !== 'object' ||
    value === null ||
    (value as Partial<StoreWriteCapability>)[WRITE_CAPABILITY] !== true ||
    (value as StoreWriteCapability).store !== store ||
    (value as StoreWriteCapability).root !== root ||
    (value as StoreWriteCapability).agentId !== agentId
  ) {
    throw new SecurityError(
      'direct store writes are internal; use MemoryService with a trusted session and root lock',
    );
  }
}
