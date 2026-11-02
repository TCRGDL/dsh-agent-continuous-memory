/**
 * Strict reader/validator for the "stored" ZIP subset this project writes.
 *
 * The writer (`review/zip.ts`) only ever produces uncompressed, unencrypted,
 * UTF-8-named entries with no data descriptor, no extra fields and no comments.
 * A backup archive is a security boundary: verifying one must not pretend to
 * support every ZIP variant in the wild. Anything outside the subset is
 * rejected with a specific reason rather than guessed at.
 *
 * Integrity comes from the manifest (byte length + SHA-256 per payload file).
 * The ZIP CRC is checked too, but it is only a corruption signal, never a
 * signature.
 */

import { crc32 } from '../review/zip.ts';

export const ARCHIVE_LIMITS = {
  maxEntries: 10_000,
  maxEntryBytes: 16 * 1024 * 1024,
  maxTotalBytes: 512 * 1024 * 1024,
} as const;

export interface ArchiveLimits {
  maxEntries: number;
  maxEntryBytes: number;
  maxTotalBytes: number;
}

export interface ArchiveEntry {
  name: string;
  data: Buffer;
  crc: number;
}

export interface ArchiveReadResult {
  entries: ArchiveEntry[];
  totalBytes: number;
}

function fail(message: string): never {
  throw new Error(message);
}

function u16(buffer: Buffer, offset: number): number {
  return buffer.readUInt16LE(offset);
}

function u32(buffer: Buffer, offset: number): number {
  return buffer.readUInt32LE(offset);
}

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;

/** Reject names that could escape the extraction directory or collide on Windows. */
export function validateArchivePath(name: string): void {
  if (name.length === 0) fail('empty entry name');
  if (name.length > 255) fail(`entry name too long: ${name.length} bytes`);
  if (name.includes('\0')) fail(`entry name contains NUL: ${JSON.stringify(name)}`);
  if (name.includes('\\')) fail(`entry name uses backslash: ${JSON.stringify(name)}`);
  if (name.startsWith('/')) fail(`entry name is absolute: ${JSON.stringify(name)}`);
  if (/^[A-Za-z]:/.test(name)) fail(`entry name has a drive letter: ${JSON.stringify(name)}`);
  if (name.endsWith('/')) fail(`directory entries are not part of this format: ${name}`);
  for (const segment of name.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') {
      fail(`entry name has a traversal or empty segment: ${JSON.stringify(name)}`);
    }
  }
}

