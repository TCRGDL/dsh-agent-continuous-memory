import { IntegrityError, NotFoundError } from '../core/errors.ts';
import { lstatOrNull, readFileVerified } from '../core/fs-safe.ts';
import { repoPaths } from './repo.ts';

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
  const paths = repoPaths(root);
  return {
    strongRules: readContract(paths.strongRules, 'contracts/strong-rules.md'),
    handbook: readContract(paths.handbook, 'contracts/handbook.md'),
  };
}
