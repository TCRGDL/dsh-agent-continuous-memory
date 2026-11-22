import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { sha256 } from '../src/core/hash.ts';
import { createZip } from '../src/review/zip.ts';
import { testService } from '../support/service-fixture.ts';

/**
 * CLI `verify` 的参数化集成覆盖：Backup 与 Export 的 v1 / v2 / v3 三条路径。
 *
 * 为什么需要这个文件：`cli-backup-export.test.ts` 只对 v3 与 v2 断言了
 * `format ... version: N`，没有覆盖 v1，也没有对 v2 的 ledger 摘要做断言。
 * 任务书 §9.6 要求三种版本都能通过 CLI 正确显示版本与账本摘要。
 *
 * v1 只能由 fixture 构造（CLI 拒绝 `--format-version 1` 创建）；
 * v2 / v3 用真实创建路径，避免手写 manifest 掩盖生产分支。
 */

const dirs: string[] = [];
const CLI = join(process.cwd(), 'src', 'cli.ts');

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-cli-verify-'));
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

function run(args: string[]): RunResult {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    cwd: process.cwd(),
    env: { ...process.env, AGENT_MEMORY_ROOT: '' },
  });
  return { status: result.status, stdout: String(result.stdout), stderr: String(result.stderr) };
}

interface Payload {
  name: string;
  data: Buffer;
}

function fileRecords(items: Payload[]) {
  return items.map((item) => ({ path: item.name, bytes: item.data.length, sha256: sha256(item.data) }));
}

function zipWithManifest(manifest: Record<string, unknown>, payload: Payload[]): Buffer {
  return createZip([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest), 'utf8') },
    ...payload,
  ]);
}

/** v1 Backup：唯一合法来源是 fixture（生产 CLI 明确拒绝创建 v1）。 */
function v1BackupArchive(): Buffer {
  const payload: Payload[] = [
    {
      name: 'snapshot/agents/agent_a/memories/mem-20260101-000001-aaaaaa.md',
      data: Buffer.from('card one', 'utf8'),
    },
    { name: 'snapshot/policy/policy.json', data: Buffer.from('{"version":1}', 'utf8') },
    { name: 'snapshot/tombstones.jsonl', data: Buffer.from('', 'utf8') },
  ];
  return zipWithManifest(
    {
      format: 'agentmemory-backup',
      format_version: 1,
      created_at: '2026-11-02T00:00:00.000Z',
      snapshot_scope: 'memory_root',
      snapshot_mode: 'exclusive_root_lock',
      agents: [{ agent_id: 'agent_a', memory_count: 1, legacy_count: 0, v1_count: 1 }],
      files: fileRecords(payload),
      indexes: 'omitted_rebuild_on_restore',
      runtime_lock: 'omitted',
      policy: { included: true, restore_requires_explicit_opt_in: true },
      deletion_ledger: { status: 'unavailable_in_1a', complete: false, tombstone_count: 0 },
      attachments: 'not_supported_in_1a',
    },
    payload,
  );
}

/** v1 Export：同上，只能由 fixture 构造。 */
function v1ExportArchive(): Buffer {
  const payload: Payload[] = [
    { name: 'memories.jsonl', data: Buffer.from('{"record_format":"v1"}\n', 'utf8') },
    { name: 'tombstones.jsonl', data: Buffer.from('', 'utf8') },
  ];
  return zipWithManifest(
    {
      format: 'agentmemory-export',
      format_version: 1,
      created_at: '2026-11-02T00:00:00.000Z',
      source_agent_id: 'agent_a',
      snapshot_mode: 'optimistic_double_scan',
      memory_count: 1,
      legacy_count: 0,
      v1_count: 1,
      status_counts: { active: 1, superseded: 0, archived: 0 },
      files: fileRecords(payload),
      deletion_ledger: { status: 'unavailable_in_1a', complete: false, tombstone_count: 0 },
      attachments: 'not_supported_in_1a',
      relationships: 'not_supported_in_1a',
      policy: 'not_exported',
    },
    payload,
  );
}

function seedRoot(): string {
  const root = tempDir();
  const service = testService({ root, agentId: 'agent_a' });
  service.init();
  service.create({ contentClass: 'distilled', kind: 'event', title: 'card', body: 'body' });
  return root;
}

function createRealBackup(formatVersion?: 2 | 3): string {
  const root = seedRoot();
  const out = join(tempDir(), 'backup.zip');
  const args = ['backup', 'create', '--root', root, '--out', out];
  if (formatVersion !== undefined) args.push('--format-version', String(formatVersion));
  const created = run(args);
  assert.equal(created.status, 0, created.stderr);
  return out;
}

function createRealExport(formatVersion?: 2 | 3): string {
  const root = seedRoot();
  const out = join(tempDir(), 'export.zip');
  const args = ['export', 'create', '--root', root, '--agent', 'agent_a', '--out', out];
  if (formatVersion !== undefined) args.push('--format-version', String(formatVersion));
  const created = run(args);
  assert.equal(created.status, 0, created.stderr);
  return out;
}

function writeFixture(bytes: Buffer, name: string): string {
  const file = join(tempDir(), name);
  writeFileSync(file, bytes);
  return file;
}

const EMPTY_LEDGER = /deletion history: unavailable_in_1a/;
const INCLUDED_EMPTY_LEDGER =
  /deletion history: included; count 0; 0 bytes; durability (dir_sync|file_fsync_only)/;

describe('CLI verify matrix: backup v1/v2/v3', () => {
  const cases: Array<{ version: 1 | 2 | 3; file: () => string; ledger: RegExp }> = [
    { version: 1, file: () => writeFixture(v1BackupArchive(), 'backup-v1.zip'), ledger: EMPTY_LEDGER },
    { version: 2, file: () => createRealBackup(2), ledger: EMPTY_LEDGER },
    { version: 3, file: () => createRealBackup(), ledger: INCLUDED_EMPTY_LEDGER },
  ];

  for (const item of cases) {
    test(`cli_verify_backup_v${item.version}_reports_version_and_ledger`, () => {
      const file = item.file();
      const result = run(['backup', 'verify', '--file', file]);

      assert.equal(result.status, 0, result.stderr);
      assert.match(
        result.stdout,
        new RegExp(`format: agentmemory-backup {2}version: ${item.version}`),
        'CLI must print the archive version it just verified',
      );
      assert.match(result.stdout, item.ledger, 'CLI must print the ledger summary for this version');
      assert.match(result.stdout, /valid: true/);
    });
  }
});

describe('CLI verify matrix: export v1/v2/v3', () => {
  const cases: Array<{ version: 1 | 2 | 3; file: () => string; ledger: RegExp }> = [
    { version: 1, file: () => writeFixture(v1ExportArchive(), 'export-v1.zip'), ledger: EMPTY_LEDGER },
    { version: 2, file: () => createRealExport(2), ledger: EMPTY_LEDGER },
    { version: 3, file: () => createRealExport(), ledger: INCLUDED_EMPTY_LEDGER },
  ];

  for (const item of cases) {
    test(`cli_verify_export_v${item.version}_reports_version_and_ledger`, () => {
      const file = item.file();
      const result = run(['export', 'verify', '--file', file]);

      assert.equal(result.status, 0, result.stderr);
      assert.match(
        result.stdout,
        new RegExp(`format: agentmemory-export {2}version: ${item.version}`),
        'CLI must print the archive version it just verified',
      );
      assert.match(result.stdout, item.ledger, 'CLI must print the ledger summary for this version');
      assert.match(result.stdout, /valid: true/);
    });
  }
});
