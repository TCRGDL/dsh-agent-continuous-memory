import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, describe, test } from 'node:test';
import { AgentLock } from '../src/core/lock.ts';
import { initAgentWorkspace } from '../src/workspace/initialize.ts';
import { sha256 } from '../src/core/hash.ts';

const dirs: string[] = [];
const CLI = join(process.cwd(), 'src', 'cli.ts');
const CREATED = '2026-11-14T00:00:00.000Z';

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acm-cli75-'));
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function run(root: string, args: string[]) {
  const result = spawnSync(process.execPath, [CLI, ...args, '--root', root], {
    encoding: 'utf8',
    env: { ...process.env, AGENT_MEMORY_ROOT: root },
  });
  return { status: result.status, stdout: String(result.stdout), stderr: String(result.stderr) };
}

function init(root: string, agentId: string): void {
  const lock = AgentLock.acquire(root);
  try {
    initAgentWorkspace({ root, agentId, lock });
  } finally {
    lock.release();
  }
}

function writeWorkspace(
  root: string,
  agentId: string,
  personas: Array<Record<string, unknown>>,
  options: { registry?: boolean; registryHash?: string } = {},
): void {
  const dir = join(root, 'agents', agentId);
  mkdirSync(dir, { recursive: true });
  const bytes = Buffer.from(
    `${JSON.stringify(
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
    )}\n`,
    'utf8',
  );
  writeFileSync(join(dir, 'workspace.json'), bytes);
  if (options.registry !== false) {
    writeFileSync(
      join(root, 'workspace-registry.json'),
      `${JSON.stringify(
        {
          format: 'agentmemory-workspace-registry',
          format_version: 1,
          updated_at: CREATED,
          agents: {
            [agentId]: {
              workspace_sha256: options.registryHash ?? sha256(bytes),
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
}

function persona(id: string, status: 'active' | 'disabled' = 'active', configRef?: string) {
  return {
    persona_id: id,
    display_name: id,
    status,
    created_at: CREATED,
    ...(configRef === undefined ? {} : { config_ref: configRef }),
  };
}

function snapshot(root: string): string {
  if (!existsSync(root)) return 'absent';
  const lines: string[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const rel = prefix === '' ? name : `${prefix}/${name}`;
      const stat = statSync(path);
      if (stat.isDirectory()) {
        lines.push(`${rel}/`);
        walk(path, rel);
      } else {
        lines.push(`${rel}\t${stat.size}\t${sha256(readFileSync(path))}`);
      }
    }
  };
  walk(root, '');
  return lines.join('\n');
}

function json(result: { stdout: string }) {
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

describe('read-only agent/persona CLI', () => {
  test('agent_list_reports_initialized_and_uninitialized', () => {
    const root = tempDir();
    init(root, 'agent_a');
    mkdirSync(join(root, 'agents', 'agent_b'), { recursive: true });
    const result = run(root, ['agent', 'list', '--json']);
    assert.equal(result.status, 0, result.stderr);
    const output = json(result);
    assert.equal(output['rootState'], 'initialized');
    const agents = output['agents'] as Array<Record<string, unknown>>;
    assert.deepEqual(agents.map((agent) => [agent['agentId'], agent['state']]), [
      ['agent_a', 'initialized'],
      ['agent_b', 'uninitialized'],
    ]);
  });

  test('agent_list_reports_missing_and_unregistered', () => {
    const root = tempDir();
    init(root, 'agent_a');
    writeWorkspace(root, 'agent_b', [persona('main')], { registry: false });
    // Add a registry-only agent without a directory.
    const registryPath = join(root, 'workspace-registry.json');
    const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as {
      agents: Record<string, unknown>;
    };
    registry.agents['ghost'] = {
      workspace_sha256: '0'.repeat(64),
      initialized_at: CREATED,
      template_version: 1,
    };
    writeFileSync(registryPath, JSON.stringify(registry, null, 2) + '\n', 'utf8');
    const result = run(root, ['agent', 'list', '--json']);
    assert.equal(result.status, 0, result.stderr);
    const agents = json(result)['agents'] as Array<Record<string, unknown>>;
    assert.deepEqual(agents.map((agent) => [agent['agentId'], agent['state']]), [
      ['agent_a', 'initialized'],
      ['agent_b', 'unregistered_workspace'],
      ['ghost', 'missing_workspace'],
    ]);
  });

  test('agent_list_reports_pre_workspace_root', () => {
    const root = tempDir();
    mkdirSync(join(root, 'agents', 'candidate'), { recursive: true });
    const result = run(root, ['agent', 'list', '--json']);
    assert.equal(result.status, 0, result.stderr);
    const output = json(result);
    assert.equal(output['rootState'], 'pre_workspace_root');
    assert.equal((output['agents'] as Array<Record<string, unknown>>)[0]!['state'], 'pre_workspace_root');
  });

  test('agent_list_reports_registry_absent_with_workspace', () => {
    const root = tempDir();
    init(root, 'agent_a');
    rmSync(join(root, 'workspace-registry.json'));
    const output = json(run(root, ['agent', 'list', '--json']));
    assert.equal(output['rootState'], 'registry_absent_with_workspace');
    assert.equal((output['agents'] as Array<Record<string, unknown>>)[0]!['state'], 'registry_absent_with_workspace');
  });

  test('agent_list_reports_corrupt_hash_and_does_not_fix_it', () => {
    const root = tempDir();
    init(root, 'agent_a');
    const registryPath = join(root, 'workspace-registry.json');
    const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as {
      agents: Record<string, { workspace_sha256: string }>;
    };
    registry.agents['agent_a']!.workspace_sha256 = '0'.repeat(64);
    writeFileSync(registryPath, JSON.stringify(registry, null, 2) + '\n', 'utf8');
    const before = snapshot(root);
    const output = json(run(root, ['agent', 'list', '--json']));
    assert.equal((output['agents'] as Array<Record<string, unknown>>)[0]!['state'], 'corrupt_workspace');
    assert.equal(snapshot(root), before);
  });

  test('agent_list_root_absent_does_not_create_root', () => {
    const parent = tempDir();
    const root = join(parent, 'missing');
    const result = run(root, ['agent', 'list', '--json']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(json(result)['rootState'], 'root_absent');
    assert.equal(existsSync(root), false);
  });

  test('agent_list_agents_absent_does_not_create_directory_or_lock', () => {
    const root = tempDir();
    const before = snapshot(root);
    const result = run(root, ['agent', 'list']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(snapshot(root), before);
    assert.equal(existsSync(join(root, 'agents')), false);
    assert.equal(existsSync(join(root, '.lock')), false);
  });

  test('agent_list_stable_order_and_json', () => {
    const root = tempDir();
    init(root, 'agent_c');
    init(root, 'agent_a');
    init(root, 'agent_b');
    const one = run(root, ['agent', 'list', '--json']).stdout;
    const two = run(root, ['agent', 'list', '--json']).stdout;
    assert.equal(one, two);
    const ids = (json({ stdout: one })['agents'] as Array<Record<string, unknown>>).map(
      (agent) => agent['agentId'],
    );
    assert.deepEqual(ids, ['agent_a', 'agent_b', 'agent_c']);
  });

  test('agent_status_initialized_and_uninitialized_note', () => {
    const root = tempDir();
    init(root, 'agent_a');
    mkdirSync(join(root, 'agents', 'candidate'), { recursive: true });
    const initialized = json(run(root, ['agent', 'status', '--agent', 'agent_a', '--json']));
    assert.equal((initialized['agent'] as Record<string, unknown>)['state'], 'initialized');
    const uninitialized = run(root, ['agent', 'status', '--agent', 'candidate']);
    assert.match(uninitialized.stdout, /does not prove/);
  });

  test('agent_status_reports_all_exceptional_states', () => {
    const root = tempDir();
    init(root, 'agent_a');
    writeWorkspace(root, 'agent_b', [persona('main')], { registry: false });
    const registryPath = join(root, 'workspace-registry.json');
    const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as {
      agents: Record<string, unknown>;
    };
    registry.agents['ghost'] = {
      workspace_sha256: '0'.repeat(64),
      initialized_at: CREATED,
      template_version: 1,
    };
    writeFileSync(registryPath, JSON.stringify(registry, null, 2) + '\n', 'utf8');
    assert.equal(
      (json(run(root, ['agent', 'status', '--agent', 'agent_b', '--json']))['agent'] as Record<
        string,
        unknown
      >)['state'],
      'unregistered_workspace',
    );
    assert.equal(
      (json(run(root, ['agent', 'status', '--agent', 'ghost', '--json']))['agent'] as Record<
        string,
        unknown
      >)['state'],
      'missing_workspace',
    );
  });

  test('agent_status_rejects_invalid_workspace_json_and_duplicate_keys', () => {
    const root = tempDir();
    init(root, 'agent_a');
    const workspacePath = join(root, 'agents', 'agent_a', 'workspace.json');
    writeFileSync(workspacePath, '{"format":', 'utf8');
    const output = json(run(root, ['agent', 'status', '--agent', 'agent_a', '--json']));
    assert.equal((output['agent'] as Record<string, unknown>)['state'], 'corrupt_workspace');

    writeFileSync(workspacePath, '{"format":"agentmemory-workspace","format":"x"}', 'utf8');
    const duplicate = run(root, ['agent', 'status', '--agent', 'agent_a', '--json']);
    assert.equal(duplicate.status, 0, duplicate.stderr);
    assert.equal((json(duplicate)['agent'] as Record<string, unknown>)['state'], 'corrupt_workspace');
    assert.match(duplicate.stdout, /duplicate/);
  });

  test('agent_status_rejects_missing_and_invalid_agent_and_unknown_flags', () => {
    const root = tempDir();
    assert.equal(run(root, ['agent', 'status']).status, 2);
    assert.equal(run(root, ['agent', 'status', '--agent', '../bad']).status, 1);
    assert.equal(run(root, ['agent', 'status', '--agent', 'agent_a', '--wat']).status, 2);
    assert.equal(run(root, ['agent', 'list', '--agent', 'agent_a']).status, 2);
    assert.equal(run(root, ['agent', 'list', '--json', '--json']).status, 2);
  });

  test('persona_list_lists_main_active_and_disabled', () => {
    const root = tempDir();
    writeWorkspace(root, 'agent_a', [
      persona('main'),
      persona('research', 'active'),
      persona('old', 'disabled', 'host:profiles/old'),
    ]);
    const before = snapshot(root);
    const text = run(root, ['persona', 'list', '--agent', 'agent_a']);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /main.*\[main\]/);
    assert.match(text.stdout, /research/);
    assert.match(text.stdout, /old\s+old\s+disabled/);
    assert.match(text.stdout, /config_ref: host:profiles\/old/);
    assert.equal(snapshot(root), before);

    const output = json(run(root, ['persona', 'list', '--agent', 'agent_a', '--json']));
    const personas = output['personas'] as Array<Record<string, unknown>>;
    assert.equal(personas.length, 3);
    assert.equal(personas[0]!['main'], true);
    assert.equal(personas[2]!['status'], 'disabled');
  });

  test('persona_list_rejects_missing_unregistered_and_corrupt_workspace', () => {
    const root = tempDir();
    assert.equal(run(root, ['persona', 'list', '--agent', 'agent_a']).status, 1);
    init(root, 'agent_a');
    rmSync(join(root, 'workspace-registry.json'));
    assert.equal(run(root, ['persona', 'list', '--agent', 'agent_a']).status, 1);
    writeWorkspace(root, 'agent_b', [persona('main')], { registry: false });
    assert.equal(run(root, ['persona', 'list', '--agent', 'agent_b']).status, 1);
  });

  test('persona_list_rejects_duplicate_or_invalid_persona', () => {
    const root = tempDir();
    writeWorkspace(root, 'agent_a', [persona('main'), persona('main')]);
    assert.equal(run(root, ['persona', 'list', '--agent', 'agent_a']).status, 1);
    writeWorkspace(root, 'agent_a', [persona('main'), persona('Bad ID')]);
    assert.equal(run(root, ['persona', 'list', '--agent', 'agent_a']).status, 1);
  });

  test('persona_reserved_commands_are_explicitly_unimplemented', () => {
    const root = tempDir();
    init(root, 'agent_a');
    const before = snapshot(root);
    for (const action of ['create', 'disable']) {
      const result = run(root, ['persona', action, '--agent', 'agent_a']);
      assert.equal(result.status, 2);
      assert.match(result.stderr, /not implemented in 1a-7/);
    }
    assert.equal(snapshot(root), before);
  });

  test('read_only_commands_are_zero_write_on_success_and_failure', () => {
    const root = tempDir();
    init(root, 'agent_a');
    mkdirSync(join(root, 'agents', 'candidate'), { recursive: true });
    const before = snapshot(root);
    const commands = [
      ['agent', 'list'],
      ['agent', 'list', '--json'],
      ['agent', 'status', '--agent', 'agent_a'],
      ['agent', 'status', '--agent', 'candidate', '--json'],
      ['persona', 'list', '--agent', 'agent_a'],
      ['persona', 'list', '--agent', 'agent_a', '--json'],
      ['persona', 'disable', '--agent', 'agent_a'],
      ['agent', 'status', '--agent', 'missing'],
    ];
    for (const command of commands) {
      run(root, command);
      assert.equal(snapshot(root), before, command.join(' '));
    }
  });
});
  test('agent_status_root_absent_does_not_create_root', () => {
    const parent = tempDir();
    const root = join(parent, 'missing');
    const result = run(root, ['agent', 'status', '--agent', 'agent_a', '--json']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(json(result)['rootState'], 'root_absent');
    assert.equal((json(result)['agent'] as Record<string, unknown>)['state'], 'uninitialized');
    assert.equal(existsSync(root), false);
  });

  test('agent_status_reports_pre_and_registry_absent', () => {
    const root = tempDir();
    mkdirSync(join(root, 'agents', 'candidate'), { recursive: true });
    const pre = json(run(root, ['agent', 'status', '--agent', 'candidate', '--json']));
    assert.equal(pre['rootState'], 'pre_workspace_root');
    assert.equal((pre['agent'] as Record<string, unknown>)['state'], 'uninitialized');

    init(root, 'agent_a');
    rmSync(join(root, 'workspace-registry.json'));
    const absent = json(run(root, ['agent', 'status', '--agent', 'agent_a', '--json']));
    assert.equal(absent['rootState'], 'registry_absent_with_workspace');
    assert.equal(
      (absent['agent'] as Record<string, unknown>)['state'],
      'registry_absent_with_workspace',
    );
  });

  test('agent_status_reports_template_mismatch', () => {
    const root = tempDir();
    init(root, 'agent_a');
    const registryPath = join(root, 'workspace-registry.json');
    const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as {
      agents: Record<string, { template_version: number }>;
    };
    registry.agents['agent_a']!.template_version = 2;
    writeFileSync(registryPath, JSON.stringify(registry, null, 2) + '\n', 'utf8');
    const output = json(run(root, ['agent', 'status', '--agent', 'agent_a', '--json']));
    assert.equal((output['agent'] as Record<string, unknown>)['state'], 'corrupt_workspace');
  });

  test('agent_status_rejects_invalid_registry_duplicate_keys', () => {
    const root = tempDir();
    init(root, 'agent_a');
    writeFileSync(
      join(root, 'workspace-registry.json'),
      '{"format":"agentmemory-workspace-registry","format":"x"}',
      'utf8',
    );
    const result = run(root, ['agent', 'status', '--agent', 'agent_a']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /duplicate/);
  });

  test('agent_list_rejects_symlink_agent_entry', (t) => {
    const root = tempDir();
    mkdirSync(join(root, 'agents'), { recursive: true });
    const outside = tempDir();
    try {
      symlinkSync(outside, join(root, 'agents', 'linked'), 'junction');
    } catch {
      return t.skip('cannot create directory links in this environment');
    }
    const result = run(root, ['agent', 'list']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /not a real directory|linked directory/);
  });

  test('agent_status_root_state_is_independent_of_target_agent', () => {
    const root = tempDir();
    init(root, 'agent_a');
    rmSync(join(root, 'workspace-registry.json'));

    const absent = json(run(root, ['agent', 'status', '--agent', 'agent_b', '--json']));
    assert.equal(absent['rootState'], 'registry_absent_with_workspace');
    assert.equal((absent['agent'] as Record<string, unknown>)['state'], 'uninitialized');
    assert.equal((absent['agent'] as Record<string, unknown>)['directoryPresent'], false);

    mkdirSync(join(root, 'agents', 'agent_b'), { recursive: true });
    const emptyDir = json(run(root, ['agent', 'status', '--agent', 'agent_b', '--json']));
    assert.equal(emptyDir['rootState'], 'registry_absent_with_workspace');
    assert.equal((emptyDir['agent'] as Record<string, unknown>)['state'], 'uninitialized');
    assert.equal((emptyDir['agent'] as Record<string, unknown>)['directoryPresent'], true);

    const ownWorkspace = json(run(root, ['agent', 'status', '--agent', 'agent_a', '--json']));
    assert.equal(ownWorkspace['rootState'], 'registry_absent_with_workspace');
    assert.equal(
      (ownWorkspace['agent'] as Record<string, unknown>)['state'],
      'registry_absent_with_workspace',
    );
  });

  test('agent_status_pre_workspace_root_with_target_candidate', () => {
    const root = tempDir();
    mkdirSync(join(root, 'agents', 'candidate'), { recursive: true });
    const candidate = json(run(root, ['agent', 'status', '--agent', 'candidate', '--json']));
    assert.equal(candidate['rootState'], 'pre_workspace_root');
    assert.equal((candidate['agent'] as Record<string, unknown>)['state'], 'uninitialized');

    const absent = json(run(root, ['agent', 'status', '--agent', 'missing', '--json']));
    assert.equal(absent['rootState'], 'pre_workspace_root');
    assert.equal((absent['agent'] as Record<string, unknown>)['state'], 'uninitialized');
  });

  test('agent_status_root_state_fix_is_zero_write', () => {
    const root = tempDir();
    init(root, 'agent_a');
    rmSync(join(root, 'workspace-registry.json'));
    mkdirSync(join(root, 'agents', 'agent_b'), { recursive: true });
    const before = snapshot(root);
    for (const id of ['agent_a', 'agent_b', 'missing']) {
      run(root, ['agent', 'status', '--agent', id, '--json']);
      assert.equal(snapshot(root), before, id);
    }
  });

  test('persona_list_rejects_invalid_config_ref', () => {
    const root = tempDir();
    writeWorkspace(root, 'agent_a', [persona('main'), persona('bad', 'active', '../escape')]);
    const result = run(root, ['persona', 'list', '--agent', 'agent_a']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /config_ref/);
  });

