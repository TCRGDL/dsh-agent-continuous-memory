import { registerMemoryTools } from '../../src/dsh-adapter/register.ts';
import { loadHostBindings } from '../../src/host/bindings.ts';
import { runRepoBackup } from '../../src/memory-repo/backup-runner.ts';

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
  /** Optional host-owned backup schedule. */
  backup?: {
    enabled?: boolean;
    outDir?: string;
    keep?: number;
    maxIntervalHours?: number;
  };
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
  scheduleStartupBackup(ctx, config);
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


function scheduleStartupBackup(ctx: HostContextLike, config: Config): void {
  const backup = config.backup;
  if (backup?.enabled !== true) return;
  if (typeof backup.outDir !== 'string' || backup.outDir.trim() === '') {
    console.error('agentmemory: backup is enabled but backup.outDir is empty');
    return;
  }
  const run = (): void => {
    try {
      const host = loadHostBindings(config.presetBindingsPath);
      const primary = Object.values(host.bindings).find((binding) => binding.agent_id === host.primary_agent_id);
      if (primary === undefined) throw new Error('no preset binding for the primary Agent');
      runRepoBackup({
        repoRoot: primary.repo_root,
        outDir: backup.outDir!,
        keep: backup.keep ?? 0,
        ifDueHours: backup.maxIntervalHours ?? 24,
      });
    } catch (error) {
      console.error('agentmemory: startup backup failed:', error instanceof Error ? error.message : String(error));
    }
  };
  if (ctx.effect !== undefined) {
    ctx.effect(() => {
      const timer = setTimeout(run, 0);
      return () => clearTimeout(timer);
    }, 'agentmemory: startup backup check');
  } else {
    setTimeout(run, 0).unref?.();
  }
}
