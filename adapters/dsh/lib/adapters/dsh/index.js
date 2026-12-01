import { registerMemoryTools } from "../../src/dsh-adapter/register.js";
import { loadHostBindings } from "../../src/host/bindings.js";
import { runRepoBackup } from "../../src/memory-repo/backup-runner.js";
export const name = 'agentmemory';
/** DSH tools service and host preset projection. */
export const inject = ['tools', 'agentPresets'];
export function apply(ctx, config) {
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
            if (session === undefined)
                return null;
            return ctx.agentPresets.presetForSession(session);
        },
    });
}
function scheduleStartupBackup(ctx, config) {
    const backup = config.backup;
    if (backup?.enabled !== true)
        return;
    if (typeof backup.outDir !== 'string' || backup.outDir.trim() === '') {
        console.error('agentmemory: backup is enabled but backup.outDir is empty');
        return;
    }
    const run = () => {
        try {
            const host = loadHostBindings(config.presetBindingsPath);
            const primary = Object.values(host.bindings).find((binding) => binding.agent_id === host.primary_agent_id);
            if (primary === undefined)
                throw new Error('no preset binding for the primary Agent');
            runRepoBackup({
                repoRoot: primary.repo_root,
                outDir: backup.outDir,
                keep: backup.keep ?? 0,
                ifDueHours: backup.maxIntervalHours ?? 24,
            });
        }
        catch (error) {
            console.error('agentmemory: startup backup failed:', error instanceof Error ? error.message : String(error));
        }
    };
    if (ctx.effect !== undefined) {
        ctx.effect(() => {
            const timer = setTimeout(run, 0);
            return () => clearTimeout(timer);
        }, 'agentmemory: startup backup check');
    }
    else {
        setTimeout(run, 0).unref?.();
    }
}
