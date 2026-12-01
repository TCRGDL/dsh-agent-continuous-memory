import { join } from 'node:path';
import { readdirSync, unlinkSync } from 'node:fs';
import { IntegrityError, NotFoundError, ValidationError } from "../core/errors.js";
import { ensureSafeSubdir, lstatOrNull, readFileVerified, writeFileAtomic } from "../core/fs-safe.js";
import { sha256 } from "../core/hash.js";
import { assertAgentId } from "../core/access-policy.js";
export const TOMBSTONE_FORMAT = 'agentmemory-entry-tombstone';
export const TOMBSTONE_VERSION = 1;
const TOMBSTONE_FIELDS = new Set([
    'format',
    'format_version',
    'agent_id',
    'id',
    'deleted_at',
    'epoch',
    'path',
    'sha256',
    'bytes',
]);
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
export function parseTombstone(text, expectedId) {
    let value;
    try {
        value = JSON.parse(text);
    }
    catch {
        throw new IntegrityError('tombstone is not valid JSON');
    }
    if (!isRecord(value))
        throw new IntegrityError('tombstone must be an object');
    for (const key of Object.keys(value)) {
        if (!TOMBSTONE_FIELDS.has(key))
            throw new IntegrityError(`tombstone has unknown field: ${key}`);
    }
    for (const key of TOMBSTONE_FIELDS) {
        if (!(key in value))
            throw new IntegrityError(`tombstone is missing field: ${key}`);
    }
    if (value['format'] !== TOMBSTONE_FORMAT)
        throw new IntegrityError('tombstone format is invalid');
    if (value['format_version'] !== TOMBSTONE_VERSION) {
        throw new IntegrityError('tombstone format_version is invalid');
    }
    const agentId = value['agent_id'];
    const id = value['id'];
    if (typeof agentId !== 'string' || typeof id !== 'string') {
        throw new IntegrityError('tombstone ids must be strings');
    }
    assertAgentId(agentId);
    if (expectedId !== undefined && id !== expectedId) {
        throw new IntegrityError(`tombstone id does not match its filename: ${expectedId}`);
    }
    if (id.startsWith('.') || id.includes('/') || id.includes('\\')) {
        throw new IntegrityError('tombstone id is not a safe file name');
    }
    if (typeof value['deleted_at'] !== 'string' || Number.isNaN(Date.parse(value['deleted_at']))) {
        throw new IntegrityError('tombstone deleted_at is invalid');
    }
    if (!Number.isSafeInteger(value['epoch']) || value['epoch'] < 1) {
        throw new IntegrityError('tombstone epoch is invalid');
    }
    if (typeof value['path'] !== 'string' ||
        !value['path'].startsWith('entries/') ||
        value['path'].split('/').some((part) => part === '' || part === '.' || part === '..')) {
        throw new IntegrityError('tombstone path is invalid');
    }
    if (typeof value['sha256'] !== 'string' || !/^[0-9a-f]{64}$/.test(value['sha256'])) {
        throw new IntegrityError('tombstone sha256 is invalid');
    }
    if (!Number.isSafeInteger(value['bytes']) || value['bytes'] < 0) {
        throw new IntegrityError('tombstone bytes is invalid');
    }
    return value;
}
export function readTombstones(root) {
    const dir = ensureSafeSubdir(root, ['tombstones'], false);
    if (dir === null)
        return [];
    const records = [];
    for (const name of readdirSync(dir).sort()) {
        if (!name.endsWith('.json') || name.startsWith('.')) {
            throw new IntegrityError(`unexpected file in tombstones/: ${name}`);
        }
        const id = name.slice(0, -'.json'.length);
        const path = join(dir, name);
        const data = readFileVerified(path, `tombstone ${id}`).toString('utf8');
        records.push(parseTombstone(data, id));
    }
    return records;
}
export function tombstonePath(root, id) {
    if (id.startsWith('.') || id.includes('/') || id.includes('\\')) {
        throw new ValidationError('tombstone id is not a safe file name');
    }
    return join(root, 'tombstones', `${id}.json`);
}
/** Write the tombstone before removing the Entry. */
export function writeTombstone(root, record) {
    const dir = ensureSafeSubdir(root, ['tombstones'], true);
    if (dir === null)
        throw new IntegrityError('could not create tombstones directory');
    const path = tombstonePath(root, record.id);
    if (lstatOrNull(path) !== null)
        throw new ValidationError(`entry is already deleted: ${record.id}`);
    writeFileAtomic(dir, `${record.id}.json`, JSON.stringify(record, null, 2) + '\n');
}
export function deleteEntryFile(root, record) {
    const path = join(root, record.path);
    const current = readFileVerified(path, `entry ${record.id}`);
    const currentHash = sha256(current);
    if (currentHash !== record.sha256 || current.length !== record.bytes) {
        throw new IntegrityError(`entry changed before deletion: ${record.id}`);
    }
    unlinkSync(path);
}
export function buildTombstone(root, agentId, id, epoch, entryPath, entryBytes, now) {
    const record = {
        format: TOMBSTONE_FORMAT,
        format_version: TOMBSTONE_VERSION,
        agent_id: agentId,
        id,
        deleted_at: now.toISOString(),
        epoch,
        path: entryPath,
        sha256: sha256(entryBytes),
        bytes: entryBytes.length,
    };
    if (lstatOrNull(tombstonePath(root, id)) !== null) {
        throw new ValidationError(`entry is already deleted: ${id}`);
    }
    return record;
}
