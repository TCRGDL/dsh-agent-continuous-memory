/**
 * Build a publishable DSH bundle under dist/.
 *
 * Usage:
 *   node scripts/build-dsh-release.ts --name @scope/agentmemory-dsh --version 0.1.0
 *
 * The generated package is independent of the local @local link. It embeds the
 * repository template, compiled Host code, client settings page and patch.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const packageName = arg('name') ?? 'dsh-agent-continuous-memory';
const version = arg('version') ?? '0.1.0';
const license = arg('license') ?? 'MIT';
const repositoryUrl = 'https://github.com/TCRGDL/dsh-agent-continuous-memory';
const out = resolve(arg('out') ?? join('dist', packageName.replace(/^@/, '').replace(/\//g, '-')));
const root = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');

if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(packageName)) {
  throw new Error(`invalid package name: ${packageName}`);
}
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  throw new Error(`invalid version: ${version}`);
}

const tsc = spawnSync(process.execPath, [
  'node_modules/typescript/bin/tsc',
  '-p',
  'adapters/dsh/tsconfig.json',
], { cwd: root, encoding: 'utf8' });
if (tsc.status !== 0) {
  process.stderr.write(tsc.stdout ?? '');
  process.stderr.write(tsc.stderr ?? '');
  process.exit(tsc.status ?? 1);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(join(root, 'adapters/dsh/lib'), join(out, 'lib'), { recursive: true });
cpSync(join(root, 'adapters/dsh/templates'), join(out, 'templates'), { recursive: true });
cpSync(join(root, 'adapters/dsh/client.js'), join(out, 'client.js'));
cpSync(join(root, 'adapters/dsh/cordis.patch.yml'), join(out, 'cordis.patch.yml'));
cpSync(join(root, 'adapters/dsh/README.md'), join(out, 'README.md'));
cpSync(join(root, 'LICENSE'), join(out, 'LICENSE'));

const template = JSON.parse(readFileSync(join(root, 'adapters/dsh/package.json'), 'utf8')) as {
  description?: string;
};
const manifest = {
  name: packageName,
  version,
  private: false,
  type: 'module',
  description: template.description ?? 'Local-first per-Agent memory for DeepSeek Harness',
  license,
  engines: {
    dsh: '>=0.2.2-rc.5',
  },
  repository: {
    type: 'git',
    url: `${repositoryUrl}.git`,
  },
  homepage: `${repositoryUrl}#readme`,
  bugs: {
    url: `${repositoryUrl}/issues`,
  },
  exports: {
    '.': './lib/adapters/dsh/index.js',
    './client': './client.js',
  },
  files: [
    'lib',
    'client.js',
    'cordis.patch.yml',
    'templates',
    'README.md',
    'LICENSE',
  ],
  dependencies: {
    '@deepseek-ai/schemastery': '3.18.4',
  },
  dsh: {
    bundle: {
      patch: './cordis.patch.yml',
    },
    client: {
      platform: 'web',
      immediately: true,
      inject: ['slots', 'configForms', 'uiWorkspace'],
    },
  },
};
writeFileSync(join(out, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');

for (const file of ['client.js', 'cordis.patch.yml']) {
  const path = join(out, file);
  const text = readFileSync(path, 'utf8').replaceAll('@local/agentmemory', packageName);
  writeFileSync(path, text);
}

if (!existsSync(join(out, 'lib/adapters/dsh/index.js'))) {
  throw new Error('compiled Host entry is missing');
}
console.log(`release: ${packageName}@${version}`);
console.log(`out: ${out}`);
