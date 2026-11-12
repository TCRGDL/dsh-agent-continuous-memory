import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { MemoryService } from '../src/core/memory-service.ts';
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
  const service = new MemoryService({ root, agentId: 'agent_a' });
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
      () => createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output }),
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
      () => createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output }),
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
      () => createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output }),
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
    createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output });
    const tampered = rezipWithJsonl(
      f,
      (text) => text.replace('"record_format":"v2"', '"record_format":"v1"'),
    );
    assert.equal(verifyArchive(tampered, 'agentmemory-export').valid, false);
  });

  test('export_v2_verifier_rejects_persona_on_v1_record', () => {
    const f = fixture();
    f.service.create({ contentClass: 'distilled', kind: 'event', title: 'v1', body: 'v1' });
    createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output });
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
    createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output });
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
    createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output });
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
    createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output });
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
    createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output });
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
    createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output });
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
    createAgentExport({ root: f.root, agentId: 'agent_a', outputPath: f.output });
    const tampered = rezipWithManifest(f, (manifest) => {
      manifest['v2_count'] = 0;
      manifest['memory_count'] = manifest['legacy_count'] as number + (manifest['v1_count'] as number);
    });
    assert.equal(verifyArchive(tampered, 'agentmemory-export').valid, false);
  });

});
