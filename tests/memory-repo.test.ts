import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import {
  archiveEntry,
  createEntry,
  initMemoryRepo,
  loadRepo,
  readEntry,
  readIndex,
  repoPaths,
  scanEntries,
  searchEntries,
  supersedeEntry,
  updateEntry,
} from '../src/memory-repo/index.ts';

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'memory-repo-'));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const NOW = new Date('2026-12-01T00:00:00.000Z');

describe('per-Agent memory repository', () => {
  test('initializes the standard repository layout', () => {
    const root = temp();
    const record = initMemoryRepo(root, 'agent_feiyu', { now: NOW });
    assert.equal(record.agent_id, 'agent_feiyu');
    assert.equal(record.format, 'agentmemory-repo');
    assert.equal(record.format_version, 1);
    assert.equal(record.created_at, NOW.toISOString());

    const p = repoPaths(root);
    for (const path of [p.repo, p.strongRules, p.handbook, p.agentEntries, p.projectEntries, p.index]) {
      assert.equal(existsSync(path), true, path);
    }
    assert.deepEqual(readIndex(root).entries, []);
    assert.equal(readIndex(root).version, 1);
    assert.equal(loadRepo(root).record.agent_id, 'agent_feiyu');
  });

  test('creating entries writes one Markdown file each and rebuilds the index', () => {
    const root = temp();
    initMemoryRepo(root, 'agent_feiyu', { now: NOW });

    const agentEntry = createEntry(
      root,
      {
        title: '默认只读强约定和手册',
        summary: '新窗口不默认加载索引或全文',
        type: 'decision',
        scope: 'agent',
        tags: ['记忆', '启动'],
        importance: 'high',
        body: '新窗口只加载 P0/P1；只有任务需要历史时才查索引。',
      },
      NOW,
    );
    const projectEntry = createEntry(
      root,
      {
        title: '项目记忆按项目隔离',
        summary: '项目 Entry 必须带 project',
        type: 'decision',
        scope: 'project',
        project: 'memory-system',
        tags: ['项目'],
        body: '项目记忆放在 entries/project/memory-system/ 下。',
      },
      NOW,
    );

    assert.match(agentEntry.meta.id, /^evt-20261201-[0-9a-f]{12}$/);
    assert.equal(agentEntry.path, `entries/agent/${agentEntry.meta.id}.md`);
    assert.equal(projectEntry.path, `entries/project/memory-system/${projectEntry.meta.id}.md`);
    assert.equal(readFileSync(agentEntry.filePath, 'utf8').includes('summary:'), true);

    const index = readIndex(root);
    assert.equal(index.entries.length, 2);
    assert.deepEqual(
      index.entries.map((entry) => entry.scope).sort(),
      ['agent', 'project'],
    );
    assert.equal(index.entries.some((entry) => entry.path.includes('contracts')), false);
    assert.equal(scanEntries(root).length, 2);
  });

  test('search returns index metadata only and filters by tags/status', () => {
    const root = temp();
    initMemoryRepo(root, 'agent_feiyu', { now: NOW });
    const hit = createEntry(
      root,
      {
        title: '记忆索引设计',
        summary: '搜索命中这一条',
        type: 'decision',
        scope: 'agent',
        tags: ['记忆', '索引'],
        body: '全文不应该出现在搜索结果里',
      },
      NOW,
    );
    createEntry(
      root,
      {
        title: '另一个条目',
        summary: '不相关',
        type: 'fact',
        scope: 'agent',
        tags: ['其他'],
        body: 'other body',
      },
      NOW,
    );

    const results = searchEntries(root, { query: '索引', tags: ['记忆'] });
    assert.equal(results.length, 1);
    assert.equal(results[0]?.id, hit.meta.id);
    assert.equal('body' in results[0]!, false);
    assert.equal(searchEntries(root, { tags: ['不存在'] }).length, 0);
  });

  test('archive and supersede maintain lifecycle fields', () => {
    const root = temp();
    initMemoryRepo(root, 'agent_feiyu', { now: NOW });
    const old = createEntry(root, {
      title: 'old decision',
      summary: 'will be superseded',
      type: 'decision',
      scope: 'agent',
      body: 'old body',
    }, NOW);
    const next = createEntry(root, {
      title: 'new decision',
      summary: 'replacement',
      type: 'decision',
      scope: 'agent',
      body: 'new body',
    }, NOW);

    const archived = archiveEntry(root, old.meta.id, NOW);
    assert.equal(archived.meta.status, 'archived');
    assert.equal(archiveEntry(root, old.meta.id, NOW).meta.status, 'archived');

    const result = supersedeEntry(root, old.meta.id, next.meta.id, NOW);
    assert.equal(result.old.meta.status, 'superseded');
    assert.equal(result.old.meta.superseded_by, next.meta.id);
    assert.deepEqual(result.next.meta.supersedes, [old.meta.id]);
    assert.equal(searchEntries(root).length, 1);
    assert.equal(searchEntries(root, { status: 'superseded' })[0]?.id, old.meta.id);
  });

  test('reads are isolated by repository root', () => {
    const feiyuRoot = temp();
    const otherRoot = temp();
    initMemoryRepo(feiyuRoot, 'agent_feiyu', { now: NOW });
    initMemoryRepo(otherRoot, 'agent_other', { now: NOW });
    const entry = createEntry(
      feiyuRoot,
      {
        title: 'only feiyu',
        summary: 'feiyu private',
        type: 'fact',
        scope: 'agent',
        body: 'private to feiyu',
      },
      NOW,
    );

    assert.equal(readEntry(feiyuRoot, entry.meta.id).meta.id, entry.meta.id);
    assert.throws(() => readEntry(otherRoot, entry.meta.id), { name: 'NotFoundError' });
    assert.deepEqual(scanEntries(otherRoot), []);
  });

  test('array serialization round-trips escaped backslashes', () => {
    const root = temp();
    initMemoryRepo(root, 'agent_feiyu', { now: NOW });
    const entry = createEntry(root, {
      title: 'escape roundtrip',
      summary: 'backslash tag',
      type: 'fact',
      scope: 'agent',
      tags: ['a\\', 'normal'],
      body: 'body',
    }, NOW);
    const reread = readEntry(root, entry.meta.id);
    assert.deepEqual(reread.meta.tags, ['a\\', 'normal']);
  });

  test('rejects a project id starting with a dot', () => {
    const root = temp();
    initMemoryRepo(root, 'agent_feiyu', { now: NOW });
    assert.throws(
      () => createEntry(root, {
        title: 'hidden project',
        summary: 'must not disappear from scans',
        type: 'fact',
        scope: 'project',
        project: '.hidden',
        body: 'body',
      }, NOW),
      { name: 'ValidationError' },
    );
  });

  test('rejects invalid scope and project combinations', () => {
    const root = temp();
    initMemoryRepo(root, 'agent_feiyu', { now: NOW });

    assert.throws(
      () =>
        createEntry(
          root,
          {
            title: 'bad project entry',
            summary: 'missing project',
            type: 'fact',
            scope: 'project',
            body: 'body',
          },
          NOW,
        ),
      { name: 'ValidationError' },
    );
    assert.throws(
      () =>
        createEntry(
          root,
          {
            title: 'bad agent entry',
            summary: 'agent scope must not carry project',
            type: 'fact',
            scope: 'agent',
            project: 'memory-system',
            body: 'body',
          },
          NOW,
        ),
      { name: 'ValidationError' },
    );
    assert.throws(
      () =>
        createEntry(
          root,
          {
            title: 'bad path',
            summary: 'traversal',
            type: 'fact',
            scope: 'project',
            project: '../escape',
            body: 'body',
          },
          NOW,
        ),
      { name: 'ValidationError' },
    );
  });

  test('update rewrites the entry and refreshes the index', () => {
    const root = temp();
    initMemoryRepo(root, 'agent_feiyu', { now: NOW });
    const entry = createEntry(
      root,
      {
        title: 'old title',
        summary: 'old summary',
        type: 'fact',
        scope: 'agent',
        body: 'old body',
      },
      NOW,
    );
    const updated = updateEntry(
      root,
      entry.meta.id,
      { title: 'new title', status: 'archived', body: 'new body' },
      new Date('2026-12-01T00:01:00.000Z'),
    );

    assert.equal(updated.meta.title, 'new title');
    assert.equal(updated.meta.status, 'archived');
    assert.equal(updated.meta.created_at, NOW.toISOString());
    assert.equal(updated.meta.updated_at, '2026-12-01T00:01:00.000Z');
    assert.equal(readEntry(root, entry.meta.id).body, 'new body');
    assert.equal(readIndex(root).entries[0]?.status, 'archived');
  });

  test('refuses to initialize a second repository at the same root', () => {
    const root = temp();
    initMemoryRepo(root, 'agent_feiyu', { now: NOW });
    assert.throws(() => initMemoryRepo(root, 'agent_other', { now: NOW }), {
      name: 'ValidationError',
    });
  });

  test('does not create a root while loading a missing repository', () => {
    const root = join(temp(), 'missing');
    assert.throws(() => loadRepo(root), { name: 'NotFoundError' });
    assert.equal(existsSync(root), false);
  });
});
