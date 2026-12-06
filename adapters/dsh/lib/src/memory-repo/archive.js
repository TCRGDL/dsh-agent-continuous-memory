import { basename, dirname, join } from 'node:path';
import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { assertAgentId } from "../core/access-policy.js";
import { IntegrityError, NotFoundError, ValidationError } from "../core/errors.js";
import { withFileLock } from "../core/file-lock.js";
import { ensureSafeSubdir, lstatOrNull, readFileVerified, writeFileAtomic } from "../core/fs-safe.js";
import { sha256 } from "../core/hash.js";
import { readArchiveBounded } from "../backup/read-archive.js";
import { crc32, createZip } from "../review/zip.js";
import { parseEntryFile } from "./frontmatter.js";
import { parseTombstone, parseTombstoneLedger, readTombstones, writeTombstoneLedger } from "./tombstones.js";
import { loadRepo, readIndex, rebuildIndex, repoPaths, scanEntries } from "./repo.js";
export const REPO_BACKUP_FORMAT = 'agentmemory-repo-backup';
export const REPO_EXPORT_FORMAT = 'agentmemory-repo-export';
export const REPO_ARCHIVE_VERSION = 1;
export const REPO_ARCHIVE_LIMITS = {
    maxArchiveBytes: 64 * 1024 * 1024,
    maxFileBytes: 4 * 1024 * 1024,
    maxFiles: 10_000,
};
function isoNow(at) {
    return at.toISOString();
}
function safeArchivePath(path) {
    if (path === '' ||
        path.startsWith('/') ||
        path.includes('\\') ||
        path.includes('\u0000') ||
        path.split('/').some((part) => part === '' || part === '.' || part === '..')) {
        throw new IntegrityError(`unsafe archive path: ${JSON.stringify(path)}`);
    }
}
function allowedPath(kind, path) {
    safeArchivePath(path);
    if (path === 'index.json')
        return true;
    const tombstone = path === 'tombstones/ledger.jsonl' || (path.startsWith('tombstones/') && path.endsWith('.json'));
    if (kind === 'export') {
        return (path.startsWith('entries/') && path.endsWith('.md')) || tombstone;
    }
    if (path === 'repo.json')
        return true;
    if (path === 'contracts/strong-rules.md' || path === 'contracts/handbook.md')
        return true;
    if (path.startsWith('workspace/'))
        return true;
    return (path.startsWith('entries/') && path.endsWith('.md')) || tombstone;
}
function fileEntry(root, relativePath) {
    const data = readFileVerified(join(root, relativePath), relativePath);
    return { path: relativePath, bytes: data.length, sha256: sha256(data) };
}
function readRepoFile(root, relativePath) {
    return readFileVerified(join(root, relativePath), relativePath);
}
function collectFiles(root, kind) {
    const paths = new Map();
    const add = (relativePath) => {
        if (!allowedPath(kind, relativePath))
            throw new IntegrityError(`path is not allowed in ${kind}: ${relativePath}`);
        const data = readRepoFile(root, relativePath);
        if (data.length > REPO_ARCHIVE_LIMITS.maxFileBytes) {
            throw new IntegrityError(`file is too large: ${relativePath}`);
        }
        paths.set(relativePath, data);
    };
    if (kind === 'backup') {
        add('repo.json');
        add('contracts/strong-rules.md');
        add('contracts/handbook.md');
    }
    for (const entry of scanEntries(root)) {
        add(entry.path);
    }
    if (kind === 'backup') {
        const walk = (absolute, prefix) => {
            for (const name of readdirSync(absolute).sort()) {
                if (name.startsWith('.'))
                    continue;
                const child = join(absolute, name);
                const stat = lstatSync(child);
                if (stat.isSymbolicLink())
                    throw new IntegrityError('workspace contains a symlink: ' + child);
                if (stat.isDirectory())
                    walk(child, prefix + name + '/');
                else if (stat.isFile())
                    add(prefix + name);
            }
        };
        const workspace = ensureSafeSubdir(root, ['workspace'], false);
        if (workspace !== null)
            walk(workspace, 'workspace/');
    }
    for (const tombstone of readTombstones(root)) {
        const relative = `tombstones/${tombstone.id}.json`;
        if (lstatOrNull(join(root, relative)) !== null)
            add(relative);
    }
    if (lstatOrNull(join(root, 'tombstones', 'ledger.jsonl')) !== null)
        add('tombstones/ledger.jsonl');
    add('index.json');
    if (paths.size > REPO_ARCHIVE_LIMITS.maxFiles)
        throw new IntegrityError('archive has too many files');
    const sorted = [...paths.keys()].sort();
    const files = sorted.map((path) => ({ path, data: paths.get(path) }));
    const manifestFiles = files.map(({ path, data }) => ({
        path,
        bytes: data.length,
        sha256: sha256(data),
    }));
    return { files, manifestFiles };
}
function validateIndexAgainstEntries(indexBytes, entries) {
    const errors = [];
    let raw;
    try {
        raw = JSON.parse(indexBytes.toString('utf8'));
    }
    catch {
        return ['index.json is not valid JSON'];
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        return ['index.json must be an object'];
    }
    const index = raw;
    if (index['version'] !== 1)
        errors.push('index.json.version must be 1');
    if (!Array.isArray(index['entries'])) {
        errors.push('index.json.entries must be an array');
        return errors;
    }
    const seen = new Set();
    for (const [position, entry] of index['entries'].entries()) {
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
            errors.push(`index entry ${position} is not an object`);
            continue;
        }
        const row = entry;
        const id = row['id'];
        const path = row['path'];
        if (typeof id !== 'string' || typeof path !== 'string') {
            errors.push(`index entry ${position} misses id or path`);
            continue;
        }
        if (seen.has(id))
            errors.push(`duplicate index id ${id}`);
        seen.add(id);
        const data = entries.get(path);
        if (data === undefined) {
            errors.push(`index points at missing entry ${path}`);
            continue;
        }
        try {
            const parsed = parseEntryFile(data.toString('utf8'), path);
            if (parsed.meta.id !== id)
                errors.push(`index id ${id} does not match ${path}`);
        }
        catch (error) {
            errors.push(`entry ${path} is invalid: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    for (const path of entries.keys()) {
        if (!index['entries'].some((entry) => typeof entry === 'object' && entry !== null && entry['path'] === path)) {
            errors.push(`entry ${path} is not indexed`);
        }
    }
    return errors;
}
function manifestFromZip(zip) {
    const entries = extractStoredZip(zip);
    const raw = entries.get('MANIFEST.json');
    if (raw === undefined)
        throw new IntegrityError('archive has no MANIFEST.json');
    let value;
    try {
        value = JSON.parse(raw.toString('utf8'));
    }
    catch {
        throw new IntegrityError('MANIFEST.json is not valid JSON');
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new IntegrityError('MANIFEST.json must be an object');
    }
    const manifest = value;
    const allowedKeys = ['format', 'format_version', 'kind', 'created_at', 'source_agent_id', 'files'];
    for (const key of Object.keys(manifest)) {
        if (!allowedKeys.includes(key))
            throw new IntegrityError(`MANIFEST.json has unknown field: ${key}`);
    }
    if (manifest['format'] !== REPO_BACKUP_FORMAT && manifest['format'] !== REPO_EXPORT_FORMAT) {
        throw new IntegrityError('MANIFEST.json.format is invalid');
    }
    if (manifest['format_version'] !== REPO_ARCHIVE_VERSION) {
        throw new IntegrityError('MANIFEST.json.format_version is invalid');
    }
    const kind = manifest['kind'];
    if (kind !== 'backup' && kind !== 'export')
        throw new IntegrityError('MANIFEST.json.kind is invalid');
    if (manifest['format'] === REPO_BACKUP_FORMAT && kind !== 'backup') {
        throw new IntegrityError('backup format has a non-backup kind');
    }
    if (manifest['format'] === REPO_EXPORT_FORMAT && kind !== 'export') {
        throw new IntegrityError('export format has a non-export kind');
    }
    if (typeof manifest['created_at'] !== 'string' || Number.isNaN(Date.parse(manifest['created_at']))) {
        throw new IntegrityError('MANIFEST.json.created_at is invalid');
    }
    const source = assertAgentId(manifest['source_agent_id']);
    if (!Array.isArray(manifest['files']))
        throw new IntegrityError('MANIFEST.json.files must be an array');
    const files = [];
    for (const [position, entry] of manifest['files'].entries()) {
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
            throw new IntegrityError(`MANIFEST.json.files[${position}] is not an object`);
        }
        const row = entry;
        for (const key of Object.keys(row)) {
            if (!['path', 'bytes', 'sha256'].includes(key)) {
                throw new IntegrityError(`MANIFEST.json.files[${position}] has unknown field: ${key}`);
            }
        }
        if (typeof row['path'] !== 'string' || !allowedPath(kind, row['path'])) {
            throw new IntegrityError(`MANIFEST.json.files[${position}].path is invalid`);
        }
        if (!Number.isSafeInteger(row['bytes']) || row['bytes'] < 0) {
            throw new IntegrityError(`MANIFEST.json.files[${position}].bytes is invalid`);
        }
        if (typeof row['sha256'] !== 'string' || !/^[0-9a-f]{64}$/.test(row['sha256'])) {
            throw new IntegrityError(`MANIFEST.json.files[${position}].sha256 is invalid`);
        }
        files.push({ path: row['path'], bytes: row['bytes'], sha256: row['sha256'] });
    }
    if (new Set(files.map((file) => file.path)).size !== files.length) {
        throw new IntegrityError('MANIFEST.json.files contains duplicate paths');
    }
    return {
        format: manifest['format'],
        format_version: REPO_ARCHIVE_VERSION,
        kind,
        created_at: manifest['created_at'],
        source_agent_id: source,
        files,
    };
}
function extractStoredZip(zip) {
    const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (eocd < 0)
        throw new IntegrityError('archive is not a zip: no EOCD');
    const count = zip.readUInt16LE(eocd + 10);
    if (count > REPO_ARCHIVE_LIMITS.maxFiles)
        throw new IntegrityError('archive has too many entries');
    const centralOffset = zip.readUInt32LE(eocd + 16);
    let cursor = centralOffset;
    const result = new Map();
    for (let i = 0; i < count; i += 1) {
        if (zip.readUInt32LE(cursor) !== 0x02014b50)
            throw new IntegrityError('corrupt zip central directory');
        const flags = zip.readUInt16LE(cursor + 8);
        const method = zip.readUInt16LE(cursor + 10);
        if (method !== 0)
            throw new IntegrityError('archive must use stored entries');
        if ((flags & 0x1) !== 0)
            throw new IntegrityError('encrypted zip entries are not supported');
        const expectedCrc = zip.readUInt32LE(cursor + 16);
        const size = zip.readUInt32LE(cursor + 20);
        const nameLength = zip.readUInt16LE(cursor + 28);
        const extraLength = zip.readUInt16LE(cursor + 30);
        const commentLength = zip.readUInt16LE(cursor + 32);
        const localOffset = zip.readUInt32LE(cursor + 42);
        const name = zip.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
        safeArchivePath(name);
        if (result.has(name))
            throw new IntegrityError(`duplicate zip entry: ${name}`);
        if (zip.readUInt32LE(localOffset) !== 0x04034b50)
            throw new IntegrityError('corrupt zip local header');
        const localNameLength = zip.readUInt16LE(localOffset + 26);
        const localExtraLength = zip.readUInt16LE(localOffset + 28);
        const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
        const data = zip.subarray(dataOffset, dataOffset + size);
        if (data.length !== size)
            throw new IntegrityError(`truncated zip entry: ${name}`);
        if (crc32(data) !== expectedCrc)
            throw new IntegrityError(`zip CRC mismatch: ${name}`);
        result.set(name, data);
        cursor += 46 + nameLength + extraLength + commentLength;
    }
    return result;
}
function buildManifest(kind, sourceAgentId, files, now) {
    return {
        format: kind === 'backup' ? REPO_BACKUP_FORMAT : REPO_EXPORT_FORMAT,
        format_version: REPO_ARCHIVE_VERSION,
        kind,
        created_at: isoNow(now),
        source_agent_id: sourceAgentId,
        files,
    };
}
export function createRepoArchive(kind, root, outputPath, now = new Date()) {
    return withFileLock(root, () => {
        const loaded = loadRepo(root);
        const index = readIndex(loaded.root);
        const entries = scanEntries(loaded.root);
        if (index.entries.length !== entries.length) {
            throw new IntegrityError('index is out of date; rebuild it before archiving');
        }
        const indexById = new Map(index.entries.map((entry) => [entry.id, entry.path]));
        for (const entry of entries) {
            if (indexById.get(entry.meta.id) !== entry.path) {
                throw new IntegrityError('index is out of date; rebuild it before archiving');
            }
        }
        const collected = collectFiles(loaded.root, kind);
        const manifest = buildManifest(kind, loaded.record.agent_id, collected.manifestFiles, now);
        const zipEntries = [
            { name: 'MANIFEST.json', data: Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8') },
            ...collected.files.map(({ path, data }) => ({ name: path, data })),
        ];
        const parent = dirname(outputPath);
        if (lstatOrNull(parent) === null)
            mkdirSync(parent, { recursive: true, mode: 0o700 });
        writeFileAtomic(parent, basename(outputPath), createZip(zipEntries, now));
        return manifest;
    });
}
export function verifyRepoArchive(path) {
    const errors = [];
    let kind = null;
    let format = null;
    let source = null;
    let files = 0;
    try {
        const zip = readArchiveBounded(path, REPO_ARCHIVE_LIMITS.maxArchiveBytes);
        const entries = extractStoredZip(zip);
        const manifest = manifestFromZip(zip);
        kind = manifest.kind;
        format = manifest.format;
        source = manifest.source_agent_id;
        files = manifest.files.length;
        for (const [name, data] of entries) {
            if (name === 'MANIFEST.json')
                continue;
            if (!allowedPath(manifest.kind, name)) {
                errors.push(`unexpected archive path: ${name}`);
                continue;
            }
            const expected = manifest.files.find((file) => file.path === name);
            if (expected === undefined) {
                errors.push(`archive file is not in manifest: ${name}`);
                continue;
            }
            if (expected.bytes !== data.length || expected.sha256 !== sha256(data)) {
                errors.push(`archive file hash mismatch: ${name}`);
            }
        }
        for (const file of manifest.files) {
            if (!entries.has(file.path))
                errors.push(`manifest file is missing: ${file.path}`);
        }
        const entryFiles = new Map();
        for (const file of manifest.files) {
            if (file.path.startsWith('entries/')) {
                const data = entries.get(file.path);
                if (data !== undefined)
                    entryFiles.set(file.path, data);
            }
        }
        const tombstoneIds = new Set();
        let maxTombstoneEpoch = 0;
        const checkRecord = (record, label) => {
            if (record.agent_id !== manifest.source_agent_id)
                errors.push(`tombstone ${record.id} belongs to another agent`);
            if (tombstoneIds.has(record.id))
                errors.push(`duplicate tombstone ${record.id}`);
            tombstoneIds.add(record.id);
            maxTombstoneEpoch = Math.max(maxTombstoneEpoch, record.epoch);
            if (entryFiles.has(record.path))
                errors.push(`deleted entry is still present: ${record.path}`);
            if (label !== record.id)
                errors.push(`tombstone id does not match its filename: ${label}`);
        };
        for (const [name, data] of entries) {
            if (!name.startsWith('tombstones/'))
                continue;
            try {
                if (name === 'tombstones/ledger.jsonl') {
                    for (const record of parseTombstoneLedger(data.toString('utf8')))
                        checkRecord(record, record.id);
                }
                else {
                    const id = name.slice('tombstones/'.length, -'.json'.length);
                    checkRecord(parseTombstone(data.toString('utf8'), id), id);
                }
            }
            catch (error) {
                errors.push(`tombstone ${name} is invalid: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
        const indexBytes = entries.get('index.json');
        if (indexBytes === undefined)
            errors.push('archive has no index.json');
        else {
            errors.push(...validateIndexAgainstEntries(indexBytes, entryFiles));
            try {
                const index = JSON.parse(indexBytes.toString('utf8'));
                for (const row of index.entries ?? []) {
                    if (typeof row.id === 'string' && tombstoneIds.has(row.id)) {
                        errors.push(`index contains deleted entry: ${row.id}`);
                    }
                }
            }
            catch {
                // validateIndexAgainstEntries already reports malformed JSON.
            }
        }
        if (manifest.kind === 'backup') {
            const repoBytes = entries.get('repo.json');
            if (repoBytes === undefined)
                errors.push('backup has no repo.json');
            else {
                try {
                    const repo = JSON.parse(repoBytes.toString('utf8'));
                    if (repo['agent_id'] !== manifest.source_agent_id)
                        errors.push('repo.json agent does not match source_agent_id');
                    const epoch = repo['death_epoch'] ?? 0;
                    if (!Number.isSafeInteger(epoch) || epoch < maxTombstoneEpoch) {
                        errors.push('repo.json.death_epoch is below a tombstone epoch');
                    }
                }
                catch {
                    errors.push('repo.json is not valid JSON');
                }
            }
            for (const contract of ['contracts/strong-rules.md', 'contracts/handbook.md']) {
                if (!entries.has(contract))
                    errors.push(`backup has no ${contract}`);
            }
        }
        else {
            if (entries.has('repo.json'))
                errors.push('export must not contain repo.json');
            if ([...entries.keys()].some((name) => name.startsWith('contracts/'))) {
                errors.push('export must not contain contracts/');
            }
        }
    }
    catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
    }
    return {
        valid: errors.length === 0,
        kind,
        format,
        source_agent_id: source,
        files,
        errors,
    };
}
function tombstoneSame(left, right) {
    return left.id === right.id &&
        left.agent_id === right.agent_id &&
        left.epoch === right.epoch &&
        left.deleted_at === right.deleted_at &&
        left.path === right.path &&
        left.sha256 === right.sha256 &&
        left.bytes === right.bytes;
}
function mergeTombstone(merged, record) {
    const previous = merged.get(record.id);
    if (previous === undefined) {
        merged.set(record.id, record);
        return;
    }
    if (previous.epoch > record.epoch)
        return;
    if (previous.epoch < record.epoch) {
        merged.set(record.id, record);
        return;
    }
    if (!tombstoneSame(previous, record)) {
        throw new IntegrityError(`conflicting tombstones for ${record.id} at epoch ${record.epoch}`);
    }
}
/**
 * Restore a verified backup into a new, absent target directory.
 *
 * The archive is staged in a sibling directory first; the target is published
 * only after the staged repository loads and its index matches its Entries.
 * Existing targets are never overwritten. When `currentRoot` is supplied, its
 * tombstones are merged with the archive's and always win over an older entry.
 */
