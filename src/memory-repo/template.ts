import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ValidationError } from '../core/errors.ts';
import { initMemoryRepo } from './repo.ts';
import type { InitRepoOptions } from './repo.ts';
import type { RepoRecord } from './types.ts';

export interface InitializeFromTemplateResult {
  readonly record: RepoRecord;
  readonly files: number;
}

function assertTemplateDirectory(templateDir: string): void {
  const stat = lstatSync(templateDir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new ValidationError(`template directory is not a real directory: ${templateDir}`);
  }
}

function copyWorkspace(templateDir: string, targetRoot: string): number {
  let files = 0;
  const walk = (source: string, target: string): void => {
    for (const name of readdirSync(source).sort()) {
      if (name === '.' || name === '..') continue;
      const sourcePath = join(source, name);
      const targetPath = join(target, name);
      const stat = lstatSync(sourcePath);
      if (stat.isSymbolicLink()) {
        throw new ValidationError(`template workspace contains a symlink: ${sourcePath}`);
      }
      if (stat.isDirectory()) {
        mkdirSync(targetPath, { recursive: false });
        walk(sourcePath, targetPath);
      } else if (stat.isFile()) {
        copyFileSync(sourcePath, targetPath);
        files += 1;
      }
    }
  };
  walk(join(templateDir, 'workspace'), join(targetRoot, 'workspace'));
  return files;
}

/**
 * Create a new Agent repository from a bundled template.
 *
 * The target must be empty or absent. The generated repo.json and index.json
 * come from the core initializer; the template supplies the generic P0/P1
 * contracts and the workspace tree. Existing repositories are never touched.
 */
export function initializeRepoFromTemplate(
  templateDir: string,
  targetRoot: string,
  agentId: string,
  options: InitRepoOptions = {},
): InitializeFromTemplateResult {
  assertTemplateDirectory(templateDir);
  const record = initMemoryRepo(targetRoot, agentId, options);
  for (const name of ['strong-rules.md', 'handbook.md']) {
    const source = join(templateDir, 'contracts', name);
    const target = join(targetRoot, 'contracts', name);
    const text = readFileSync(source, 'utf8').replaceAll('<agent_id>', record.agent_id);
    writeFileSync(target, text, 'utf8');
  }
  const files = copyWorkspace(templateDir, targetRoot);
  return { record, files };
}
