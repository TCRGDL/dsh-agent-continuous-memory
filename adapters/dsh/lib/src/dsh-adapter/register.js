import { createMemoryTools } from "./index.js";
/** Register the memory tools on a DSH Host plugin context. */
export function registerMemoryTools(host, options) {
    for (const tool of createMemoryTools(options)) {
        if (host.effect !== undefined) {
            host.effect(() => host.tools.register(tool), `agentmemory:${tool.name}`);
        }
        else {
            host.tools.register(tool);
        }
    }
}
