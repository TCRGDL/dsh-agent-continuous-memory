import {
  LEGACY_MAINTENANCE,
  MemoryService,
  TEST_SKIP_WRITE_LOCK,
} from '../src/core/memory-service.ts';
import type { MemoryServiceOptions } from '../src/core/memory-service.ts';

/**
 * Test-only constructor: existing 1a suites exercise the v1 maintenance path.
 * Production code never sets this symbol; v2 tests pass a real trusted session.
 */
export function testService(options: MemoryServiceOptions): MemoryService {
  return new MemoryService({
    ...options,
    [LEGACY_MAINTENANCE]: true,
    [TEST_SKIP_WRITE_LOCK]: true,
  });
}
