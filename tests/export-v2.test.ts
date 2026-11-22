import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { MemoryService } from '../src/core/memory-service.ts';
import { testService } from '../support/service-fixture.ts';
import { sha256 } from '../src/core/hash.ts';
import { createAgentExport } from '../src/backup/export.ts';
import { verifyArchive } from '../src/backup/verify.ts';
import { readStoredZip } from '../src/backup/archive.ts';
import { createZip } from '../src/review/zip.ts';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-export-v2-'));
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const CREATED = '2026-11-12T00:00:00.000Z';

function workspaceJson(agentId: string, extraDisabled = false): string {
  const personas = [
    {
      persona_id: 'main',
      display_name: agentId,
      status: 'active',
      created_at: CREATED,
    },
    ...(extraDisabled
      ? [
          {
            persona_id: 'research',
            display_name: 'Research',
            status: 'disabled',
            created_at: CREATED,
          },
        ]
      : []),
  ];
  return `${JSON.stringify(
    {
      format: 'agentmemory-workspace',
      format_version: 1,
      agent_id: agentId,
      display_name: agentId,
      created_at: CREATED,
      template_version: 1,
      main_persona_id: 'main',
      personas,
    },
    null,
    2,
  )}\n`;
}

function installWorkspace(root: string, agentId: string, extraDisabled = false): void {
  const bytes = Buffer.from(workspaceJson(agentId, extraDisabled), 'utf8');
  writeFileSync(join(root, 'agents', agentId, 'workspace.json'), bytes);
  writeFileSync(
    join(root, 'workspace-registry.json'),
    `${JSON.stringify(
      {
        format: 'agentmemory-workspace-registry',
        format_version: 1,
        updated_at: CREATED,
        agents: {
          [agentId]: {
            workspace_sha256: sha256(bytes),
            initialized_at: CREATED,
            template_version: 1,
          },
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
}

function v2Card(id: string, personaId: string, extra = ''): string {
  return [
    '---',
    'schema_version: "2"',
    `id: "${id}"`,
    'agent_id: "agent_a"',
    'kind: "event"',
    'origin: "experienced"',
    'content_class: "distilled"',
    'classified_by: "host"',
    'certainty: "confirmed"',
    'source_refs: []',
    'status: "active"',
    'supersedes: []',
    'sensitivity: "normal"',
    'title: "v2 card"',
    'event_time: null',
    'recorded_at: "2026-11-12T00:00:00.000Z"',
    'tags: []',
    `persona_id: "${personaId}"`,
    ...(extra === '' ? [] : [extra]),
    '---',
    '',
    'v2 body',
    '',
  ].join('\n');
}

interface Fixture {
  root: string;
  service: MemoryService;
  output: string;
}

function fixture(): Fixture {
  const root = tempDir();
  const service = testService({ root, agentId: 'agent_a' });
  service.init();
  return { root, service, output: join(tempDir(), 'export.zip') };
}

function entriesOf(path: string): ReturnType<typeof readStoredZip>['entries'] {
  return readStoredZip(readFileSync(path)).entries;
}

function jsonl(f: Fixture): Array<Record<string, unknown>> {
  const entry = entriesOf(f.output).find((item) => item.name === 'memories.jsonl')!;
  const text = entry.data.toString('utf8');
  if (text === '') return [];
  return text
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function manifestOf(f: Fixture): Record<string, unknown> {
  const entry = entriesOf(f.output).find((item) => item.name === 'manifest.json')!;
  return JSON.parse(entry.data.toString('utf8')) as Record<string, unknown>;
}


function rezipWithManifest(f: Fixture, transform: (manifest: Record<string, unknown>) => void): Buffer {
  const archive = readStoredZip(readFileSync(f.output));
  const entries = archive.entries.map((entry) => ({ name: entry.name, data: entry.data }));
  const manifestEntry = entries.find((entry) => entry.name === 'manifest.json')!;
  const manifest = JSON.parse(manifestEntry.data.toString('utf8')) as Record<string, unknown>;
  transform(manifest);
  manifestEntry.data = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return createZip(entries);
}

function rezipWithManifestText(f: Fixture, manifestText: string): Buffer {
  const archive = readStoredZip(readFileSync(f.output));
  const entries = archive.entries.map((entry) => ({ name: entry.name, data: entry.data }));
  const manifestEntry = entries.find((entry) => entry.name === 'manifest.json')!;
  manifestEntry.data = Buffer.from(manifestText, 'utf8');
  return createZip(entries);
}

function buildLegacyV1Export(): Buffer {
  const empty = Buffer.alloc(0);
  const line = JSON.stringify({
    record_format: 'v1',
    id: 'mem-20260101-000001-aaaaaa',
    agent_id: 'agent_a',
    meta: {
      schemaVersion: 1,
      id: 'mem-20260101-000001-aaaaaa',
      agentId: 'agent_a',
      kind: 'event',
      status: 'active',
    },
    body: 'v1 body',
    source_record_sha256: 'a'.repeat(64),
  });
  const memories = Buffer.from(line + '\n', 'utf8');
  const manifest = {
    format: 'agentmemory-export',
    format_version: 1,
    created_at: '2026-01-01T00:00:00.000Z',
    source_agent_id: 'agent_a',
    snapshot_mode: 'optimistic_double_scan',
    memory_count: 1,
    legacy_count: 0,
    v1_count: 1,
    status_counts: { active: 1, superseded: 0, archived: 0 },
    files: [
      { path: 'memories.jsonl', bytes: memories.length, sha256: sha256(memories) },
      { path: 'tombstones.jsonl', bytes: empty.length, sha256: sha256(empty) },
    ],
    deletion_ledger: { status: 'unavailable_in_1a', complete: false, tombstone_count: 0 },
    attachments: 'not_supported_in_1a',
    relationships: 'not_supported_in_1a',
    policy: 'not_exported',
  };
  return createZip([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8') },
    { name: 'memories.jsonl', data: memories },
    { name: 'tombstones.jsonl', data: empty },
  ]);
}

function rezipWithJsonl(f: Fixture, transform: (text: string) => string): Buffer {
  const archive = readStoredZip(readFileSync(f.output));
  const entries = archive.entries.map((entry) => ({ name: entry.name, data: entry.data }));
  const memories = entries.find((entry) => entry.name === 'memories.jsonl')!;
  const next = Buffer.from(transform(memories.data.toString('utf8')), 'utf8');
  memories.data = next;
  const manifestEntry = entries.find((entry) => entry.name === 'manifest.json')!;
  const manifest = JSON.parse(manifestEntry.data.toString('utf8')) as {
    files: Array<{ path: string; bytes: number; sha256: string }>;
  };
  const record = manifest.files.find((file) => file.path === 'memories.jsonl')!;
  record.bytes = next.length;
  record.sha256 = sha256(next);
  manifestEntry.data = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return createZip(entries);
}

describe('export v2', () => {
  test('export_v2_writes_v2_records_and_counts', () => {
    const f = fixture();
    f.service.create({ contentClass: 'distilled', kind: 'event', title: 'v1', body: 'v1' });
    installWorkspace(f.root, 'agent_a');
    writeFileSync(
      join(f.root, 'agents', 'agent_a', 'memories', 'mem-20261112-000001-aaaaaa.md'),
      v2Card('mem-20261112-000001-aaaaaa', 'main'),
      'utf8',
    );

    const manifest = createAgentExport({
      root: f.root,
      agentId: 'agent_a',
      outputPath: f.output,
      formatVersion: 2,
    });
    assert.equal(manifest.format_version, 2);
    assert.equal(manifest.v2_count, 1);
    assert.equal(manifest.memory_count, 2);
    const records = jsonl(f);
    const v2 = records.find((record) => record['record_format'] === 'v2')!;
    assert.equal(v2['meta'] && (v2['meta'] as Record<string, unknown>)['personaId'], 'main');
    assert.equal(verifyArchive(readFileSync(f.output), 'agentmemory-export').valid, true);
  });

  test('export_v2_requires_workspace_for_v2_record', () => {
    const f = fixture();
    writeFileSync(
      join(f.root, 'agents', 'agent_a', 'memories', 'mem-20261112-000002-bbbbbb.md'),
      v2Card('mem-20261112-000002-bbbbbb', 'main'),
      'utf8',
    );
    assert.throws(
      () => createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 }),
      { name: 'IntegrityError' },
    );
  });

  test('export_v2_rejects_unknown_persona', () => {
    const f = fixture();
    installWorkspace(f.root, 'agent_a');
    writeFileSync(
      join(f.root, 'agents', 'agent_a', 'memories', 'mem-20261112-000003-cccccc.md'),
      v2Card('mem-20261112-000003-cccccc', 'ghost'),
      'utf8',
    );
    assert.throws(
      () => createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 }),
      { name: 'IntegrityError' },
    );
  });

  test('export_v2_allows_disabled_persona_on_historical_card', () => {
    const f = fixture();
    installWorkspace(f.root, 'agent_a', true);
    writeFileSync(
      join(f.root, 'agents', 'agent_a', 'memories', 'mem-20261112-000004-dddddd.md'),
      v2Card('mem-20261112-000004-dddddd', 'research'),
      'utf8',
    );
    const manifest = createAgentExport({
      root: f.root,
      agentId: 'agent_a',
      outputPath: f.output,
      formatVersion: 2,
    });
    assert.equal(manifest.v2_count, 1);
    assert.equal(verifyArchive(readFileSync(f.output), 'agentmemory-export').valid, true);
  });

  test('export_v2_rejects_unknown_card_frontmatter_field', () => {
    const f = fixture();
    installWorkspace(f.root, 'agent_a');
    writeFileSync(
      join(f.root, 'agents', 'agent_a', 'memories', 'mem-20261112-000005-eeeeee.md'),
      v2Card('mem-20261112-000005-eeeeee', 'main', 'unexpected_field: "x"'),
      'utf8',
    );
    assert.throws(
      () => createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 }),
      { name: 'IntegrityError' },
    );
  });

  test('export_v2_verifier_rejects_wrong_record_format', () => {
    const f = fixture();
    installWorkspace(f.root, 'agent_a');
    writeFileSync(
      join(f.root, 'agents', 'agent_a', 'memories', 'mem-20261112-000006-ffffff.md'),
      v2Card('mem-20261112-000006-ffffff', 'main'),
      'utf8',
    );
    createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 });
    const tampered = rezipWithJsonl(
      f,
      (text) => text.replace('"record_format":"v2"', '"record_format":"v1"'),
    );
    assert.equal(verifyArchive(tampered, 'agentmemory-export').valid, false);
  });

  test('export_v2_verifier_rejects_persona_on_v1_record', () => {
    const f = fixture();
    f.service.create({ contentClass: 'distilled', kind: 'event', title: 'v1', body: 'v1' });
    createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 });
    const tampered = rezipWithJsonl(f, (text) => {
      const line = JSON.parse(text.trimEnd()) as Record<string, unknown>;
      (line['meta'] as Record<string, unknown>)['personaId'] = 'main';
      return `${JSON.stringify(line)}\n`;
    });
    assert.equal(verifyArchive(tampered, 'agentmemory-export').valid, false);
  });

  test('export_v2_verifier_rejects_duplicate_memory_id', () => {
    const f = fixture();
    installWorkspace(f.root, 'agent_a');
    writeFileSync(
      join(f.root, 'agents', 'agent_a', 'memories', 'mem-20261112-000007-gggggg.md'),
      v2Card('mem-20261112-000007-gggggg', 'main'),
      'utf8',
    );
    createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 });
    const tampered = rezipWithJsonl(f, (text) => `${text}${text}`);
    assert.equal(verifyArchive(tampered, 'agentmemory-export').valid, false);
  });

  test('export_v2_verifier_rejects_unknown_top_level_field', () => {
    const f = fixture();
    installWorkspace(f.root, 'agent_a');
    writeFileSync(
      join(f.root, 'agents', 'agent_a', 'memories', 'mem-20261112-000008-hhhhhh.md'),
      v2Card('mem-20261112-000008-hhhhhh', 'main'),
      'utf8',
    );
    createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 });
    const tampered = rezipWithJsonl(f, (text) => {
      const line = JSON.parse(text.trimEnd()) as Record<string, unknown>;
      line['personaId'] = 'main';
      return `${JSON.stringify(line)}\n`;
    });
    assert.equal(verifyArchive(tampered, 'agentmemory-export').valid, false);
  });

  test('export_v2_verifier_rejects_missing_trailing_newline', () => {
    const f = fixture();
    installWorkspace(f.root, 'agent_a');
    writeFileSync(
      join(f.root, 'agents', 'agent_a', 'memories', 'mem-20261112-000009-iiiiii.md'),
      v2Card('mem-20261112-000009-iiiiii', 'main'),
      'utf8',
    );
    createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 });
    const tampered = rezipWithJsonl(f, (text) => text.replace(/\n$/, ''));
    assert.equal(verifyArchive(tampered, 'agentmemory-export').valid, false);
  });

  test('export_v2_verifier_rejects_crlf_and_blank_lines', () => {
    const f = fixture();
    installWorkspace(f.root, 'agent_a');
    writeFileSync(
      join(f.root, 'agents', 'agent_a', 'memories', 'mem-20261112-000010-jjjjjj.md'),
      v2Card('mem-20261112-000010-jjjjjj', 'main'),
      'utf8',
    );
    createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 });
    const crlf = rezipWithJsonl(f, (text) => text.replace(/\n/g, '\r\n'));
    assert.equal(verifyArchive(crlf, 'agentmemory-export').valid, false);
    const blank = rezipWithJsonl(f, (text) => `${text}\n`);
    assert.equal(verifyArchive(blank, 'agentmemory-export').valid, false);
  });

  test('export_v2_verifier_rejects_missing_persona_id', () => {
    const f = fixture();
    installWorkspace(f.root, 'agent_a');
    writeFileSync(
      join(f.root, 'agents', 'agent_a', 'memories', 'mem-20261112-000011-kkkkkk.md'),
      v2Card('mem-20261112-000011-kkkkkk', 'main'),
      'utf8',
    );
    createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 });
    const tampered = rezipWithJsonl(f, (text) => {
      const line = JSON.parse(text.trimEnd()) as Record<string, unknown>;
      delete (line['meta'] as Record<string, unknown>)['personaId'];
      return `${JSON.stringify(line)}\n`;
    });
    assert.equal(verifyArchive(tampered, 'agentmemory-export').valid, false);
  });

  test('export_v2_verifier_rejects_manifest_count_mismatch', () => {
    const f = fixture();
    installWorkspace(f.root, 'agent_a');
    writeFileSync(
      join(f.root, 'agents', 'agent_a', 'memories', 'mem-20261112-000012-llllll.md'),
      v2Card('mem-20261112-000012-llllll', 'main'),
      'utf8',
    );
    createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 });
    const tampered = rezipWithManifest(f, (manifest) => {
      manifest['v2_count'] = 0;
      manifest['memory_count'] = manifest['legacy_count'] as number + (manifest['v1_count'] as number);
    });
    assert.equal(verifyArchive(tampered, 'agentmemory-export').valid, false);
  });


  test('export_v2_verifier_rejects_unknown_manifest_field', () => {
    const f = fixture();
    installWorkspace(f.root, 'agent_a');
    writeFileSync(
      join(f.root, 'agents', 'agent_a', 'memories', 'mem-20261113-000001-aaaaaa.md'),
      v2Card('mem-20261113-000001-aaaaaa', 'main'),
      'utf8',
    );
    createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 });
    const tampered = rezipWithManifest(f, (manifest) => {
      manifest['unexpected'] = 'x';
    });
    assert.equal(verifyArchive(tampered, 'agentmemory-export').valid, false);
  });

  test('export_v2_verifier_rejects_duplicate_manifest_json_key', () => {
    const f = fixture();
    installWorkspace(f.root, 'agent_a');
    writeFileSync(
      join(f.root, 'agents', 'agent_a', 'memories', 'mem-20261113-000002-bbbbbb.md'),
      v2Card('mem-20261113-000002-bbbbbb', 'main'),
      'utf8',
    );
    createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 });
    const archive = readStoredZip(readFileSync(f.output));
    const manifestEntry = archive.entries.find((entry) => entry.name === 'manifest.json')!;
    const original = manifestEntry.data.toString('utf8');
    const duplicated = original.replace(
      '"format": "agentmemory-export",',
      '"format": "agentmemory-export",\n  "format": "agentmemory-export",',
    );
    assert.notEqual(duplicated, original);
    assert.equal(verifyArchive(rezipWithManifestText(f, duplicated), 'agentmemory-export').valid, false);
  });

  test('export_v2_verifier_rejects_duplicate_json_key', () => {
    const f = fixture();
    installWorkspace(f.root, 'agent_a');
    writeFileSync(
      join(f.root, 'agents', 'agent_a', 'memories', 'mem-20261113-000003-cccccc.md'),
      v2Card('mem-20261113-000003-cccccc', 'main'),
      'utf8',
    );
    createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 });
    const tampered = rezipWithJsonl(f, (value) =>
      value.replace('"body":', '"body":"duplicate","body":'),
    );
    assert.equal(verifyArchive(tampered, 'agentmemory-export').valid, false);
  });

  test('export_v2_verifier_rejects_meta_agent_id_mismatch', () => {
    const f = fixture();
    installWorkspace(f.root, 'agent_a');
    writeFileSync(
      join(f.root, 'agents', 'agent_a', 'memories', 'mem-20261113-000004-dddddd.md'),
      v2Card('mem-20261113-000004-dddddd', 'main'),
      'utf8',
    );
    createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 });
    const tampered = rezipWithJsonl(f, (value) => {
      const line = JSON.parse(value.trimEnd()) as Record<string, unknown>;
      (line['meta'] as Record<string, unknown>)['agentId'] = 'agent_b';
      return JSON.stringify(line) + '\n';
    });
    assert.equal(verifyArchive(tampered, 'agentmemory-export').valid, false);
  });

  test('export_v2_verifier_rejects_invalid_persona_id', () => {
    const f = fixture();
    installWorkspace(f.root, 'agent_a');
    writeFileSync(
      join(f.root, 'agents', 'agent_a', 'memories', 'mem-20261113-000005-eeeeee.md'),
      v2Card('mem-20261113-000005-eeeeee', 'main'),
      'utf8',
    );
    createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 });
    const tampered = rezipWithJsonl(f, (value) => {
      const line = JSON.parse(value.trimEnd()) as Record<string, unknown>;
      (line['meta'] as Record<string, unknown>)['personaId'] = 'Invalid Persona';
      return JSON.stringify(line) + '\n';
    });
    assert.equal(verifyArchive(tampered, 'agentmemory-export').valid, false);
  });

  test('export_v2_verifier_rejects_status_counts_mismatch', () => {
    const f = fixture();
    installWorkspace(f.root, 'agent_a');
    writeFileSync(
      join(f.root, 'agents', 'agent_a', 'memories', 'mem-20261113-000006-ffffff.md'),
      v2Card('mem-20261113-000006-ffffff', 'main'),
      'utf8',
    );
    createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 });
    const tampered = rezipWithManifest(f, (manifest) => {
      manifest['status_counts'] = { active: 0, superseded: 1, archived: 0 };
    });
    assert.equal(verifyArchive(tampered, 'agentmemory-export').valid, false);
  });

  test('export_v2_creator_rejects_missing_persona_id', () => {
    const f = fixture();
    installWorkspace(f.root, 'agent_a');
    const withoutPersona = v2Card('mem-20261113-000007-gggggg', 'main').replace(
      'persona_id: "main"\n',
      '',
    );
    writeFileSync(
      join(f.root, 'agents', 'agent_a', 'memories', 'mem-20261113-000007-gggggg.md'),
      withoutPersona,
      'utf8',
    );
    assert.throws(
      () => createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 }),
      { name: 'IntegrityError' },
    );
  });

  test('export_v2_creator_rejects_unknown_schema_version', () => {
    const f = fixture();
    installWorkspace(f.root, 'agent_a');
    const unknown = v2Card('mem-20261113-000008-hhhhhh', 'main').replace(
      'schema_version: "2"',
      'schema_version: "3"',
    );
    writeFileSync(
      join(f.root, 'agents', 'agent_a', 'memories', 'mem-20261113-000008-hhhhhh.md'),
      unknown,
      'utf8',
    );
    assert.throws(
      () => createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output, formatVersion: 2 }),
      { name: 'IntegrityError' },
    );
  });

  test('export_v2_zero_records_has_empty_jsonl_and_zero_counts', () => {
    const f = fixture();
    const manifest = createAgentExport({
      root: f.root,
      agentId: 'agent_a',
      outputPath: f.output,
      formatVersion: 2,
    });
    assert.equal(manifest.memory_count, 0);
    assert.equal(manifest.legacy_count, 0);
    assert.equal(manifest.v1_count, 0);
    assert.equal(manifest.v2_count, 0);
    assert.deepEqual(manifest.status_counts, { active: 0, superseded: 0, archived: 0 });
    const memories = entriesOf(f.output).find((entry) => entry.name === 'memories.jsonl')!;
    assert.equal(memories.data.length, 0);
    assert.equal(verifyArchive(readFileSync(f.output), 'agentmemory-export').valid, true);
  });

  test('export_v1_archive_remains_valid', () => {
    const archive = buildLegacyV1Export();
    assert.equal(verifyArchive(archive, 'agentmemory-export').valid, true);
  });

});