export function restoreRepoBackup(path, targetRoot, when = new Date()) {
    const options = when instanceof Date ? { now: when } : when;
    const report = verifyRepoArchive(path);
    if (!report.valid) {
        throw new IntegrityError(`backup is not valid: ${report.errors.join('; ')}`);
    }
    if (report.kind !== 'backup')
        throw new ValidationError('restore requires a backup archive, not an export');
    if (lstatOrNull(targetRoot) !== null) {
        throw new ValidationError(`restore target already exists: ${targetRoot}`);
    }
    const zip = readArchiveBounded(path, REPO_ARCHIVE_LIMITS.maxArchiveBytes);
    const files = extractStoredZip(zip);
    const manifest = manifestFromZip(zip);
    const repoBytes = files.get('repo.json');
    if (repoBytes === undefined)
        throw new IntegrityError('backup has no repo.json');
    let repo;
    try {
        repo = JSON.parse(repoBytes.toString('utf8'));
    }
    catch {
        throw new IntegrityError('repo.json is not valid JSON');
    }
    const agentId = assertAgentId(repo['agent_id']);
    if (agentId !== manifest.source_agent_id)
        throw new IntegrityError('repo.json does not match source_agent_id');
    const currentTombstones = [];
    if (options.currentRoot !== undefined) {
        const current = loadRepo(options.currentRoot);
        if (current.record.agent_id !== agentId) {
            throw new ValidationError('current repository belongs to another Agent');
        }
        currentTombstones.push(...readTombstones(current.root));
    }
    const archiveTombstones = new Map();
    for (const [name, data] of files) {
        if (!name.startsWith('tombstones/'))
            continue;
        if (name === 'tombstones/ledger.jsonl') {
            for (const record of parseTombstoneLedger(data.toString('utf8'))) {
                archiveTombstones.set(record.id, record);
            }
            continue;
        }
        const id = name.slice('tombstones/'.length, -'.json'.length);
        archiveTombstones.set(id, parseTombstone(data.toString('utf8'), id));
    }
    const mergedTombstones = new Map();
    for (const record of archiveTombstones.values())
        mergeTombstone(mergedTombstones, record);
    for (const record of currentTombstones)
        mergeTombstone(mergedTombstones, record);
    let deathEpoch = Number.isSafeInteger(repo['death_epoch']) ? repo['death_epoch'] : 0;
    if (options.currentRoot !== undefined) {
        deathEpoch = Math.max(deathEpoch, loadRepo(options.currentRoot).record.death_epoch);
    }
    for (const record of mergedTombstones.values())
        deathEpoch = Math.max(deathEpoch, record.epoch);
    const parent = dirname(targetRoot);
    if (lstatOrNull(parent) === null)
        mkdirSync(parent, { recursive: true, mode: 0o700 });
    const staging = join(parent, `.restore-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    mkdirSync(staging, { recursive: false, mode: 0o700 });
    try {
        const written = [];
        const writeOne = (relativePath, data) => {
            const segments = relativePath.split('/');
            const name = segments.pop();
            const dir = ensureSafeSubdir(staging, segments, true);
            if (dir === null)
                throw new IntegrityError(`could not create restore directory for ${relativePath}`);
            writeFileAtomic(dir, name, data);
            written.push(relativePath);
        };
        // The archive index is never trusted after a tombstone merge. It is rebuilt
        // from the live Entries that actually survive restoration.
        const updatedRepo = { ...repo, death_epoch: deathEpoch };
        writeOne('repo.json', Buffer.from(JSON.stringify(updatedRepo, null, 2) + '\n', 'utf8'));
        for (const file of [...manifest.files].sort((left, right) => left.path.localeCompare(right.path))) {
            if (file.path === 'repo.json' || file.path === 'index.json')
                continue;
            if (file.path.startsWith('tombstones/'))
                continue;
            const data = files.get(file.path);
            if (data === undefined)
                throw new IntegrityError(`backup file is missing: ${file.path}`);
            if (file.path.startsWith('entries/')) {
                const parsed = parseEntryFile(data.toString('utf8'), file.path);
                if (mergedTombstones.has(parsed.meta.id))
                    continue;
            }
            writeOne(file.path, data);
        }
        for (const record of [...mergedTombstones.values()].sort((left, right) => left.id.localeCompare(right.id))) {
            writeOne(`tombstones/${record.id}.json`, Buffer.from(JSON.stringify(record, null, 2) + '\n', 'utf8'));
        }
        // Structural directories that a ZIP cannot represent.
        for (const dir of [['entries', 'agent'], ['entries', 'project'], ['tombstones'], ['workspace']]) {
            if (ensureSafeSubdir(staging, dir, true) === null) {
                throw new IntegrityError(`could not create restored ${dir.join('/')}`);
            }
        }
        const loaded = loadRepo(staging);
        if (loaded.record.agent_id !== agentId)
            throw new IntegrityError('restored repo.json agent changed during restore');
        rebuildIndex(staging);
        written.push('index.json');
        const index = readIndex(staging);
        const entries = scanEntries(staging);
        if (index.entries.length !== entries.length)
            throw new IntegrityError('restored index does not match restored entries');
        for (const entry of entries) {
            if (!index.entries.some((row) => row.id === entry.meta.id && row.path === entry.path)) {
                throw new IntegrityError(`restored index misses ${entry.meta.id}`);
            }
        }
        renameSync(staging, targetRoot);
        return { root: targetRoot, agent_id: agentId, files: written.length };
    }
    catch (error) {
        rmSync(staging, { recursive: true, force: true });
        throw error;
    }
}
