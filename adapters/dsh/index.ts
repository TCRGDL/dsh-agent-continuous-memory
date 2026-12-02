import { registerMemoryTools } from '../../src/dsh-adapter/register.ts';
import { loadHostBindings } from '../../src/host/bindings.ts';
import { runRepoBackup } from '../../src/memory-repo/backup-runner.ts';
import { checkRepo } from '../../src/memory-repo/repo.ts';
import { Config } from './schema.ts';

export { Config };

export const name = 'agentmemory';

/** DSH tools service and host preset projection. */
export const inject = ['tools', 'agentPresets'];

export interface AgentMemoryConfig {
  /** Host-owned preset binding file. Never exposed to a model. */
  presetBindingsPath: string;
  /** Host-owned session binding file. Never exposed to a model. */
  sessionsPath: string;
  /** Host namespace, "dsh" by default. */
  host?: string;
  /** Bind a new session from its user-selected DSH preset. */
  autoBind?: boolean;
  /** Optional host-owned backup schedule. */
  backup?: BackupConfig | { get(): BackupConfig };
}

export interface BackupConfig {
  enabled?: boolean;
  outDir?: string;
  keep?: number;
  maxIntervalHours?: number;
  dailyAt?: string;
  /** UI one-shot manual backup request token. */
  request?: string;
  /** Last manual backup result, written by the Host. */
  last_result?: string;
  last_completed_at?: string;
  last_error?: string;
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
  get?(key: string): unknown;
  fiber?: { entry?: unknown };
}

export function apply(ctx: HostContextLike, config: AgentMemoryConfig): void {
  if (typeof config.presetBindingsPath !== 'string' || config.presetBindingsPath.trim() === '') {
    throw new Error('agentmemory: presetBindingsPath is required');
  }
  if (typeof config.sessionsPath !== 'string' || config.sessionsPath.trim() === '') {
    throw new Error('agentmemory: sessionsPath is required');
  }
  scheduleStartupCheck(ctx, config);
  scheduleBackups(ctx, config);
  scheduleManualBackup(ctx, config);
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


function dailyDelay(at: string, now = new Date()): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(at);
  if (match === null) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  const next = new Date(now);
  next.setHours(hour, minute, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}

function scheduleBackups(ctx: HostContextLike, config: AgentMemoryConfig): void {
  const backupRef = config.backup;
  const backup = backupRef !== undefined && typeof (backupRef as { get?: unknown }).get === 'function'
    ? (backupRef as { get(): BackupConfig }).get()
    : backupRef as BackupConfig | undefined;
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
      console.error('agentmemory: scheduled backup failed:', error instanceof Error ? error.message : String(error));
    }
  };
  const at = backup.dailyAt ?? '03:00';
  const delay = dailyDelay(at);
  if (delay === null) console.error(`agentmemory: invalid backup.dailyAt: ${at}`);
  if (ctx.effect !== undefined) {
    ctx.effect(() => {
      const startup = setTimeout(run, 0);
      let daily: ReturnType<typeof setTimeout> | undefined;
      const arm = (): void => {
        if (delay === null) return;
        daily = setTimeout(() => {
          run();
          arm();
        }, dailyDelay(at) ?? 0);
        daily.unref?.();
      };
      arm();
      return () => {
        clearTimeout(startup);
        if (daily !== undefined) clearTimeout(daily);
      };
    }, 'agentmemory: backup schedule');
  } else {
    setTimeout(run, 0).unref?.();
    if (delay !== null) {
      const arm = (): void => {
        setTimeout(() => {
          run();
          arm();
        }, dailyDelay(at) ?? 0).unref?.();
      };
      arm();
    }
  }
}


function scheduleStartupCheck(ctx: HostContextLike, config: AgentMemoryConfig): void {
  const run = (): void => {
    try {
      const host = loadHostBindings(config.presetBindingsPath);
      const primary = Object.values(host.bindings).find((binding) => binding.agent_id === host.primary_agent_id);
      if (primary === undefined) {
        console.error('agentmemory: startup repo check found no primary binding');
        return;
      }
      const report = checkRepo(primary.repo_root);
      if (!report.valid) {
        console.error(`agentmemory: repo check failed for ${primary.repo_root}: ${report.errors.join('; ')}`);
      }
    } catch (error) {
      console.error('agentmemory: startup repo check failed:', error instanceof Error ? error.message : String(error));
    }
  };
  if (ctx.effect !== undefined) {
    ctx.effect(() => {
      const timer = setTimeout(run, 0);
      return () => clearTimeout(timer);
    }, 'agentmemory: startup repo check');
  } else {
    setTimeout(run, 0).unref?.();
  }
}


function scheduleManualBackup(ctx: HostContextLike, config: AgentMemoryConfig): void {
  const ref = config.backup;
  if (ref === undefined) return;
  const read = (): BackupConfig | undefined =>
    typeof (ref as { get?: unknown }).get === 'function'
      ? (ref as { get(): BackupConfig }).get()
      : ref as BackupConfig;
  let seen = read()?.request ?? '';
  const report = async (result: 'ok' | 'error', error?: string): Promise<void> => {
    try {
      const editor = ctx.get?.('configEditor') as { edit(entry: unknown, change: (current: Record<string, unknown>) => Record<string, unknown>): Promise<void> } | undefined;
      const entry = ctx.fiber?.entry;
      if (editor === undefined || entry === undefined) return;
      await editor.edit(entry, (current) => ({
        ...current,
        backup: {
          ...(current.backup as Record<string, unknown> | undefined),
          last_result: result,
          last_completed_at: new Date().toISOString(),
          last_error: error ?? '',
        },
      }));
    } catch (reportError) {
      console.error('agentmemory: could not write manual backup status:', reportError instanceof Error ? reportError.message : String(reportError));
    }
  };
  const check = (): void => {
    const current = read();
    const request = current?.request ?? '';
    if (request === '' || request === seen) return;
    seen = request;
    if (current?.enabled !== true) {
      console.error('agentmemory: manual backup requested while backup is disabled');
      return;
    }
    if (typeof current.outDir !== 'string' || current.outDir.trim() === '') {
      console.error('agentmemory: manual backup requested without backup.outDir');
      return;
    }
    try {
      const host = loadHostBindings(config.presetBindingsPath);
      const primary = Object.values(host.bindings).find((binding) => binding.agent_id === host.primary_agent_id);
      if (primary === undefined) throw new Error('no preset binding for the primary Agent');
      runRepoBackup({
        repoRoot: primary.repo_root,
        outDir: current.outDir,
        keep: current.keep ?? 0,
        ifDueHours: 0,
      });
      void report('ok');
    } catch (error) {
      console.error('agentmemory: manual backup failed:', error instanceof Error ? error.message : String(error));
      void report('error', error instanceof Error ? error.message : String(error));
    }
  };
  if (ctx.effect !== undefined) {
    ctx.effect(() => {
      const timer = setInterval(check, 1000);
      timer.unref?.();
      return () => clearInterval(timer);
    }, 'agentmemory: manual backup request');
  } else {
    setInterval(check, 1000).unref?.();
  }
}
