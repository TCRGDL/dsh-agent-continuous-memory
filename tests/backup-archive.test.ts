import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { describe, test } from 'node:test';
import { sha256 } from '../src/core/hash.ts';
import { createZip } from '../src/review/zip.ts';
import { ARCHIVE_LIMITS } from '../src/backup/archive.ts';
import { findDuplicateJsonKey, verifyArchive } from '../src/backup/verify.ts';

interface Payload {
  name: string;
  data: Buffer;
}

const CARD = 'snapshot/agents/agent_a/memories/mem-20260101-000001-aaaaaa.md';

function backupPayload(): Payload[] {
  return [
    { name: CARD, data: Buffer.from('card one', 'utf8') },
    { name: 'snapshot/policy/policy.json', data: Buffer.from('{"version":1}', 'utf8') },
    { name: 'snapshot/tombstones.jsonl', data: Buffer.from('', 'utf8') },
  ];
}

function exportPayload(): Payload[] {
  return [
    { name: 'memories.jsonl', data: Buffer.from('{"record_format":"v1"}\n', 'utf8') },
    { name: 'tombstones.jsonl', data: Buffer.from('', 'utf8') },
  ];
}

function fileRecords(items: Payload[]) {
  return items.map((item) => ({ path: item.name, bytes: item.data.length, sha256: sha256(item.data) }));
}

function backupManifest(items: Payload[]): Record<string, unknown> {
  return {
    format: 'agentmemory-backup',
    format_version: 1,
    created_at: '2026-11-02T00:00:00.000Z',
    snapshot_scope: 'memory_root',
    snapshot_mode: 'exclusive_root_lock',
    agents: [{ agent_id: 'agent_a', memory_count: 1, legacy_count: 0, v1_count: 1 }],
    files: fileRecords(items),
    indexes: 'omitted_rebuild_on_restore',
    runtime_lock: 'omitted',
    policy: { included: true, restore_requires_explicit_opt_in: true },
    deletion_ledger: { status: 'unavailable_in_1a', complete: false, tombstone_count: 0 },
    attachments: 'not_supported_in_1a',
  };
}

function exportManifest(items: Payload[]): Record<string, unknown> {
  return {
    format: 'agentmemory-export',
    format_version: 1,
    created_at: '2026-11-02T00:00:00.000Z',
    source_agent_id: 'agent_a',
    snapshot_mode: 'optimistic_double_scan',
    memory_count: 1,
    legacy_count: 0,
    v1_count: 1,
    status_counts: { active: 1, superseded: 0, archived: 0 },
    files: fileRecords(items),
    deletion_ledger: { status: 'unavailable_in_1a', complete: false, tombstone_count: 0 },
    attachments: 'not_supported_in_1a',
    relationships: 'not_supported_in_1a',
    policy: 'not_exported',
  };
}

function zipWithManifest(
  manifest: Record<string, unknown> | string,
  payload: Payload[],
): Buffer {
  const text = typeof manifest === 'string' ? manifest : JSON.stringify(manifest);
  return createZip([
    { name: 'manifest.json', data: Buffer.from(text, 'utf8') },
    ...payload.map((item) => ({ name: item.name, data: item.data })),
  ]);
}

function backupZip(mutate?: (manifest: Record<string, unknown>) => void): Buffer {
  const payload = backupPayload();
  const manifest = backupManifest(payload);
  mutate?.(manifest);
  return zipWithManifest(manifest, payload);
}

function exportZip(mutate?: (manifest: Record<string, unknown>) => void): Buffer {
  const payload = exportPayload();
  const manifest = exportManifest(payload);
  mutate?.(manifest);
  return zipWithManifest(manifest, payload);
}

interface RawEntry {
  name?: string;
  nameBytes?: Buffer;
  data: Buffer;
  method?: number;
  flags?: number;
  localVersion?: number;
  centralVersion?: number;
  versionMadeBy?: number;
  diskStart?: number;
  internalAttributes?: number;
  externalAttributes?: number;
}

