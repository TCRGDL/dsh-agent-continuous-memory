import { IntegrityError, NotFoundError } from '../core/errors.ts';
import { ensureSafeSubdir, lstatOrNull, readFileVerified } from '../core/fs-safe.ts';
import { join } from 'node:path';
import { loadRepo } from './repo.ts';

export interface RepoContracts {
  strongRules: string;
  handbook: string;
}

function readContract(path: string, label: string): string {
  if (lstatOrNull(path) === null) throw new NotFoundError(`${label} does not exist`);
  const text = readFileVerified(path, label).toString('utf8').trim();
  if (text === '') throw new IntegrityError(`${label} is empty`);
  return text;
}

/** Read the P0/P1 contracts; this is a read-only operation. */
export function loadRepoContracts(root: string): RepoContracts {
  const loaded = loadRepo(root);
  const contractsDir = ensureSafeSubdir(loaded.root, ['contracts'], false);
  if (contractsDir === null) throw new NotFoundError('contracts directory does not exist');
  const strongRules = readContract(join(contractsDir, 'strong-rules.md'), 'contracts/strong-rules.md');
  const handbook = readContract(join(contractsDir, 'handbook.md'), 'contracts/handbook.md');
  return { strongRules, handbook };
}
