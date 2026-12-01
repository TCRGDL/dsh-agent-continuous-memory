import { loadRepoContracts } from "../memory-repo/contracts.js";
import { resolveSession } from "./sessions.js";
/**
 * Render the bootstrap context for a new window.
 *
 * Deliberately contains only P0/P1 and provenance. It does not include the
 * entry index or any Entry body; those are retrieved only when a task needs
 * history.
 */
export function renderSessionBootstrap(context) {
    return [
        '# Agent session',
        `agent_id: ${context.repo.agent_id}`,
        `session: ${context.binding.host}/${context.binding.session_id}`,
        `preset: ${context.binding.preset_id}`,
        '',
        '# P0 strong rules',
        context.contracts.strongRules,
        '',
        '# P1 memory handbook',
        context.contracts.handbook,
        '',
    ].join('\n');
}
/**
 * The only normal entry point for Agent-scoped memory operations.
 * It fails closed when the host session has no binding or P0/P1 are missing.
 */
export function openSessionContext(presetBindingsPath, sessionsPath, host, sessionId) {
    const resolved = resolveSession(presetBindingsPath, sessionsPath, host, sessionId);
    const contracts = loadRepoContracts(resolved.binding.repo_root);
    return { ...resolved, contracts };
}
