import { registerMemoryTools } from "../../src/dsh-adapter/register.js";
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
