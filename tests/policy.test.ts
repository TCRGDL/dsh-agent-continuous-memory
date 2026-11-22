import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { defaultPolicy, loadPolicy, savePolicy, setPolicyFlag, requireCloudContext, requireCrossAgentShare } from '../src/core/access-policy.ts';

const roots: string[] = [];

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-policy-'));
  roots.push(dir);
  return dir;
}

after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

describe('authorization policy', () => {
  test('defaults deny every egress path', () => {
    const policy = defaultPolicy();
    assert.equal(policy.allowCloudContext, false);
    assert.equal(policy.allowCrossAgentShare, false);
    assert.equal(policy.allowRawConversationEgress, false);
    assert.equal(policy.allowForwardShared, false);
  });

  test('missing policy file yields defaults, saved policy is reloaded', () => {
    const root = tempRoot();
    assert.equal(loadPolicy(root).allowCloudContext, false);

    savePolicy(root, { ...defaultPolicy(), allowCloudContext: true });
    assert.equal(loadPolicy(root).allowCloudContext, true);
  });

  test('one switch can be flipped without disturbing the others', () => {
    const root = tempRoot();
    const updated = setPolicyFlag(root, 'allowCrossAgentShare', true);
    assert.equal(updated.allowCrossAgentShare, true);
    assert.equal(updated.allowCloudContext, false);
    assert.equal(loadPolicy(root).allowCrossAgentShare, true);
    assert.throws(() => setPolicyFlag(root, 'nonsense' as never, true), { name: 'ValidationError' });
  });

  test('a linked policy directory is refused instead of loaded', (t) => {
    const root = tempRoot();
    const outside = mkdtempSync(join(tmpdir(), 'acm-policy-out-'));
    roots.push(outside);

    writeFileSync(
      join(outside, 'policy.json'),
      JSON.stringify({
        version: 1,
        allowCloudContext: true,
        allowCrossAgentShare: true,
        allowRawConversationEgress: true,
        allowForwardShared: true,
        updatedAt: new Date().toISOString(),
      }),
      'utf8',
    );

    try {
      symlinkSync(outside, join(root, 'policy'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return t.skip('cannot create directory links here');
    }

    assert.throws(() => loadPolicy(root), { name: 'SecurityError' });
  });

  test('cloud context is gated by the policy, not by the caller', () => {
    assert.throws(() => requireCloudContext(defaultPolicy(), 'sending memory to a model'), {
      name: 'PolicyError',
    });
    assert.doesNotThrow(() =>
      requireCloudContext({ ...defaultPolicy(), allowCloudContext: true }, 'sending memory to a model'),
    );
    assert.throws(() => requireCrossAgentShare(defaultPolicy(), 'sharing a card'), {
      name: 'PolicyError',
    });
  });
});
