import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, describe, test } from 'node:test';

const project = resolve(import.meta.dirname, '..');
const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'memory-repo-cli-'));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function run(args: string[]) {
  return spawnSync(process.execPath, [join(project, 'src', 'cli.ts'), ...args], {
    cwd: project,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

function requireOk(result: ReturnType<typeof run>): void {
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

function setupSession() {
  const base = temp();
  const repo = join(base, 'feiyu');
  const bindings = join(base, 'host', 'presets.json');
  const sessions = join(base, 'host', 'sessions.json');
  requireOk(run(['repo', 'init', '--repo', repo, '--agent', 'agent_feiyu']));
  requireOk(run(['host', 'init', '--bindings', bindings, '--primary', 'agent_feiyu']));
  requireOk(run(['host', 'bind', '--bindings', bindings, '--preset', 'standard', '--agent', 'agent_feiyu', '--repo', repo]));
  requireOk(run(['host', 'session-init', '--sessions', sessions]));
  requireOk(run(['host', 'session-bind', '--bindings', bindings, '--sessions', sessions, '--host', 'cli', '--session', 's1', '--preset', 'standard']));
  return { base, repo, bindings, sessions };
}

function sessionArgs(s: ReturnType<typeof setupSession>): string[] {
  return ['--bindings', s.bindings, '--sessions', s.sessions, '--host', 'cli', '--session', 's1'];
}

describe('memory repo CLI', () => {
  test('init, add, list and read an entry through a session', () => {
    const s = setupSession();
    const added = run([
      'memory', 'add', ...sessionArgs(s),
      '--title', 'CLI 测试',
      '--summary', '一条 CLI 创建的记忆',
      '--type', 'fact',
      '--scope', 'agent',
      '--tags', '测试,CLI',
      '--body', '正文内容',
    ]);
    requireOk(added);
    const id = added.stdout.trim().split(/\r?\n/)[0]!;
    assert.match(id, /^evt-\d{8}-[0-9a-f]{12}$/);

    const listed = run(['memory', 'list', ...sessionArgs(s)]);
    requireOk(listed);
    assert.match(listed.stdout, new RegExp(id));

    const searched = run(['memory', 'search', ...sessionArgs(s), '--query', 'CLI', '--json']);
    requireOk(searched);
    const hits = JSON.parse(searched.stdout) as Array<Record<string, unknown>>;
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.['id'], id);
    assert.equal('body' in hits[0]!, false);

    const read = run(['memory', 'read', ...sessionArgs(s), '--id', id]);
    requireOk(read);
    assert.equal(read.stdout.trim(), '正文内容');
  });

  test('delete accepts --id and removes the entry from list', () => {
    const s = setupSession();
    const added = run([
      'memory', 'add', ...sessionArgs(s),
      '--title', 'CLI delete test',
      '--summary', 'delete through CLI',
      '--type', 'fact',
      '--scope', 'agent',
      '--body', 'delete body',
    ]);
    requireOk(added);
    const id = added.stdout.trim().split(/\r?\n/)[0]!;
    const deleted = run(['memory', 'delete', ...sessionArgs(s), '--id', id]);
    requireOk(deleted);
    assert.match(deleted.stdout, /deleted /);
    const listed = run(['memory', 'list', ...sessionArgs(s)]);
    requireOk(listed);
    assert.equal(listed.stdout.includes(id), false);
    assert.equal(run(['repo', 'check', '--repo', s.repo]).status, 0);
  });

  test('binds and resolves a preset through the CLI', () => {
    const s = setupSession();
    const resolved = run(['host', 'resolve', '--bindings', s.bindings, '--preset', 'standard', '--json']);
    requireOk(resolved);
    const out = JSON.parse(resolved.stdout) as { binding: { agent_id: string }; repo: { agent_id: string } };
    assert.equal(out.binding.agent_id, 'agent_feiyu');
    assert.equal(out.repo.agent_id, 'agent_feiyu');
  });

  test('repo context is not exposed without a session', () => {
    const s = setupSession();
    const result = run(['repo', 'context', '--repo', s.repo]);
    assert.notEqual(result.status, 0);
  });

  test('memory context renders P0/P1 without entries', () => {
    const s = setupSession();
    const result = run(['memory', 'context', ...sessionArgs(s)]);
    requireOk(result);
    assert.match(result.stdout, /agent_id: agent_feiyu/);
    assert.match(result.stdout, /Strong Rules/);
    assert.match(result.stdout, /Memory Handbook/);
    assert.doesNotMatch(result.stdout, /evt-/);
  });

  test('session resolve returns binding metadata without contracts', () => {
    const s = setupSession();
    const resolved = run(['host', 'session-resolve', ...sessionArgs(s)]);
    requireOk(resolved);
    assert.match(resolved.stdout, /agent_feiyu/);
    assert.doesNotMatch(resolved.stdout, /P0 bytes:/);
    assert.doesNotMatch(resolved.stdout, /Strong Rules/);
  });

  test('archive, supersede and update lifecycle entries', () => {
    const s = setupSession();
    const add = (title: string) => {
      const result = run([
        'memory', 'add', ...sessionArgs(s),
        '--title', title, '--summary', title, '--type', 'decision',
        '--scope', 'agent', '--body', title,
      ]);
      requireOk(result);
      return result.stdout.trim().split(/\r?\n/)[0]!;
    };
    const oldId = add('old');
    const newId = add('new');

    requireOk(run(['memory', 'archive', ...sessionArgs(s), '--id', oldId]));
    requireOk(run(['memory', 'supersede', ...sessionArgs(s), '--id', oldId, '--by', newId]));
    requireOk(run(['memory', 'update', ...sessionArgs(s), '--id', newId, '--title', 'new title']));

    const oldRead = JSON.parse(run(['memory', 'read', ...sessionArgs(s), '--id', oldId, '--json']).stdout);
    assert.equal(oldRead.meta.status, 'superseded');
    assert.equal(oldRead.meta.superseded_by, newId);
    const newRead = JSON.parse(run(['memory', 'read', ...sessionArgs(s), '--id', newId, '--json']).stdout);
    assert.equal(newRead.meta.title, 'new title');
    assert.deepEqual(newRead.meta.supersedes, [oldId]);
  });

  test('memory commands fail without a session binding', () => {
    const base = temp();
    const repo = join(base, 'feiyu');
    const bindings = join(base, 'host', 'presets.json');
    const sessions = join(base, 'host', 'sessions.json');
    requireOk(run(['repo', 'init', '--repo', repo, '--agent', 'agent_feiyu']));
    requireOk(run(['host', 'init', '--bindings', bindings, '--primary', 'agent_feiyu']));
    requireOk(run(['host', 'bind', '--bindings', bindings, '--preset', 'standard', '--agent', 'agent_feiyu', '--repo', repo]));
    requireOk(run(['host', 'session-init', '--sessions', sessions]));
    const result = run([
      'memory', 'add', '--bindings', bindings, '--sessions', sessions,
      '--host', 'cli', '--session', 'unbound',
      '--title', 'blocked', '--summary', 'blocked', '--type', 'fact',
      '--scope', 'agent', '--body', 'body',
    ]);
    assert.notEqual(result.status, 0);
  });

  test('invalid entry scope fails without creating a file', () => {
    const s = setupSession();
    const result = run([
      'memory', 'add', ...sessionArgs(s),
      '--title', 'bad',
      '--summary', 'bad scope',
      '--type', 'fact',
      '--scope', 'global',
      '--body', 'body',
    ]);
    assert.notEqual(result.status, 0);
    const listed = run(['memory', 'list', ...sessionArgs(s), '--json']);
    requireOk(listed);
    assert.equal(JSON.parse(listed.stdout).entries.length, 0);
  });
});
