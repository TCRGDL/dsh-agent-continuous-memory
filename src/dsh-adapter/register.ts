import { createMemoryTools } from './index.ts';
import type { DshAdapterOptions, DshToolDefinition } from './index.ts';

export interface DshToolHost {
  readonly tools: {
    register(definition: DshToolDefinition): unknown;
  };
  /**
   * DSH's Cordis effect helper. When present, registration is owned by the
   * plugin fiber and cleaned up automatically. The structural type keeps the
   * core adapter testable without importing the DSH runtime.
   */
  effect?(fn: () => unknown, label?: string): unknown;
}

/** Register the memory tools on a DSH Host plugin context. */
export function registerMemoryTools(host: DshToolHost, options: DshAdapterOptions): void {
  for (const tool of createMemoryTools(options)) {
    if (host.effect !== undefined) {
      host.effect(() => host.tools.register(tool), `agentmemory:${tool.name}`);
    } else {
      host.tools.register(tool);
    }
  }
}
