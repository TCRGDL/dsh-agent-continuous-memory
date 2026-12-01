import { registerMemoryTools } from '../../src/dsh-adapter/register.ts';

export const name = 'agentmemory';

/** DSH tools service is the only required host capability. */
export const inject = ['tools'];

export interface Config {
  /** Host-owned preset binding file. Never exposed to a model. */
  presetBindingsPath: string;
  /** Host-owned session binding file. Never exposed to a model. */
  sessionsPath: string;
  /** Host namespace, "dsh" by default. */
  host?: string;
}

export function apply(ctx: Parameters<typeof registerMemoryTools>[0], config: Config): void {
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
  });
}
