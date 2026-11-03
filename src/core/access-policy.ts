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
import { PolicyError, ValidationError } from './errors.ts';
import { resolveMemoryRoot } from './paths.ts';
import {
  ensureRootDir,
  ensureSafeSubdir,
  readFileVerified,
  realPath,
  writeFileAtomic,
} from './fs-safe.ts';
import type { Policy, PolicyKey } from './memory-types.ts';

/** Lowercase, 2..32 chars, no separators, no dots — nothing that can traverse. */
export const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;

/**
 * Fixed shape so ids are greppable and can never contain a path separator.
 * Exactly two accepted suffix lengths: 4 (early cards) and 6 (current
 * generator). Nothing in between, so the rule stays a whitelist rather than a
 * range reserved "just in case".
 */
export const MEMORY_ID_RE = /^mem-\d{8}-\d{6}-(?:[a-z0-9]{4}|[a-z0-9]{6})$/;

export function assertAgentId(agentId: unknown): string {
  if (typeof agentId !== 'string' || !AGENT_ID_RE.test(agentId)) {
    throw new ValidationError(
      `invalid agent id: ${JSON.stringify(agentId)} (expected ${AGENT_ID_RE})`,
    );
  }
  return agentId;
}

export function assertMemoryId(memoryId: unknown): string {
  if (typeof memoryId !== 'string' || !MEMORY_ID_RE.test(memoryId)) {
    throw new ValidationError(
      `invalid memory id: ${JSON.stringify(memoryId)} (expected ${MEMORY_ID_RE})`,
    );
  }
  return memoryId;
}

/** True when `child` is `parent` or lives underneath it. */
export function isInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  if (rel === '') return true;
  if (isAbsolute(rel)) return false;
  return rel.split(sep)[0] !== '..';
}

const POLICY_KEYS: readonly PolicyKey[] = [
  'allowCloudContext',
  'allowCrossAgentShare',
  'allowRawConversationEgress',
  'allowForwardShared',
];

export function defaultPolicy(now: Date = new Date()): Policy {
  return {
    version: 1,
    allowCloudContext: false,
    allowCrossAgentShare: false,
    allowRawConversationEgress: false,
    allowForwardShared: false,
    updatedAt: now.toISOString(),
  };
}

function canonicalRoot(root?: string): string {
  const resolved = resolveMemoryRoot(root);
  return ensureRootDir(resolved);
}

export function parsePolicyText(text: string): Policy {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ValidationError('policy file is not valid JSON');
  }
  if (typeof raw !== 'object' || raw === null) {
    throw new ValidationError('policy file is not a JSON object');
  }

  const record = raw as Record<string, unknown>;
  const policy = defaultPolicy();
  for (const key of POLICY_KEYS) {
    const value = record[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') {
      throw new ValidationError(`policy field "${key}" must be a boolean`);
    }
    policy[key] = value;
  }
  if (typeof record.updatedAt === 'string') policy.updatedAt = record.updatedAt;
  return policy;
}

export function loadPolicy(root?: string): Policy {
  const resolved = resolveMemoryRoot(root);
  if (!existsSync(resolved)) return defaultPolicy();

  const rootReal = realPath(resolved);
  // The policy directory is checked component-by-component like the memory
  // layout: a `policy` junction would otherwise let an external file decide
  // whether this agent may send data out.
  const dir = ensureSafeSubdir(rootReal, ['policy'], false);
  if (!dir) return defaultPolicy();

  const file = join(dir, 'policy.json');
  if (!existsSync(file)) return defaultPolicy();

  return parsePolicyText(readFileVerified(file, 'policy file').toString('utf8'));
}

export function savePolicy(root: string | undefined, policy: Policy): Policy {
  const base = canonicalRoot(root);
  const next: Policy = { ...policy, version: 1, updatedAt: new Date().toISOString() };
  const dir = ensureSafeSubdir(base, ['policy'], true);
  if (!dir) throw new ValidationError('could not create the policy directory');
  writeFileAtomic(dir, 'policy.json', `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

/** Flip one switch and persist. Returns the new policy. */
export function setPolicyFlag(root: string | undefined, key: PolicyKey, value: boolean): Policy {
  if (!POLICY_KEYS.includes(key)) {
    throw new ValidationError(`unknown policy key: ${JSON.stringify(key)}`);
  }
  const current = loadPolicy(root);
  current[key] = value;
  return savePolicy(root, current);
}

/** Gate for putting memory text into a remote model request. */
export function requireCloudContext(policy: Policy, purpose: string): void {
  if (!policy.allowCloudContext) {
    throw new PolicyError(
      `cloud context egress is disabled; user must enable "allowCloudContext" before ${purpose}`,
    );
  }
}

/** Gate for sharing a card with another agent. */
export function requireCrossAgentShare(policy: Policy, purpose: string): void {
  if (!policy.allowCrossAgentShare) {
    throw new PolicyError(
      `cross-agent sharing is disabled; user must enable "allowCrossAgentShare" before ${purpose}`,
    );
  }
}

export function requireRawConversationEgress(policy: Policy, purpose: string): void {
  if (!policy.allowRawConversationEgress) {
    throw new PolicyError(
      `raw conversation egress is disabled; user must enable "allowRawConversationEgress" before ${purpose}`,
    );
  }
}
