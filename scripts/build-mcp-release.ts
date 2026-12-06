/**
 * Build a standalone stdio MCP server for AgentMemory.
 *
 * Usage:
 *   node scripts/build-mcp-release.ts --version 0.1.4
 *
 * The resulting package has no runtime dependencies. Start it with a fixed
 * repository path; the client cannot choose the Agent or repository.
 */
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const version = arg('version') ?? '0.1.4';
const packageName = arg('name') ?? 'agentmemory-mcp';
const out = resolve(arg('out') ?? join('dist', 'agentmemory-mcp'));
const root = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');

const tsc = spawnSync(process.execPath, [
  'node_modules/typescript/bin/tsc',
  '-p',
  'tsconfig.mcp.json',
], { cwd: root, encoding: 'utf8' });
if (tsc.status !== 0) {
  process.stderr.write(tsc.stdout ?? '');
  process.stderr.write(tsc.stderr ?? '');
  process.exit(tsc.status ?? 1);
}

mkdirSync(join(out, 'bin'), { recursive: true });
cpSync(join(root, 'LICENSE'), join(out, 'LICENSE'));
cpSync(join(root, 'adapters/mcp/README.md'), join(out, 'README.md'));
writeFileSync(join(out, 'bin/agentmemory-mcp.mjs'), `#!/usr/bin/env node
import { runMcpServer } from '../src/mcp/server.js';
import { loadRepo } from '../src/memory-repo/repo.js';

const args = process.argv.slice(2);
const index = args.indexOf('--repo');
const repo = index >= 0 ? args[index + 1] : undefined;
if (repo === undefined || repo.trim() === '') {
  process.stderr.write('usage: agentmemory-mcp --repo <memory repo>\\n');
  process.exit(2);
}
loadRepo(repo);
runMcpServer(repo);
`);

const manifest = {
  name: packageName,
  version,
  private: false,
  type: 'module',
  description: 'Standalone MCP memory bridge for AgentMemory repositories',
  license: 'MIT',
  engines: { node: '>=22.18.0' },
  repository: {
    type: 'git',
    url: 'https://github.com/TCRGDL/dsh-agent-continuous-memory.git',
  },
  homepage: 'https://github.com/TCRGDL/dsh-agent-continuous-memory#readme',
  bugs: { url: 'https://github.com/TCRGDL/dsh-agent-continuous-memory/issues' },
  bin: { 'agentmemory-mcp': './bin/agentmemory-mcp.mjs' },
  files: ['src', 'bin', 'README.md', 'LICENSE'],
};
writeFileSync(join(out, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`MCP release: ${packageName}@${version}`);
console.log(`out: ${out}`);