function rawZip(
  entries: RawEntry[],
  options: { zip64?: boolean; comment?: Buffer; prepend?: number } = {},
): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = options.prepend ?? 0;

  for (const entry of entries) {
    const nameBytes = entry.nameBytes ?? Buffer.from(entry.name ?? 'a.txt', 'utf8');
    const method = entry.method ?? 0;
    const flags = entry.flags ?? 0x0800;
    const localVersion = entry.localVersion ?? 20;
    const centralVersion = entry.centralVersion ?? 20;
    const versionMadeBy = entry.versionMadeBy ?? 20;
    const diskStart = entry.diskStart ?? 0;
    const internalAttributes = entry.internalAttributes ?? 0;
    const externalAttributes = entry.externalAttributes ?? 0;
    const stored = method === 0 ? entry.data : deflateRawSync(entry.data);
    const crc = crc32(entry.data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(localVersion, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, stored);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(versionMadeBy, 4);
    central.writeUInt16LE(centralVersion, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(diskStart, 34);
    central.writeUInt16LE(internalAttributes, 36);
    central.writeUInt32LE(externalAttributes, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);

    offset += 30 + nameBytes.length + stored.length;
  }

  const centralBuffer = Buffer.concat(centrals);
  const prefix: Buffer[] = [];
  if (options.zip64) {
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    prefix.push(locator);
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuffer.length, 12);
  end.writeUInt32LE(offset, 16);
  const comment = options.comment ?? Buffer.alloc(0);
  end.writeUInt16LE(comment.length, 20);
  return Buffer.concat([
    Buffer.alloc(options.prepend ?? 0),
    ...locals,
    centralBuffer,
    ...prefix,
    end,
    comment,
  ]);
}

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let k = 0; k < 8; k += 1) {
      crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function eocdOffset(zip: Buffer): number {
  return zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
}

/** Shift every recorded offset by `delta` so a prepended buffer stays "valid". */
function shiftOffsets(zip: Buffer, delta: number): Buffer {
  const copy = Buffer.from(zip);
  const eocd = eocdOffset(copy);
  const centralOffset = copy.readUInt32LE(eocd + 16);
  let cursor = centralOffset;
  const count = copy.readUInt16LE(eocd + 10);
  copy.writeUInt32LE(eocd + delta, eocd + 16);
  for (let i = 0; i < count; i += 1) {
    const nameLength = copy.readUInt16LE(cursor + 28);
    copy.writeUInt32LE(copy.readUInt32LE(cursor + 42) + delta, cursor + 42);
    cursor += 46 + nameLength;
  }
  return copy;
}

describe('backup archive verification', () => {
  test('archive_verify_accepts_our_stored_zip_format', () => {
    const report = verifyArchive(backupZip(), 'agentmemory-backup');
    assert.equal(report.valid, true, report.errors.join('; '));
  });

  test('archive_verify_rejects_missing_manifest', () => {
    const payload = backupPayload();
    const report = verifyArchive(zipWithManifest('{}', payload), 'agentmemory-backup');
    assert.equal(report.valid, false);
    assert.match(report.errors.join(' '), /format must be/);
  });

  test('archive_verify_rejects_manifest_hash_mismatch', () => {
    const report = verifyArchive(
      backupZip((manifest) => {
        (manifest['files'] as Array<{ sha256: string }>)[0]!.sha256 = '0'.repeat(64);
      }),
      'agentmemory-backup',
    );
    assert.equal(report.valid, false);
    assert.match(report.errors.join(' '), /sha256 mismatch/);
  });

  test('archive_verify_reports_missing_or_extra_payload_files', () => {
    const report = verifyArchive(
      backupZip((manifest) => {
        manifest['files'] = (manifest['files'] as unknown[]).slice(0, 1);
      }),
      'agentmemory-backup',
    );
    assert.equal(report.valid, false);
    assert.match(report.errors.join(' '), /not listed in manifest/);
  });

  test('archive_verify_rejects_unparsed_central_directory_entry', () => {
    const zip = backupZip();
    const eocd = eocdOffset(zip);
    const count = zip.readUInt16LE(eocd + 10);
    assert.ok(count > 1);
    zip.writeUInt16LE(count - 1, eocd + 8);
    zip.writeUInt16LE(count - 1, eocd + 10);

    const report = verifyArchive(zip, 'agentmemory-backup');
    assert.equal(report.valid, false);
    assert.match(report.errors.join(' '), /unparsed records|central directory/);
  });

  test('archive_verify_rejects_central_directory_size_mismatch', () => {
    const zip = backupZip();
    const eocd = eocdOffset(zip);
    zip.writeUInt32LE(zip.readUInt32LE(eocd + 12) - 1, eocd + 12);
    const report = verifyArchive(zip, 'agentmemory-backup');
    assert.equal(report.valid, false);
  });

  test('archive_verify_rejects_prepended_data', () => {
    const zip = backupZip();
    const prefix = Buffer.alloc(8, 0x41);
    const prepended = Buffer.concat([prefix, shiftOffsets(zip, prefix.length)]);
    const report = verifyArchive(prepended, 'agentmemory-backup');
    assert.equal(report.valid, false);
  });

  test('archive_verify_rejects_archive_comments', () => {
    const payload = backupPayload();
    const zip = rawZip(
      [
        {
          name: 'manifest.json',
          data: Buffer.from(JSON.stringify(backupManifest(payload)), 'utf8'),
        },
        ...payload,
      ],
      { comment: Buffer.from('hello') },
    );
    const report = verifyArchive(zip, 'agentmemory-backup');
    assert.equal(report.valid, false);
  });

  test('archive_verify_rejects_deflate_entry', () => {
    const report = verifyArchive(
      rawZip([{ name: 'a.txt', data: Buffer.from('hello'), method: 8 }]),
      'agentmemory-backup',
    );
    assert.equal(report.valid, false);
    assert.match(report.errors.join(' '), /compression method/);
  });

  test('archive_verify_rejects_encrypted_entry', () => {
    const report = verifyArchive(
      rawZip([{ name: 'a.txt', data: Buffer.from('hello'), flags: 0x0801 }]),
      'agentmemory-backup',
    );
    assert.equal(report.valid, false);
    assert.match(report.errors.join(' '), /flags/);
  });

  test('archive_verify_rejects_zip64_archive', () => {
    const report = verifyArchive(
      rawZip([{ name: 'a.txt', data: Buffer.from('x') }], { zip64: true }),
      'agentmemory-backup',
    );
    assert.equal(report.valid, false);
    assert.match(report.errors.join(' '), /ZIP64/);
  });

  test('archive_verify_rejects_local_central_version_mismatch', () => {
    const zip = rawZip([{ name: 'a.txt', data: Buffer.from('x'), localVersion: 10 }]);
    const report = verifyArchive(zip, 'agentmemory-backup');
    assert.equal(report.valid, false);
    assert.match(report.errors.join(' '), /local version-needed/);
  });

  test('archive_verify_rejects_unsupported_version_needed', () => {
    const report = verifyArchive(
      rawZip([{ name: 'a.txt', data: Buffer.from('x'), centralVersion: 63 }]),
      'agentmemory-backup',
    );
    assert.equal(report.valid, false);
    assert.match(report.errors.join(' '), /version-needed/);
  });

  test('archive_verify_rejects_non_utf8_or_unsupported_flags', () => {
    const report = verifyArchive(
      rawZip([{ name: 'a.txt', data: Buffer.from('x'), flags: 0x0000 }]),
      'agentmemory-backup',
    );
    assert.equal(report.valid, false);
    assert.match(report.errors.join(' '), /flags/);
  });

  test('archive_verify_rejects_nonzero_disk_start_or_unsupported_attributes', () => {
    const disk = verifyArchive(
      rawZip([{ name: 'a.txt', data: Buffer.from('x'), diskStart: 1 }]),
      'agentmemory-backup',
    );
    assert.equal(disk.valid, false);
    assert.match(disk.errors.join(' '), /disk/);

    const attrs = verifyArchive(
      rawZip([{ name: 'a.txt', data: Buffer.from('x'), externalAttributes: 0x8000 }]),
      'agentmemory-backup',
    );
    assert.equal(attrs.valid, false);
    assert.match(attrs.errors.join(' '), /attributes/);
  });

  test('archive_verify_rejects_invalid_utf8_names', () => {
    const zip = rawZip([
      { nameBytes: Buffer.from([0x61, 0xff, 0x62]), data: Buffer.from('x') },
    ]);
    const report = verifyArchive(zip, 'agentmemory-backup');
    assert.equal(report.valid, false);
    assert.match(report.errors.join(' '), /UTF-8/);
  });

  test('archive_verify_rejects_path_traversal_absolute_path_and_backslash', () => {
    for (const name of ['../escape', '/absolute', 'a\\b', 'a//b', 'C:/x']) {
      const report = verifyArchive(rawZip([{ name, data: Buffer.from('x') }]), 'agentmemory-backup');
      assert.equal(report.valid, false, name);
    }
  });

  test('archive_verify_rejects_windows_reserved_and_forbidden_names', () => {
    for (const name of ['a:b', 'CON', 'aux.txt', 'a. ', 'a ', 'a|b', 'a<b']) {
      const report = verifyArchive(rawZip([{ name, data: Buffer.from('x') }]), 'agentmemory-backup');
      assert.equal(report.valid, false, name);
    }
  });

  test('archive_verify_rejects_duplicate_and_case_collision_paths', () => {
    const duplicate = rawZip([
      { name: 'same.md', data: Buffer.from('a') },
      { name: 'same.md', data: Buffer.from('b') },
    ]);
    assert.match(verifyArchive(duplicate, 'agentmemory-backup').errors.join(' '), /duplicate/);

    const collision = rawZip([
      { name: 'Card.md', data: Buffer.from('a') },
      { name: 'card.md', data: Buffer.from('b') },
    ]);
    assert.match(verifyArchive(collision, 'agentmemory-backup').errors.join(' '), /case-colliding/);
  });

  test('archive_verify_rejects_entry_count_size_and_archive_limits', () => {
    const zip = backupZip();
    assert.match(
      verifyArchive(zip, 'agentmemory-backup', { ...ARCHIVE_LIMITS, maxEntries: 1 }).errors.join(' '),
      /exceeds the limit/,
    );
    assert.match(
      verifyArchive(zip, 'agentmemory-backup', { ...ARCHIVE_LIMITS, maxEntryBytes: 4 }).errors.join(' '),
      /per-entry size limit/,
    );
    assert.match(
      verifyArchive(zip, 'agentmemory-backup', {
        ...ARCHIVE_LIMITS,
        maxTotalBytes: 8,
        maxArchiveBytes: ARCHIVE_LIMITS.maxArchiveBytes,
      }).errors.join(' '),
      /total size limit/,
    );
    assert.match(
      verifyArchive(zip, 'agentmemory-backup', {
        ...ARCHIVE_LIMITS,
        maxTotalBytes: 8,
        maxArchiveBytes: 20,
      }).errors.join(' '),
      /archive size/,
    );
    assert.match(
      verifyArchive(zip, 'agentmemory-backup', {
        ...ARCHIVE_LIMITS,
        maxEntries: -1,
      }).errors.join(' '),
      /positive safe integer/,
    );
  });

  test('archive_verify_rejects_corrupt_crc', () => {
    const payload = backupPayload();
    const zip = backupZip();
    const offset = zip.indexOf(payload[0]!.data);
    assert.ok(offset > 0);
    zip[offset] = 0x00;
    const report = verifyArchive(zip, 'agentmemory-backup');
    assert.equal(report.valid, false);
    assert.match(report.errors.join(' '), /CRC mismatch/);
  });

  test('archive_verify_rejects_incomplete_backup_manifests', () => {
    const cases: Array<[string, (manifest: Record<string, unknown>) => void, RegExp]> = [
      ['agents-null', (m) => { (m['agents'] as unknown[])[0] = null; }, /must be an object/],
      [
        'missing-policy-included',
        (m) => { delete (m['policy'] as Record<string, unknown>)['included']; },
        /policy.included/,
      ],
      ['missing-attachments', (m) => { delete m['attachments']; }, /attachments/],
      [
        'agent-count-mismatch',
        (m) => { (m['agents'] as Array<Record<string, unknown>>)[0]!['memory_count'] = 5; },
        /legacy_count \+ v1_count/,
      ],
      [
        'duplicate-agent',
        (m) => {
          const agents = m['agents'] as Array<Record<string, unknown>>;
          agents.push({ ...agents[0]! });
        },
        /duplicate agent_id/,
      ],
      ['complete-ledger', (m) => { (m['deletion_ledger'] as Record<string, unknown>)['complete'] = true; }, /complete must be false/],
      ['missing-tombstones', () => {}, /tombstones/],
      ['empty-payload', () => {}, /agent memory cards|must not be empty/],
    ];

    for (const [name, mutate, pattern] of cases) {
      let report;
      if (name === 'missing-tombstones') {
        const payload = backupPayload().filter((item) => !item.name.includes('tombstones'));
        const manifest = backupManifest(payload);
        report = verifyArchive(zipWithManifest(manifest, payload), 'agentmemory-backup');
      } else if (name === 'empty-payload') {
        const manifest = backupManifest([]);
        manifest['agents'] = [];
        report = verifyArchive(zipWithManifest(manifest, []), 'agentmemory-backup');
      } else {
        report = verifyArchive(backupZip(mutate), 'agentmemory-backup');
      }
      assert.equal(report.valid, false, name);
      assert.match(report.errors.join(' '), pattern, name);
    }
  });

  test('archive_verify_rejects_invalid_export_counts_and_payload', () => {
    const cases: Array<[string, (manifest: Record<string, unknown>) => void, RegExp]> = [
      ['count-mismatch', (m) => { m['memory_count'] = 3; }, /legacy_count \+ v1_count|status_counts total/],
      ['missing-status', (m) => { delete m['status_counts']; }, /status_counts/],
      ['bad-status-key', (m) => { (m['status_counts'] as Record<string, unknown>)['deleted'] = 0; }, /unsupported status/],
      ['negative-status', (m) => { (m['status_counts'] as Record<string, unknown>)['active'] = -1; }, /non-negative/],
      ['bad-agent', (m) => { m['source_agent_id'] = '../escape'; }, /agent id/],
      ['policy-leak', (m) => { m['policy'] = { included: true }; }, /not_exported/],
    ];
    for (const [name, mutate, pattern] of cases) {
      const report = verifyArchive(exportZip(mutate), 'agentmemory-export');
      assert.equal(report.valid, false, name);
      assert.match(report.errors.join(' '), pattern, name);
    }

    const noMemories = exportPayload().filter((item) => item.name !== 'memories.jsonl');
    const manifest = exportManifest(noMemories);
    manifest['memory_count'] = 0;
    manifest['legacy_count'] = 0;
    manifest['v1_count'] = 0;
    manifest['status_counts'] = { active: 0, superseded: 0, archived: 0 };
    const report = verifyArchive(zipWithManifest(manifest, noMemories), 'agentmemory-export');
    assert.equal(report.valid, false);
    assert.match(report.errors.join(' '), /memories.jsonl/);
  });

  test('archive_verify_accepts_valid_export', () => {
    const report = verifyArchive(exportZip(), 'agentmemory-export');
    assert.equal(report.valid, true, report.errors.join('; '));
  });

  test('manifest_rejects_duplicate_json_keys', () => {
    assert.equal(findDuplicateJsonKey('{"a":1,"a":2}'), 'a');
    assert.equal(findDuplicateJsonKey('{"a":{"b":1},"a":2}'), 'a');
    assert.equal(findDuplicateJsonKey('{"a":{"b":1,"b":2}}'), 'b');
    assert.equal(findDuplicateJsonKey('{"a":1,"b":{"c":2}}'), null);

    const payload = backupPayload();
    const text = JSON.stringify(backupManifest(payload)).replace(
      '"format":"agentmemory-backup"',
      '"format":"agentmemory-backup","format":"agentmemory-backup"',
    );
    const report = verifyArchive(zipWithManifest(text, payload), 'agentmemory-backup');
    assert.equal(report.valid, false);
    assert.match(report.errors.join(' '), /duplicate key/);
  });

  test('archive_verify_rejects_gap_before_central_directory', () => {
    const payload = backupPayload();
    const zip = zipWithManifest(backupManifest(payload), payload);
    const eocd = eocdOffset(zip);
    const centralOffset = zip.readUInt32LE(eocd + 16);

    // Insert one unexplained byte right before the central directory and shift
    // the recorded central offset so the EOCD stays self-consistent.
    const injected = Buffer.concat([
      zip.subarray(0, centralOffset),
      Buffer.from([0x42]),
      zip.subarray(centralOffset),
    ]);
    injected.writeUInt32LE(centralOffset + 1, eocd + 1 + 16);

    const report = verifyArchive(injected, 'agentmemory-backup');
    assert.equal(report.valid, false);
    assert.match(report.errors.join(' '), /unparsed bytes|central directory/);
  });

  test('backup_payload_allowlist_and_agent_correspondence', () => {
    const cardA = 'snapshot/agents/agent_a/memories/mem-20260101-000001-aaaaaa.md';
    const cases: Array<[string, Payload[], RegExp]> = [
      [
        'undeclared-agent',
        [
          { name: cardA, data: Buffer.from('a') },
          { name: 'snapshot/agents/agent_b/memories/mem-20260101-000002-bbbbbb.md', data: Buffer.from('b') },
          { name: 'snapshot/tombstones.jsonl', data: Buffer.from('') },
        ],
        /not declared in the manifest/,
      ],
      [
        'invalid-agent-id',
        [
          { name: 'snapshot/agents/Bad_ID/identity.md', data: Buffer.from('x') },
          { name: 'snapshot/tombstones.jsonl', data: Buffer.from('') },
        ],
        /invalid agent id/,
      ],
      [
        'invalid-memory-id',
        [
          { name: 'snapshot/agents/agent_a/memories/not-a-memory.md', data: Buffer.from('x') },
          { name: 'snapshot/tombstones.jsonl', data: Buffer.from('') },
        ],
        /invalid memory id/,
      ],
      [
        'unknown-agent-file',
        [
          { name: 'snapshot/agents/agent_a/notes.md', data: Buffer.from('x') },
          { name: 'snapshot/tombstones.jsonl', data: Buffer.from('') },
        ],
        /not in the allowlist/,
      ],
      [
        'unknown-snapshot-path',
        [
          { name: 'snapshot/unknown/file.bin', data: Buffer.from('x') },
          { name: 'snapshot/tombstones.jsonl', data: Buffer.from('') },
        ],
        /not in the allowlist/,
      ],
    ];

    for (const [name, payload, pattern] of cases) {
      const manifest = backupManifest(payload);
      manifest['policy'] = { included: false, restore_requires_explicit_opt_in: true };
      manifest['agents'] = [{ agent_id: 'agent_a', memory_count: 1, legacy_count: 0, v1_count: 1 }];
      const report = verifyArchive(zipWithManifest(manifest, payload), 'agentmemory-backup');
      assert.equal(report.valid, false, name);
      assert.match(report.errors.join(' '), pattern, name);
    }
  });

  test('backup_count_must_match_payload_cards', () => {
    const cardA = 'snapshot/agents/agent_a/memories/mem-20260101-000001-aaaaaa.md';
    const cardB = 'snapshot/agents/agent_a/memories/mem-20260101-000002-bbbbbb.md';
    const payload: Payload[] = [
      { name: cardA, data: Buffer.from('a') },
      { name: cardB, data: Buffer.from('b') },
      { name: 'snapshot/tombstones.jsonl', data: Buffer.from('') },
    ];
    const manifest = backupManifest(payload);
    manifest['policy'] = { included: false, restore_requires_explicit_opt_in: true };
    manifest['agents'] = [{ agent_id: 'agent_a', memory_count: 1, legacy_count: 0, v1_count: 1 }];

    const report = verifyArchive(zipWithManifest(manifest, payload), 'agentmemory-backup');
    assert.equal(report.valid, false);
    assert.match(report.errors.join(' '), /declares memory_count 1/);
  });

  test('backup_allows_zero_memory_agent_and_empty_root', () => {
    const zeroAgentPayload: Payload[] = [
      { name: 'snapshot/agents/agent_a/identity.md', data: Buffer.from('identity') },
      { name: 'snapshot/tombstones.jsonl', data: Buffer.from('') },
    ];
    const zeroManifest = backupManifest(zeroAgentPayload);
    zeroManifest['policy'] = { included: false, restore_requires_explicit_opt_in: true };
    zeroManifest['agents'] = [{ agent_id: 'agent_a', memory_count: 0, legacy_count: 0, v1_count: 0 }];
    const zero = verifyArchive(zipWithManifest(zeroManifest, zeroAgentPayload), 'agentmemory-backup');
    assert.equal(zero.valid, true, zero.errors.join('; '));

    const emptyPayload: Payload[] = [{ name: 'snapshot/tombstones.jsonl', data: Buffer.from('') }];
    const emptyManifest = backupManifest(emptyPayload);
    emptyManifest['policy'] = { included: false, restore_requires_explicit_opt_in: true };
    emptyManifest['agents'] = [];
    const empty = verifyArchive(zipWithManifest(emptyManifest, emptyPayload), 'agentmemory-backup');
    assert.equal(empty.valid, true, empty.errors.join('; '));
  });

  test('backup_verify_rejects_nonempty_tombstones', () => {
    const payload = backupPayload().map((item) =>
      item.name === 'snapshot/tombstones.jsonl'
        ? { name: item.name, data: Buffer.from('{"deleted":"mem-x"}\n') }
        : item,
    );
    const manifest = backupManifest(payload);
    const report = verifyArchive(zipWithManifest(manifest, payload), 'agentmemory-backup');
    assert.equal(report.valid, false);
    assert.match(report.errors.join(' '), /tombstones\.jsonl must be empty/);
  });

  test('export_verify_rejects_nonempty_tombstones', () => {
    const payload = exportPayload().map((item) =>
      item.name === 'tombstones.jsonl'
        ? { name: item.name, data: Buffer.from('{"deleted":"mem-x"}\n') }
        : item,
    );
    const manifest = exportManifest(payload);
    const report = verifyArchive(zipWithManifest(manifest, payload), 'agentmemory-export');
    assert.equal(report.valid, false);
    assert.match(report.errors.join(' '), /tombstones\.jsonl must be empty/);
  });

  test('manifest_created_at_requires_canonical_utc', () => {
    const rejects: Array<[string, string]> = [
      ['date-only', '2026-11-04'],
      ['missing-timezone', '2026-11-04T00:00:00.000'],
      ['non-utc-offset', '2026-11-04T00:00:00.000+08:00'],
      ['no-milliseconds', '2026-11-04T00:00:00Z'],
      ['invalid-calendar', '2026-02-31T00:00:00.000Z'],
    ];
    for (const [name, created] of rejects) {
      const report = verifyArchive(
        backupZip((manifest) => { manifest['created_at'] = created; }),
        'agentmemory-backup',
      );
      assert.equal(report.valid, false, name);
      assert.match(report.errors.join(' '), /created_at/, name);
    }

    const ok = verifyArchive(
      backupZip((manifest) => { manifest['created_at'] = '2026-11-04T12:34:56.789Z'; }),
      'agentmemory-backup',
    );
    assert.equal(ok.valid, true, ok.errors.join('; '));
  });

  test('backup_rejects_policy_included_mismatch', () => {
    const payload = backupPayload().filter((item) => item.name !== 'snapshot/policy/policy.json');
    const manifest = backupManifest(payload);
    manifest['policy'] = { included: true, restore_requires_explicit_opt_in: true };
    const report = verifyArchive(zipWithManifest(manifest, payload), 'agentmemory-backup');
    assert.equal(report.valid, false);
    assert.match(report.errors.join(' '), /policy\.included is true/);
  });
});