export function readStoredZip(
  buffer: Buffer,
  limits: ArchiveLimits = ARCHIVE_LIMITS,
): ArchiveReadResult {
  if (buffer.length < 22) fail('not a zip archive: too short');

  const eocd = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) fail('not a zip archive: end-of-central-directory not found');
  if (eocd + 22 > buffer.length) fail('zip: truncated end-of-central-directory');

  const commentLength = u16(buffer, eocd + 20);
  if (eocd + 22 + commentLength !== buffer.length) {
    fail('zip: trailing data after the end-of-central-directory');
  }
  if (u32(buffer, eocd) !== EOCD_SIG) fail('zip: bad end-of-central-directory signature');

  const diskNumber = u16(buffer, eocd + 4);
  const centralDisk = u16(buffer, eocd + 6);
  const entriesOnDisk = u16(buffer, eocd + 8);
  const entriesTotal = u16(buffer, eocd + 10);
  const centralSize = u32(buffer, eocd + 12);
  const centralOffset = u32(buffer, eocd + 16);

  if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== entriesTotal) {
    fail('zip: multi-disk archives are not supported');
  }
  if (entriesTotal > limits.maxEntries) {
    fail(`zip: ${entriesTotal} entries exceeds the limit of ${limits.maxEntries}`);
  }
  if (entriesTotal === 0) fail('zip: archive has no entries');

  // Our writer never emits ZIP64; a locator directly before EOCD means it did.
  if (eocd >= 20 && u32(buffer, eocd - 20) === ZIP64_LOCATOR_SIG) {
    fail('zip: ZIP64 archives are not supported');
  }

  if (centralOffset + centralSize > buffer.length) fail('zip: central directory is out of bounds');
  if (centralOffset < 0) fail('zip: negative central directory offset');

  const entries: ArchiveEntry[] = [];
  const seen = new Set<string>();
  const folded = new Set<string>();
  let totalBytes = 0;
  let cursor = centralOffset;

  for (let index = 0; index < entriesTotal; index += 1) {
    if (cursor + 46 > buffer.length) fail(`zip: truncated central header at entry ${index}`);
    if (u32(buffer, cursor) !== CENTRAL_SIG) fail(`zip: bad central header at entry ${index}`);

    const flags = u16(buffer, cursor + 8);
    const method = u16(buffer, cursor + 10);
    const crc = u32(buffer, cursor + 16);
    const compressedSize = u32(buffer, cursor + 20);
    const uncompressedSize = u32(buffer, cursor + 24);
    const nameLength = u16(buffer, cursor + 28);
    const extraLength = u16(buffer, cursor + 30);
    const commentLengthEntry = u16(buffer, cursor + 32);
    const externalAttributes = u32(buffer, cursor + 38);
    const localOffset = u32(buffer, cursor + 42);

    if ((flags & 0x0001) !== 0) fail(`zip: encrypted entry ${index} is not supported`);
    if ((flags & 0x0008) !== 0) fail(`zip: data descriptors are not supported (entry ${index})`);
    if (method !== 0) fail(`zip: compression method ${method} is not supported (entry ${index})`);
    if (compressedSize !== uncompressedSize) {
      fail(`zip: stored entry ${index} has mismatched sizes`);
    }
    if (extraLength !== 0) fail(`zip: extra fields are not supported (entry ${index})`);
    if (commentLengthEntry !== 0) fail(`zip: entry comments are not supported (entry ${index})`);

    // Unix symlink bit lives in the high 16 bits of the external attributes.
    const unixMode = externalAttributes >>> 16;
    if ((unixMode & 0o170000) === 0o120000) fail(`zip: symlink entry is not allowed (entry ${index})`);

    if (cursor + 46 + nameLength > buffer.length) fail(`zip: truncated entry name ${index}`);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
    validateArchivePath(name);

    if (seen.has(name)) fail(`zip: duplicate entry name ${JSON.stringify(name)}`);
    seen.add(name);
    const foldedName = name.toLowerCase();
    if (folded.has(foldedName)) {
      fail(`zip: case-colliding entry names ${JSON.stringify(name)}`);
    }
    folded.add(foldedName);

    if (uncompressedSize > limits.maxEntryBytes) {
      fail(`zip: entry ${JSON.stringify(name)} exceeds the per-entry size limit`);
    }
    totalBytes += uncompressedSize;
    if (totalBytes > limits.maxTotalBytes) fail('zip: archive exceeds the total size limit');

    if (localOffset + 30 > buffer.length) fail(`zip: local header out of bounds for ${name}`);
    if (u32(buffer, localOffset) !== LOCAL_SIG) fail(`zip: bad local header for ${name}`);
    const localFlags = u16(buffer, localOffset + 6);
    const localMethod = u16(buffer, localOffset + 8);
    const localCrc = u32(buffer, localOffset + 14);
    const localCompressed = u32(buffer, localOffset + 18);
    const localUncompressed = u32(buffer, localOffset + 22);
    const localNameLength = u16(buffer, localOffset + 26);
    const localExtraLength = u16(buffer, localOffset + 28);
    if (localNameLength !== nameLength) fail(`zip: name length mismatch for ${name}`);
    const localName = buffer
      .subarray(localOffset + 30, localOffset + 30 + localNameLength)
      .toString('utf8');
    if (localName !== name) fail(`zip: local/central name mismatch for ${name}`);
    if (localMethod !== 0) fail(`zip: local method is not stored for ${name}`);
    if (localFlags !== flags) fail(`zip: local/central flag mismatch for ${name}`);
    if (localCrc !== crc) fail(`zip: local/central CRC mismatch for ${name}`);
    if (localCompressed !== compressedSize || localUncompressed !== uncompressedSize) {
      fail(`zip: local/central size mismatch for ${name}`);
    }
    if (localExtraLength !== 0) fail(`zip: local extra fields are not supported for ${name}`);

    const dataStart = localOffset + 30 + localNameLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buffer.length) fail(`zip: entry data out of bounds for ${name}`);
    if (dataEnd > centralOffset) fail(`zip: entry data overlaps the central directory for ${name}`);

    const data = buffer.subarray(dataStart, dataEnd);
    if (crc32(data) !== crc) fail(`zip: CRC mismatch for ${name}`);

    entries.push({ name, data, crc });
    cursor += 46 + nameLength;
  }

  return { entries, totalBytes };
}
