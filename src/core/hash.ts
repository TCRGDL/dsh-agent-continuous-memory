/** Hashing helper shared by the indexer and the review packer. */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export function sha256(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

export function hashFile(filePath: string): string {
  return sha256(readFileSync(filePath));
}
