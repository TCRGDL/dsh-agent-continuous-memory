import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { MemoryService } from '../src/core/memory-service.ts';
import { testService } from '../support/service-fixture.ts';
import { AgentLock } from '../src/core/lock.ts';
import { setPolicyFlag } from '../src/core/access-policy.ts';
import { readArchiveBounded } from '../src/backup/read-archive.ts';
import { verifyArchive } from '../src/backup/verify.ts';

const dirs: string[] = [];
const CLI = join(process.cwd(), 'src', 'cli.ts');

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-cli-'));
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function run(args: string[], cwd: string = process.cwd()): RunResult {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    cwd,
    env: { ...process.env, AGENT_MEMORY_ROOT: '' },
  });
  return { status: result.status, stdout: String(result.stdout), stderr: String(result.stderr) };
}

interface Fixture {
  root: string;
  out: string;
}

function fixture(withCard = true): Fixture {
  const root = tempDir();
  const service = testService({ root, agentId: 'agent_a' });
  service.init();
  if (withCard) {
    service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
  }
  return { root, out: join(tempDir(), 'archive.zip') };
}

describe('backup/export CLI', () => {
  test('cli_backup_create_writes_archive', () => {
    const f = fixture();
    const result = run(['backup', 'create', '--root', f.root, '--out', f.out]);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /backup written:/);
    assert.match(result.stdout, /agents: 1 {2}memories: 1/);
    assert.equal(existsSync(f.out), true);
    assert.equal(existsSync(join(f.root, '.lock')), false, 'lock must be released');
    assert.equal(verifyArchive(readFileSync(f.out), 'agentmemory-backup').valid, true);
  });

  test('cli_backup_create_rejects_existing_output', () => {
    const f = fixture();
    writeFileSync(f.out, 'existing', 'utf8');
    const result = run(['backup', 'create', '--root', f.root, '--out', f.out]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /VALIDATION/);
    assert.equal(readFileSync(f.out, 'utf8'), 'existing');
  });

  test('cli_backup_create_lock_conflict', () => {
    const f = fixture();
    const lock = AgentLock.acquire(f.root);
    try {
      const result = run(['backup', 'create', '--root', f.root, '--out', f.out]);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /LOCKED/);
      assert.equal(existsSync(f.out), false);
    } finally {
      lock.release();
    }
  });

  test('cli_backup_create_explicit_v2_and_verify', () => {
    const f = fixture();
    const created = run(['backup', 'create', '--root', f.root, '--out', f.out, '--format-version', '2']);
    assert.equal(created.status, 0, created.stderr);
    const report = verifyArchive(readArchiveBounded(f.out), 'agentmemory-backup');
    assert.equal(report.manifest?.format_version, 2);
    const verified = run(['backup', 'verify', '--file', f.out]);
    assert.equal(verified.status, 0, verified.stderr);
    assert.match(verified.stdout, /format: agentmemory-backup {2}version: 2/);
  });

  test('cli_export_create_explicit_v2_and_invalid_version', () => {
    const f = fixture();
    const created = run(['export', 'create', '--root', f.root, '--agent', 'agent_a', '--out', f.out, '--format-version', '2']);
    assert.equal(created.status, 0, created.stderr);
    const report = verifyArchive(readArchiveBounded(f.out), 'agentmemory-export');
    assert.equal(report.manifest?.format_version, 2);
    const bad = join(tempDir(), 'bad.zip');
    const invalid = run(['backup', 'create', '--root', f.root, '--out', bad, '--format-version', '1']);
    assert.equal(invalid.status, 2, invalid.stderr);
    assert.equal(existsSync(bad), false);
    const duplicate = run(['export', 'create', '--root', f.root, '--agent', 'agent_a', '--out', join(tempDir(), 'dup.zip'), '--format-version', '2', '--format-version', '3']);
    assert.equal(duplicate.status, 2, duplicate.stderr);
  });

  test('cli_backup_policy_summary_is_dynamic', () => {
    const without = fixture();
    const first = run(['backup', 'create', '--root', without.root, '--out', without.out]);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /policy: not included/);

    const withPolicy = fixture();
    setPolicyFlag(withPolicy.root, 'allowCloudContext', true);
    const second = run(['backup', 'create', '--root', withPolicy.root, '--out', withPolicy.out]);
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /policy: included \(restore requires explicit opt-in\)/);
  });

  test('cli_backup_verify_accepts_valid_archive', () => {
    const f = fixture();
    assert.equal(run(['backup', 'create', '--root', f.root, '--out', f.out]).status, 0);

    const result = run(['backup', 'verify', '--file', f.out]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /format: agentmemory-backup {2}version: 3/);
    assert.match(result.stdout, /archive entries: \d+/);
    assert.match(result.stdout, /payload files: \d+/);
    assert.match(result.stdout, /payload bytes: \d+/);
    assert.match(result.stdout, /tombstone payload: 0 bytes; deletion history: included; count 0; 0 bytes; durability (dir_sync|file_fsync_only)/);
    assert.match(result.stdout, /valid: true/);
  });

  test('cli_verify_rejects_corrupted_archive', () => {
    const f = fixture();
    assert.equal(run(['backup', 'create', '--root', f.root, '--out', f.out]).status, 0);
    const bytes = readFileSync(f.out);
    bytes[0] = 0x00;
    writeFileSync(f.out, bytes);

    const result = run(['backup', 'verify', '--file', f.out]);
    assert.equal(result.status, 3);
    assert.match(result.stderr, /\[VERIFY\]/);
  });

  test('cli_verify_does_not_require_root_or_agent', () => {
    const f = fixture();
    assert.equal(run(['export', 'create', '--root', f.root, '--agent', 'agent_a', '--out', f.out]).status, 0);

    const cwd = tempDir();
    const result = run(['export', 'verify', '--file', f.out], cwd);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /format: agentmemory-export/);
    assert.equal(existsSync(join(cwd, '.lock')), false);
    assert.deepEqual(readdirSafe(cwd), [], 'verify must not create files in the working directory');
  });

  test('cli_verify_rejects_oversized_archive_before_reading', () => {
    const file = join(tempDir(), 'big.bin');
    writeFileSync(file, Buffer.alloc(64, 0x41));

    assert.throws(
      () => readArchiveBounded(file, 16),
      { name: 'ValidationError' },
    );
  });

  test('cli_export_create_writes_outside_root', () => {
    const f = fixture();
    const result = run(['export', 'create', '--root', f.root, '--agent', 'agent_a', '--out', f.out]);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /export written:/);
    assert.match(result.stdout, /NOT an atomic snapshot/);
    assert.equal(existsSync(join(f.root, '.lock')), false, 'export must not acquire the root lock');
    assert.equal(verifyArchive(readFileSync(f.out), 'agentmemory-export').valid, true);
  });

  test('cli_export_create_aborts_when_locked', () => {
    const f = fixture();
    const lock = AgentLock.acquire(f.root);
    try {
      const result = run(['export', 'create', '--root', f.root, '--agent', 'agent_a', '--out', f.out]);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /LOCKED/);
      assert.equal(existsSync(f.out), false);
    } finally {
      lock.release();
    }
  });

  test('cli_export_create_rejects_output_inside_root', () => {
    const f = fixture();
    const inside = join(f.root, 'inside.zip');
    const result = run(['export', 'create', '--root', f.root, '--agent', 'agent_a', '--out', inside]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /VALIDATION/);
    assert.equal(existsSync(inside), false);
  });

  test('cli_usage_errors_exit_two_without_side_effects', () => {
    const f = fixture();
    const cases: Array<[string, string[]]> = [
      ['unknown-flag', ['backup', 'verify', '--root', f.root, '--file', f.out]],
      ['duplicate-flag', ['backup', 'create', '--root', f.root, '--out', f.out, '--out', f.out]],
      ['unknown-subcommand', ['backup', 'frobnicate', '--root', f.root]],
      ['missing-out', ['backup', 'create', '--root', f.root]],
      ['duplicate-subcommand', ['backup', 'create', 'verify', '--root', f.root]],
    ];
    for (const [name, args] of cases) {
      const result = run(args);
      assert.equal(result.status, 2, `${name}: ${result.stderr}`);
      assert.match(result.stderr, /USAGE/, name);
      assert.equal(existsSync(f.out), false, name);
      assert.equal(existsSync(join(f.root, '.lock')), false, `${name}: no lock may be created`);
    }
  });

  test('cli_help_lists_backup_and_export', () => {
    const root = tempDir();
    const result = run(['help', '--root', root]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /backup {3}create/);
    assert.match(result.stdout, /backup {3}verify/);
    assert.match(result.stdout, /export {3}create/);
    assert.match(result.stdout, /not an atomic snapshot/);
  });

  test('cli_strict_command_missing_flag_value_exits_two', () => {
    const f = fixture();
    const result = run(['backup', 'create', '--root', f.root, '--out']);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /USAGE/);
    assert.equal(existsSync(f.out), false);
    assert.equal(existsSync(join(f.root, '.lock')), false);
  });

  test('cli_strict_command_flag_value_cannot_be_another_flag', () => {
    const f = fixture();
    const result = run(['backup', 'create', '--root', '--out', f.out]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /USAGE/);
    assert.equal(existsSync(f.out), false);
    assert.equal(existsSync(join(f.root, '.lock')), false);
  });

  test('cli_verify_rejects_symlinked_archive', (t) => {
    const f = fixture();
    assert.equal(run(['backup', 'create', '--root', f.root, '--out', f.out]).status, 0);
    const link = join(tempDir(), 'linked.zip');
    try {
      symlinkSync(f.out, link);
    } catch {
      return t.skip('cannot create file links in this environment');
    }

    const result = run(['backup', 'verify', '--file', link]);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /INTEGRITY/);
  });
});

function readdirSafe(dir: string): string[] {
  return readdirSync(dir);
}
