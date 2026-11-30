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

describe('memory repo CLI', () => {
  test('init, add, list and read an entry', () => {
    const base = temp();
    const repo = join(base, 'feiyu');
    assert.equal(run(['repo', 'init', '--repo', repo, '--agent', 'agent_feiyu']).status, 0);
    const added = run([
      'repo', 'add', '--repo', repo,
      '--title', 'CLI 测试',
      '--summary', '一条 CLI 创建的记忆',
      '--type', 'fact',
      '--scope', 'agent',
      '--tags', '测试,CLI',
      '--body', '正文内容',
    ]);
    assert.equal(added.status, 0, added.stderr);
    const id = added.stdout.trim().split(/\r?\n/)[0]!;
    assert.match(id, /^evt-\d{8}-[0-9a-f]{6}$/);

    const listed = run(['repo', 'list', '--repo', repo]);
    assert.equal(listed.status, 0);
    assert.match(listed.stdout, new RegExp(id));

    const read = run(['repo', 'read', '--repo', repo, '--id', id]);
    assert.equal(read.status, 0);
    assert.equal(read.stdout.trim(), '正文内容');
  });

  test('binds and resolves a preset through the CLI', () => {
    const base = temp();
    const repo = join(base, 'feiyu');
    const bindings = join(base, 'host', 'bindings.json');
    assert.equal(run(['repo', 'init', '--repo', repo, '--agent', 'agent_feiyu']).status, 0);
    assert.equal(run(['host', 'init', '--bindings', bindings, '--primary', 'agent_feiyu']).status, 0);
    assert.equal(
      run(['host', 'bind', '--bindings', bindings, '--preset', 'standard', '--agent', 'agent_feiyu', '--repo', repo]).status,
      0,
    );
    const resolved = run(['host', 'resolve', '--bindings', bindings, '--preset', 'standard', '--json']);
    assert.equal(resolved.status, 0);
    const out = JSON.parse(resolved.stdout) as { binding: { agent_id: string }; repo: { agent_id: string } };
    assert.equal(out.binding.agent_id, 'agent_feiyu');
    assert.equal(out.repo.agent_id, 'agent_feiyu');
  });

  test('loads P0/P1 through repo context', () => {
    const base = temp();
    const repo = join(base, 'feiyu');
    assert.equal(run(['repo', 'init', '--repo', repo, '--agent', 'agent_feiyu']).status, 0);
    const result = run(['repo', 'context', '--repo', repo]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Strong Rules/);
    assert.match(result.stdout, /Memory Handbook/);
  });

  test('session bind and resolve include contracts', () => {
    const base = temp();
    const repo = join(base, 'feiyu');
    const bindings = join(base, 'host', 'presets.json');
    const sessions = join(base, 'host', 'sessions.json');
    assert.equal(run(['repo', 'init', '--repo', repo, '--agent', 'agent_feiyu']).status, 0);
    assert.equal(run(['host', 'init', '--bindings', bindings, '--primary', 'agent_feiyu']).status, 0);
    assert.equal(
      run(['host', 'bind', '--bindings', bindings, '--preset', 'standard', '--agent', 'agent_feiyu', '--repo', repo]).status,
      0,
    );
    assert.equal(run(['host', 'session-init', '--sessions', sessions]).status, 0);
    assert.equal(
      run(['host', 'session-bind', '--bindings', bindings, '--sessions', sessions, '--host', 'cli', '--session', 's1', '--preset', 'standard']).status,
      0,
    );
    const resolved = run(['host', 'session-resolve', '--bindings', bindings, '--sessions', sessions, '--host', 'cli', '--session', 's1']);
    assert.equal(resolved.status, 0, resolved.stderr);
    assert.match(resolved.stdout, /agent_feiyu/);
    assert.match(resolved.stdout, /P0 bytes:/);
  });

  test('invalid entry scope fails without creating a file', () => {
    const base = temp();
    const repo = join(base, 'feiyu');
    assert.equal(run(['repo', 'init', '--repo', repo, '--agent', 'agent_feiyu']).status, 0);
    const result = run([
      'repo', 'add', '--repo', repo,
      '--title', 'bad',
      '--summary', 'bad scope',
      '--type', 'fact',
      '--scope', 'global',
      '--body', 'body',
    ]);
    assert.notEqual(result.status, 0);
    const listed = run(['repo', 'list', '--repo', repo, '--json']);
    assert.equal(JSON.parse(listed.stdout).entries.length, 0);
  });
});
