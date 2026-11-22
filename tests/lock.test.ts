import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { AgentLock, breakLock, lockStatus } from '../src/core/lock.ts';
import { createFaultFsOps, nodeFsOps } from '../src/core/fsops.ts';

const dirs: string[] = [];

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-lock-'));
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function lockPath(root: string): string {
  return join(root, '.lock');
}

describe('single-writer lock', () => {
  test('lock_records_pid_and_nonce', () => {
    const root = tempRoot();
    const lock = AgentLock.acquire(root, { command: 'write' });
    try {
      const info = JSON.parse(readFileSync(lockPath(root), 'utf8'));
      assert.equal(info.version, 1);
      assert.equal(info.pid, process.pid);
      assert.equal(info.command, 'write');
      assert.match(info.nonce, /^[0-9a-f]{16}$/);
      assert.equal(new Date(info.acquiredAt).toISOString(), info.acquiredAt);
    } finally {
      assert.equal(lock.release(), true);
    }
    assert.equal(existsSync(lockPath(root)), false);
  });

  test('second_writer_rejected', () => {
    const root = tempRoot();
    const first = AgentLock.acquire(root);
    try {
      assert.throws(() => AgentLock.acquire(root), { name: 'LockError' });
      assert.throws(
        () => AgentLock.acquire(root),
        (error: Error) => error.message.includes(String(process.pid)),
      );
    } finally {
      first.release();
    }
  });

  test('empty_lock_file_is_not_auto_deleted', () => {
    const root = tempRoot();
    writeFileSync(lockPath(root), '', 'utf8');

    assert.throws(
      () => AgentLock.acquire(root, { attempts: 3, delayMs: 1 }),
      { name: 'LockError' },
    );
    assert.equal(existsSync(lockPath(root)), true, 'the lock file must survive');
    assert.equal(readFileSync(lockPath(root), 'utf8'), '');
  });

  test('stale_lock_is_not_removed_by_age', () => {
    const root = tempRoot();
    const stale = {
      version: 1,
      pid: 999999,
      host: 'somewhere-else',
      nonce: '0011223344556677',
      acquiredAt: '2000-01-01T00:00:00.000Z',
    };
    writeFileSync(lockPath(root), `${JSON.stringify(stale)}\n`, 'utf8');
    const before = readFileSync(lockPath(root));

    assert.throws(() => AgentLock.acquire(root), { name: 'LockError' });
    assert.ok(readFileSync(lockPath(root)).equals(before), 'a stale lock is never deleted automatically');

    const status = lockStatus(root);
    assert.equal(status.held, true);
    assert.equal(status.info?.pid, 999999);
    assert.equal(status.pidAlive, false, 'the status may report a dead pid, but does not act on it');
  });

  test('lock_status_reports_holder', () => {
    const root = tempRoot();
    const lock = AgentLock.acquire(root);
    const held = lockStatus(root);
    assert.equal(held.held, true);
    assert.equal(held.info?.nonce, lock.info.nonce);
    assert.equal(held.pidAlive, true);

    lock.release();
    assert.equal(lockStatus(root).held, false);
  });

  test('release_does_not_remove_a_replaced_lock', () => {
    const root = tempRoot();
    const lock = AgentLock.acquire(root);
    const parked = `${lockPath(root)}.parked`;
    renameSync(lockPath(root), parked);
    writeFileSync(lockPath(root), 'someone else', 'utf8');

    assert.equal(lock.release(), false);
    assert.equal(readFileSync(lockPath(root), 'utf8'), 'someone else');
  });

  test('lock_break_requires_confirmation', () => {
    const root = tempRoot();
    const lock = AgentLock.acquire(root);

    assert.throws(() => breakLock(root, {}), { name: 'ValidationError' });
    assert.throws(() => breakLock(root, { force: true }), { name: 'ValidationError' });
    assert.throws(() => breakLock(root, { force: true, reason: '   ' }), { name: 'ValidationError' });
    assert.equal(existsSync(lockPath(root)), true, 'a refused break must not touch the lock');

    const broken = breakLock(root, { force: true, reason: 'the other process crashed' });
    assert.equal(broken.held, true);
    assert.equal(existsSync(lockPath(root)), false);
    lock.release(); // the old handle is stale now; release must not throw

    const again = AgentLock.acquire(root);
    again.release();
  });

  test('cli_second_instance_is_rejected', (t) => {
    const root = tempRoot();
    const lock = AgentLock.acquire(root);
    const cli = join(process.cwd(), 'src', 'cli.ts');
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [cli, ...args, '--root', root, '--agent', 'agent_a'], {
        encoding: 'utf8',
        env: { ...process.env, AGENT_MEMORY_ROOT: root },
      });

    try {
      const blocked = run('list');
      if (blocked.error) return t.skip(`cannot spawn node here: ${blocked.error.message}`);
      assert.equal(blocked.status, 1);
      assert.match(String(blocked.stderr), /LOCKED/);
    } finally {
      lock.release();
    }

    const allowed = run('list');
    assert.equal(allowed.status, 0, String(allowed.stderr));
  });

  test('lock_break_does_not_remove_replacement_lock', () => {
    const root = tempRoot();
    const first = AgentLock.acquire(root);

    const replacement = {
      version: 1,
      pid: process.pid,
      host: 'replacement-host',
      nonce: 'ffffffffffffffff',
      acquiredAt: new Date().toISOString(),
    };
    const parked = `${lockPath(root)}.parked`;
    renameSync(lockPath(root), parked);
    writeFileSync(lockPath(root), `${JSON.stringify(replacement)}\n`, 'utf8');

    assert.throws(
      () =>
        breakLock(root, { force: true, reason: 'stale lock', expectedNonce: first.info.nonce }),
      { name: 'LockError' },
    );
    assert.equal(existsSync(lockPath(root)), true, 'the replacement lock must survive');
    assert.equal(lockStatus(root).info?.nonce, replacement.nonce);

    first.release(); // stale identity: must not delete the replacement either
    assert.equal(lockStatus(root).info?.nonce, replacement.nonce);
  });

  test('lock_break_reports_lock_changed_since_inspection', () => {
    const root = tempRoot();
    const first = AgentLock.acquire(root);

    const parked = `${lockPath(root)}.parked`;
    renameSync(lockPath(root), parked);
    writeFileSync(
      lockPath(root),
      `${JSON.stringify({
        version: 1,
        pid: process.pid,
        host: 'other',
        nonce: '0000000000000000',
        acquiredAt: new Date().toISOString(),
      })}\n`,
      'utf8',
    );

    assert.throws(
      () =>
        breakLock(root, { force: true, reason: 'cleanup', expectedNonce: first.info.nonce }),
      (error: Error) => {
        assert.equal(error.name, 'LockError');
        assert.match(error.message, /changed since it was inspected/);
        return true;
      },
    );
    first.release();
  });

  test('cli_policy_set_is_blocked_by_existing_root_lock', (t) => {
    const root = tempRoot();
    const lock = AgentLock.acquire(root);
    const cli = join(process.cwd(), 'src', 'cli.ts');
    try {
      const blocked = spawnSync(
        process.execPath,
        [cli, 'policy', '--root', root, '--set', 'allowCloudContext=true'],
        { encoding: 'utf8', env: { ...process.env, AGENT_MEMORY_ROOT: root } },
      );
      if (blocked.error) return t.skip(`cannot spawn node here: ${blocked.error.message}`);
      assert.equal(blocked.status, 1);
      assert.match(String(blocked.stderr), /LOCKED/);
    } finally {
      lock.release();
    }
  });

  test('cli_policy_query_uses_root_lock', (t) => {
    const root = tempRoot();
    const lock = AgentLock.acquire(root);
    const cli = join(process.cwd(), 'src', 'cli.ts');
    try {
      const blocked = spawnSync(process.execPath, [cli, 'policy', '--root', root], {
        encoding: 'utf8',
        env: { ...process.env, AGENT_MEMORY_ROOT: root },
      });
      if (blocked.error) return t.skip(`cannot spawn node here: ${blocked.error.message}`);
      assert.equal(blocked.status, 1);
      assert.match(String(blocked.stderr), /LOCKED/);
    } finally {
      lock.release();
    }
  });

  test('cli_lock_break_warns_when_holder_alive', (t) => {
    const root = tempRoot();
    AgentLock.acquire(root);
    const cli = join(process.cwd(), 'src', 'cli.ts');
    const result = spawnSync(
      process.execPath,
      [cli, 'lock', 'break', '--root', root, '--force', '--reason', 'operator confirmed'],
      { encoding: 'utf8', env: { ...process.env, AGENT_MEMORY_ROOT: root } },
    );
    if (result.error) return t.skip(`cannot spawn node here: ${result.error.message}`);

    assert.equal(result.status, 0, String(result.stderr));
    assert.match(String(result.stdout), /reason: operator confirmed/);
    assert.match(String(result.stderr), /appears to be alive/);
  });

  test('lock_acquire_fails_closed_when_identity_cannot_be_verified', () => {
    const root = tempRoot();
    const ops = createFaultFsOps(nodeFsOps, [
      { op: 'fstat', at: 1, error: Object.assign(new Error('injected fstat failure'), { code: 'EIO' }) },
    ]);

    assert.throws(
      () => AgentLock.acquire(root, { fsOps: ops }),
      (error: Error) => {
        assert.equal(error.name, 'LockError');
        assert.match(error.message, /identity could not be verified/);
        return true;
      },
    );

    assert.equal(existsSync(lockPath(root)), true, 'the created file is kept for diagnosis');
    rmSync(lockPath(root));
    const recovered = AgentLock.acquire(root);
    assert.equal(recovered.release(), true);
  });

  test('cli_lock_status_accepts_documented_flag_first_order', (t) => {
    const root = tempRoot();
    const cli = join(process.cwd(), 'src', 'cli.ts');
    const result = spawnSync(process.execPath, [cli, 'lock', '--root', root, 'status'], {
      encoding: 'utf8',
      env: { ...process.env, AGENT_MEMORY_ROOT: root },
    });
    if (result.error) return t.skip(`cannot spawn node here: ${result.error.message}`);

    assert.equal(result.status, 0, String(result.stderr));
    assert.match(String(result.stdout), /"held"/);
  });

  test('cli_lock_break_accepts_documented_flag_first_order', (t) => {
    const root = tempRoot();
    AgentLock.acquire(root);
    const cli = join(process.cwd(), 'src', 'cli.ts');
    const result = spawnSync(
      process.execPath,
      [cli, 'lock', '--root', root, 'break', '--force', '--reason', 'documented order'],
      { encoding: 'utf8', env: { ...process.env, AGENT_MEMORY_ROOT: root } },
    );
    if (result.error) return t.skip(`cannot spawn node here: ${result.error.message}`);

    assert.equal(result.status, 0, String(result.stderr));
    assert.equal(existsSync(lockPath(root)), false);
  });

  test('cli_lock_break_requires_force_and_reason', (t) => {
    const root = tempRoot();
    AgentLock.acquire(root);
    const cli = join(process.cwd(), 'src', 'cli.ts');
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [cli, ...args, '--root', root], {
        encoding: 'utf8',
        env: { ...process.env, AGENT_MEMORY_ROOT: root },
      });

    const noForce = run('lock', 'break', '--reason', 'testing');
    if (noForce.error) return t.skip(`cannot spawn node here: ${noForce.error.message}`);
    assert.equal(noForce.status, 1);
    assert.match(String(noForce.stderr), /--force/);

    const noReason = run('lock', 'break', '--force');
    assert.equal(noReason.status, 1);
    assert.match(String(noReason.stderr), /--reason/);

    const broken = run('lock', 'break', '--force', '--reason', 'testing');
    assert.equal(broken.status, 0, String(broken.stderr));

    const status = run('lock', 'status');
    assert.equal(status.status, 0);
    assert.match(String(status.stdout), /"held": false/);
  });
});
