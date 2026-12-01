import { registerMemoryTools } from '../../src/dsh-adapter/register.ts';

export const name = 'agentmemory';

/** DSH tools service and host preset projection. */
export const inject = ['tools', 'agentPresets'];

export interface Config {
  /** Host-owned preset binding file. Never exposed to a model. */
  presetBindingsPath: string;
  /** Host-owned session binding file. Never exposed to a model. */
  sessionsPath: string;
  /** Host namespace, "dsh" by default. */
  host?: string;
  /** Bind a new session from its user-selected DSH preset. */
  autoBind?: boolean;
}

export interface HostContextLike {
  readonly tools: {
    register(definition: {
      name: string;
      description: string;
      parameters: Record<string, unknown>;
      output: unknown;
      execute(args: unknown, exec: unknown): unknown;
    }): unknown;
  };
  readonly agentPresets: {
    presetForSession(session: unknown): string | null;
  };
  effect?(fn: () => unknown, label?: string): unknown;
}

export function apply(ctx: HostContextLike, config: Config): void {
  if (typeof config.presetBindingsPath !== 'string' || config.presetBindingsPath.trim() === '') {
    throw new Error('agentmemory: presetBindingsPath is required');
  }
  if (typeof config.sessionsPath !== 'string' || config.sessionsPath.trim() === '') {
    throw new Error('agentmemory: sessionsPath is required');
  }
  registerMemoryTools(ctx, {
    presetBindingsPath: config.presetBindingsPath,
    sessionsPath: config.sessionsPath,
    host: config.host ?? 'dsh',
    autoBind: config.autoBind === true,
    resolvePresetForSession: (exec) => {
      const session = exec.agent?.session;
      if (session === undefined) return null;
      return ctx.agentPresets.presetForSession(session);
    },
  });
}
