/**
 * Bounded reading for `verify` (stage 1a-6.4).
 *
 * `verifyArchive()` can only reject an oversized buffer after it is already in
 * memory, which is too late for a CLI reading a user-supplied path. This helper
 * checks the opened file's own metadata, refuses anything that is not a plain
 * singly-linked file, allocates exactly the reported size, and then confirms the
 * file did not grow while being read.
 *
 * Symlink rejection cannot rely on `O_NOFOLLOW`: it is not available on Windows
 * (Node falls back to 0). Instead the path is `lstat`ed first and the opened
 * descriptor must have the same BigInt `dev+ino` — a link, or a path replaced
 * between the two calls, fails the comparison.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { IntegrityError, ValidationError } from "../core/errors.js";
import { ARCHIVE_LIMITS } from "./archive.js";
const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
export function readArchiveBounded(path, maxBytes = ARCHIVE_LIMITS.maxArchiveBytes) {
    const before = lstatSync(path, { bigint: true });
    if (before.isSymbolicLink()) {
        throw new IntegrityError(`archive is a symlink: ${path}`);
    }
    if (!before.isFile()) {
        throw new ValidationError(`archive is not a regular file: ${path}`);
    }
    if (before.nlink > 1n) {
        throw new IntegrityError(`archive has ${before.nlink} hard links: ${path}`);
    }
    const fd = openSync(path, constants.O_RDONLY | O_NOFOLLOW);
    try {
        const after = fstatSync(fd, { bigint: true });
        if (!after.isFile()) {
            throw new ValidationError(`archive is not a regular file: ${path}`);
        }
        if (after.nlink > 1n) {
            throw new IntegrityError(`archive has ${after.nlink} hard links: ${path}`);
        }
        // On Windows O_NOFOLLOW is 0, so the identity comparison is what proves the
        // descriptor is the very file lstat described.
        if (after.dev !== before.dev || after.ino !== before.ino) {
            throw new IntegrityError(`archive changed while it was being opened: ${path}`);
        }
        if (after.size > BigInt(maxBytes)) {
            throw new ValidationError(`archive is ${after.size} bytes, above the supported limit of ${maxBytes} bytes`);
        }
        const size = Number(after.size);
        const buffer = Buffer.alloc(size);
        let offset = 0;
        while (offset < size) {
            const read = readSync(fd, buffer, offset, size - offset, offset);
            if (read <= 0) {
                throw new IntegrityError(`archive ended early while reading: ${path}`);
            }
            offset += read;
        }
        // A file that grew between fstat and the last read must not be silently
        // truncated to the size we happened to allocate.
        const extra = Buffer.alloc(1);
        if (readSync(fd, extra, 0, 1, size) > 0) {
            throw new IntegrityError(`archive changed while being read: ${path}`);
        }
        return buffer;
    }
    finally {
        closeSync(fd);
    }
}
