/**
 * Hashing helper. Reads through the same verified-handle path as everything
 * else, so a hash is never computed from a file that a link swapped mid-way.
 */

import { createHash } from 'node:crypto';
import { readFileVerified } from './fs-safe.ts';

export function sha256(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

export function hashFile(filePath: string): string {
  return sha256(readFileVerified(filePath));
}
