/**
 * Agent identity, path containment and the user's authorization switches.
 *
 * Isolation lives here rather than in callers: an id is validated against a
 * strict pattern, containment is decided by one function, and every egress path
 * has an explicit gate that defaults to "denied".
 *
 * The policy file is read and written with the same no-links rules as the memory
 * store, so a planted `policy.json` symlink cannot redirect writes.
 */
import { existsSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { PolicyError, ValidationError } from "./errors.js";
import { resolveMemoryRoot } from "./paths.js";
import { ensureRootDir, ensureSafeSubdir, readFileVerified, realPath, writeFileAtomic, } from "./fs-safe.js";
/** Lowercase, 2..32 chars, no separators, no dots — nothing that can traverse. */
export const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;
/**
 * Fixed shape so ids are greppable and can never contain a path separator.
 * Exactly two accepted suffix lengths: 4 (early cards) and 6 (current
 * generator). Nothing in between, so the rule stays a whitelist rather than a
 * range reserved "just in case".
 */
export const MEMORY_ID_RE = /^mem-\d{8}-\d{6}-(?:[a-z0-9]{4}|[a-z0-9]{6})$/;
export function assertAgentId(agentId) {
    if (typeof agentId !== 'string' || !AGENT_ID_RE.test(agentId)) {
        throw new ValidationError(`invalid agent id: ${JSON.stringify(agentId)} (expected ${AGENT_ID_RE})`);
    }
    return agentId;
}
export function assertMemoryId(memoryId) {
    if (typeof memoryId !== 'string' || !MEMORY_ID_RE.test(memoryId)) {
        throw new ValidationError(`invalid memory id: ${JSON.stringify(memoryId)} (expected ${MEMORY_ID_RE})`);
    }
    return memoryId;
}
/** True when `child` is `parent` or lives underneath it. */
export function isInside(parent, child) {
    const rel = relative(resolve(parent), resolve(child));
    if (rel === '')
        return true;
    if (isAbsolute(rel))
        return false;
    return rel.split(sep)[0] !== '..';
}
const POLICY_KEYS = [
    'allowCloudContext',
    'allowCrossAgentShare',
    'allowRawConversationEgress',
    'allowForwardShared',
];
export function defaultPolicy(now = new Date()) {
    return {
        version: 1,
        allowCloudContext: false,
        allowCrossAgentShare: false,
        allowRawConversationEgress: false,
        allowForwardShared: false,
        updatedAt: now.toISOString(),
    };
}
function canonicalRoot(root) {
    const resolved = resolveMemoryRoot(root);
    return ensureRootDir(resolved);
}
export function parsePolicyText(text) {
    let raw;
    try {
        raw = JSON.parse(text);
    }
    catch {
        throw new ValidationError('policy file is not valid JSON');
    }
    if (typeof raw !== 'object' || raw === null) {
        throw new ValidationError('policy file is not a JSON object');
    }
    const record = raw;
    const policy = defaultPolicy();
    for (const key of POLICY_KEYS) {
        const value = record[key];
        if (value === undefined)
            continue;
        if (typeof value !== 'boolean') {
            throw new ValidationError(`policy field "${key}" must be a boolean`);
        }
        policy[key] = value;
    }
    if (typeof record.updatedAt === 'string')
        policy.updatedAt = record.updatedAt;
    return policy;
}
export function loadPolicy(root) {
    const resolved = resolveMemoryRoot(root);
    if (!existsSync(resolved))
        return defaultPolicy();
    const rootReal = realPath(resolved);
    // The policy directory is checked component-by-component like the memory
    // layout: a `policy` junction would otherwise let an external file decide
    // whether this agent may send data out.
    const dir = ensureSafeSubdir(rootReal, ['policy'], false);
    if (!dir)
        return defaultPolicy();
    const file = join(dir, 'policy.json');
    if (!existsSync(file))
        return defaultPolicy();
    return parsePolicyText(readFileVerified(file, 'policy file').toString('utf8'));
}
export function savePolicy(root, policy) {
    const base = canonicalRoot(root);
    const next = { ...policy, version: 1, updatedAt: new Date().toISOString() };
    const dir = ensureSafeSubdir(base, ['policy'], true);
    if (!dir)
        throw new ValidationError('could not create the policy directory');
    writeFileAtomic(dir, 'policy.json', `${JSON.stringify(next, null, 2)}\n`);
    return next;
}
/** Flip one switch and persist. Returns the new policy. */
export function setPolicyFlag(root, key, value) {
    if (!POLICY_KEYS.includes(key)) {
        throw new ValidationError(`unknown policy key: ${JSON.stringify(key)}`);
    }
    const current = loadPolicy(root);
    current[key] = value;
    return savePolicy(root, current);
}
/** Gate for putting memory text into a remote model request. */
export function requireCloudContext(policy, purpose) {
    if (!policy.allowCloudContext) {
        throw new PolicyError(`cloud context egress is disabled; user must enable "allowCloudContext" before ${purpose}`);
    }
}
/** Gate for sharing a card with another agent. */
export function requireCrossAgentShare(policy, purpose) {
    if (!policy.allowCrossAgentShare) {
        throw new PolicyError(`cross-agent sharing is disabled; user must enable "allowCrossAgentShare" before ${purpose}`);
    }
}
export function requireRawConversationEgress(policy, purpose) {
    if (!policy.allowRawConversationEgress) {
        throw new PolicyError(`raw conversation egress is disabled; user must enable "allowRawConversationEgress" before ${purpose}`);
    }
}
