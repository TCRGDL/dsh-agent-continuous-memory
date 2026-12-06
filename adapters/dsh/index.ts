import { registerMemoryTools } from '../../src/dsh-adapter/register.ts';
import { loadHostBindings } from '../../src/host/bindings.ts';
import { runRepoBackup } from '../../src/memory-repo/backup-runner.ts';
import { initializeRepoFromTemplate } from '../../src/memory-repo/template.ts';
import { checkRepo } from '../../src/memory-repo/repo.ts';
import { Config } from './schema.ts';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export { Config };

export const name = 'agentmemory';

/** DSH tools service; preset projection is optional for non-desktop profiles. */
export const inject = ['tools'];

export interface AgentMemoryConfig {
  /** Host-owned preset binding file. Never exposed to a model. */
  presetBindingsPath: string;
  /** Host-owned session binding file. Never exposed to a model. */
  sessionsPath: string;
  /** Host namespace, "dsh" by default. */
  host?: string;
  /** Bind a new session from its user-selected DSH preset. */
  autoBind?: boolean;
  /** Settings-page repository initialization request. */
  init?: InitConfig | { get(): InitConfig };
  /** Optional host-owned backup schedule. */
  backup?: BackupConfig | { get(): BackupConfig };
}

export interface InitConfig {
  target?: string;
  agent_id?: string;
  request?: string;
}

export interface BackupConfig {
  enabled?: boolean;
  outDir?: string;
  keep?: number;
  maxIntervalHours?: number;
  dailyAt?: string;
  /** UI one-shot manual backup request token. */
  request?: string;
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
  readonly agentPresets?: {
    presetForSession(session: unknown): string | null;
  };
  get?(key: string): unknown;
  effect?(fn: () => unknown, label?: string): unknown;
}

export function apply(ctx: HostContextLike, config: AgentMemoryConfig): void {
  if (typeof config.presetBindingsPath !== 'string' || config.presetBindingsPath.trim() === '') {
    console.error('agentmemory: disabled until presetBindingsPath is configured');
    return;
  }
  if (typeof config.sessionsPath !== 'string' || config.sessionsPath.trim() === '') {
    console.error('agentmemory: disabled until sessionsPath is configured');
    return;
  }
  const templateDir = join(dirname(fileURLToPath(import.meta.url)), 'templates', 'repo');
  const agentPresets = ctx.agentPresets ?? (ctx.get?.('agentPresets') as
    | { presetForSession(session: unknown): string | null }
    | undefined);
  scheduleStartupCheck(ctx, config);
  scheduleRepoInit(ctx, config, templateDir);
  scheduleBackups(ctx, config);
  scheduleManualBackup(ctx, config);
  registerMemoryTools(ctx, {
    presetBindingsPath: config.presetBindingsPath,
    sessionsPath: config.sessionsPath,
    host: config.host ?? 'dsh',
    autoBind: config.autoBind === true,
    templateDir,
    resolvePresetForSession: (exec) => {
      if (agentPresets === undefined) return null;
      const session = exec.agent?.session;
      if (session === undefined) return null;
      return agentPresets.presetForSession(session);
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

function scheduleRepoInit(
  ctx: HostContextLike,
  config: AgentMemoryConfig,
  templateDir: string,
): void {
  const ref = config.init;
  if (ref === undefined) return;
  const read = (): InitConfig | undefined =>
    typeof (ref as { get?: unknown }).get === 'function'
      ? (ref as { get(): InitConfig }).get()
      : ref as InitConfig;
  let seen = read()?.request ?? '';
  const check = (): void => {
    const current = read();
    const request = current?.request ?? '';
    if (request === '' || request === seen) return;
    seen = request;
    const target = current?.target ?? '';
    const agentId = current?.agent_id ?? '';
    if (target.trim() === '' || agentId.trim() === '') {
      console.error('agentmemory: repository init requested without target or agent_id');
      return;
    }
    try {
      initializeRepoFromTemplate(templateDir, target, agentId);
    } catch (error) {
      console.error('agentmemory: repository init failed:', error instanceof Error ? error.message : String(error));
    }
  };
  if (ctx.effect !== undefined) {
    ctx.effect(() => {
      const timer = setInterval(check, 1000);
      timer.unref?.();
      return () => clearInterval(timer);
    }, 'agentmemory: repository init request');
  } else {
    setInterval(check, 1000).unref?.();
  }
}

function uniqueBackupTargets(host: {
  bindings: Record<string, { agent_id: string; repo_root: string }>;
}): Array<{ agent_id: string; repo_root: string }> {
  const seen = new Map<string, { agent_id: string; repo_root: string }>();
  for (const binding of Object.values(host.bindings)) {
    if (!seen.has(binding.repo_root)) {
      seen.set(binding.repo_root, { agent_id: binding.agent_id, repo_root: binding.repo_root });
    }
  }
  return [...seen.values()].sort((left, right) => left.agent_id.localeCompare(right.agent_id));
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
      const targets = uniqueBackupTargets(host);
      if (targets.length === 0) throw new Error('no preset binding for any Agent');
      for (const target of targets) {
        try {
          runRepoBackup({
            repoRoot: target.repo_root,
            outDir: backup.outDir!,
            prefix: target.agent_id,
            keep: backup.keep ?? 0,
            ifDueHours: backup.maxIntervalHours ?? 24,
          });
        } catch (error) {
          console.error(
            `agentmemory: scheduled backup failed for ${target.agent_id}:`,
            error instanceof Error ? error.message : String(error),
          );
        }
      }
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
    const outDir = current.outDir;
    try {
      const host = loadHostBindings(config.presetBindingsPath);
      const targets = uniqueBackupTargets(host);
      if (targets.length === 0) throw new Error('no preset binding for any Agent');
      for (const target of targets) {
        try {
          runRepoBackup({
            repoRoot: target.repo_root,
            outDir,
            prefix: target.agent_id,
            keep: current.keep ?? 0,
            ifDueHours: 0,
          });
        } catch (error) {
          console.error(
            `agentmemory: manual backup failed for ${target.agent_id}:`,
            error instanceof Error ? error.message : String(error),
          );
        }
      }
    } catch (error) {
      console.error('agentmemory: manual backup failed:', error instanceof Error ? error.message : String(error));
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
