/**
 * Internal card-write capability.
 *
 * `LocalMemoryStore` is publicly exported for read/diagnostic use, but a raw
 * `write(meta, body)` would let any caller bypass MemoryService's trusted
 * persona and root-lock checks. The store therefore requires a runtime
 * capability that is only issued inside this module to the service write path.
 * This is deliberately not a TypeScript-private hint: a forged object without
 * the symbol is rejected at runtime.
 */

import { SecurityError } from '../core/errors.ts';

const WRITE_CAPABILITY = Symbol('agentmemory-store-write');

export interface StoreWriteCapability {
  readonly [WRITE_CAPABILITY]: true;
}

const CAPABILITY: StoreWriteCapability = Object.freeze({
  [WRITE_CAPABILITY]: true as const,
});

export function issueStoreWriteCapability(): StoreWriteCapability {
  return CAPABILITY;
}

export function assertStoreWriteCapability(
  value: unknown,
): asserts value is StoreWriteCapability {
  if (
    typeof value !== 'object' ||
    value === null ||
    (value as Partial<StoreWriteCapability>)[WRITE_CAPABILITY] !== true
  ) {
    throw new SecurityError(
      'direct store writes are internal; use MemoryService with a trusted session and root lock',
    );
  }
}
