import { registerMemoryTools } from "../../src/dsh-adapter/register.js";
export const name = 'agentmemory';
/** DSH tools service is the only required host capability. */
export const inject = ['tools'];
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
    });
}
