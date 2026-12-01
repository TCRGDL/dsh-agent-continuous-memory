/**
 * Hashing helper. Reads through the same verified-handle path as everything
 * else, so a hash is never computed from a file that a link swapped mid-way.
 */
import { createHash } from 'node:crypto';
import { readFileVerified } from "./fs-safe.js";
export function sha256(input) {
    return createHash('sha256').update(input).digest('hex');
}
export function hashFile(filePath) {
    return sha256(readFileVerified(filePath));
}
