import { ValidationError } from "../core/errors.js";
import { ENTRY_IMPORTANCES, ENTRY_SCOPES, ENTRY_SOURCES, ENTRY_STATUSES, ENTRY_TYPES, LIMITS, } from "./types.js";
const FIELD_ORDER = [
    'id',
    'title',
    'summary',
    'type',
    'scope',
    'project',
    'tags',
    'status',
    'importance',
    'supersedes',
    'superseded_by',
    'source',
    'created_at',
    'updated_at',
];
const FIELD_SET = new Set(FIELD_ORDER);
const ID_RE = /^[a-z0-9][a-z0-9_-]{2,80}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
function oneLine(value, field, max) {
    if (typeof value !== 'string')
        throw new ValidationError(`${field} must be a string`);
    const text = value.trim();
    if (text === '')
        throw new ValidationError(`${field} must not be empty`);
    if (text.length > max)
        throw new ValidationError(`${field} is longer than ${max} characters`);
    if (/[\r\n]/.test(text))
        throw new ValidationError(`${field} must be a single line`);
    return text;
}
function enumValue(value, allowed, field) {
    if (typeof value !== 'string' || !allowed.includes(value)) {
        throw new ValidationError(`${field} must be one of ${allowed.join(', ')}`);
    }
    return value;
}
function isoValue(value, field) {
    if (typeof value !== 'string' || !ISO_RE.test(value) || Number.isNaN(Date.parse(value))) {
        throw new ValidationError(`${field} must be a canonical UTC ISO timestamp`);
    }
    return value;
}
function stringArray(value, field, maxItems, maxLength) {
    if (!Array.isArray(value))
        throw new ValidationError(`${field} must be an array`);
    if (value.length > maxItems)
        throw new ValidationError(`${field} has too many items`);
    const out = value.map((item, index) => {
        if (typeof item !== 'string')
            throw new ValidationError(`${field}[${index}] must be a string`);
        const text = item.trim();
        if (text === '' || text.length > maxLength || /[\r\n]/.test(text)) {
            throw new ValidationError(`${field}[${index}] is invalid`);
        }
        return text;
    });
    if (new Set(out).size !== out.length)
        throw new ValidationError(`${field} must not contain duplicates`);
    return out;
}
function parseScalar(raw, field) {
    const value = raw.trim();
    if (value === 'null')
        return null;
    if (value === '[]')
        return [];
    if (value.startsWith('[') && value.endsWith(']')) {
        const inner = value.slice(1, -1).trim();
        if (inner === '')
            return [];
        return splitFlow(inner, field).map((part) => parseStringToken(part, field));
    }
    return parseStringToken(value, field);
}
function parseStringToken(token, field) {
    const value = token.trim();
    if (value === '')
        throw new ValidationError(`${field} contains an empty value`);
    if (value.startsWith('"')) {
        try {
            const parsed = JSON.parse(value);
            if (typeof parsed !== 'string')
                throw new Error('not a string');
            return parsed;
        }
        catch {
            throw new ValidationError(`${field} contains invalid double-quoted string`);
        }
    }
    if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
        return value.slice(1, -1).replace(/''/g, "'");
    }
    return value;
}
function splitFlow(value, field) {
    const parts = [];
    let current = '';
    let quote = null;
    let escaped = false;
    for (let i = 0; i < value.length; i += 1) {
        const ch = value[i];
        if (quote !== null) {
            current += ch;
            if (escaped) {
                escaped = false;
                continue;
            }
            if (ch === '\\') {
                escaped = true;
                continue;
            }
            if (ch === quote)
                quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            current += ch;
            continue;
        }
        if (ch === ',') {
            parts.push(current.trim());
            current = '';
            continue;
        }
        current += ch;
    }
    if (quote !== null)
        throw new ValidationError(`${field} has an unterminated quoted value`);
    if (current.trim() !== '' || parts.length > 0)
        parts.push(current.trim());
    return parts;
}
function parseFields(frontmatter, sourcePath) {
    const values = new Map();
    for (const [index, rawLine] of frontmatter.split('\n').entries()) {
        const line = rawLine.trimEnd();
        if (line.trim() === '')
            continue;
        const match = /^([a-z_]+):\s*(.*)$/.exec(line);
        if (match === null) {
            throw new ValidationError(`${sourcePath}: frontmatter line ${index + 1} is not "key: value"`);
        }
        const key = match[1];
        if (!FIELD_SET.has(key))
            throw new ValidationError(`${sourcePath}: unknown frontmatter field ${key}`);
        if (values.has(key))
            throw new ValidationError(`${sourcePath}: duplicate frontmatter field ${key}`);
        values.set(key, parseScalar(match[2], key));
    }
    return values;
}
function required(values, key, sourcePath) {
    if (!values.has(key))
        throw new ValidationError(`${sourcePath}: missing frontmatter field ${key}`);
    return values.get(key);
}
function validateMeta(values, sourcePath) {
    const id = required(values, 'id', sourcePath);
    if (typeof id !== 'string' || !ID_RE.test(id)) {
        throw new ValidationError(`${sourcePath}: id is invalid`);
    }
    const title = oneLine(required(values, 'title', sourcePath), 'title', LIMITS.maxTitle);
    const summary = oneLine(required(values, 'summary', sourcePath), 'summary', LIMITS.maxSummary);
    const type = enumValue(required(values, 'type', sourcePath), ENTRY_TYPES, 'type');
    const scope = enumValue(required(values, 'scope', sourcePath), ENTRY_SCOPES, 'scope');
    const projectRaw = required(values, 'project', sourcePath);
    let project;
    if (projectRaw === null) {
        project = null;
    }
    else {
        project = oneLine(projectRaw, 'project', LIMITS.maxProject);
    }
    if (scope === 'agent' && project !== null) {
        throw new ValidationError(`${sourcePath}: scope "agent" requires project: null`);
    }
    if (scope === 'project' && project === null) {
        throw new ValidationError(`${sourcePath}: scope "project" requires a project id`);
    }
    if (scope === 'project' && project !== null && project.startsWith('.')) {
        throw new ValidationError(`${sourcePath}: project id must not start with a dot`);
    }
    const tags = stringArray(required(values, 'tags', sourcePath), 'tags', LIMITS.maxTags, LIMITS.maxTag);
    const status = enumValue(required(values, 'status', sourcePath), ENTRY_STATUSES, 'status');
    const importance = enumValue(required(values, 'importance', sourcePath), ENTRY_IMPORTANCES, 'importance');
    const supersedes = stringArray(required(values, 'supersedes', sourcePath), 'supersedes', LIMITS.maxTags, 80);
    for (const candidate of supersedes) {
        if (!ID_RE.test(candidate))
            throw new ValidationError(`${sourcePath}: supersedes contains invalid id ${candidate}`);
    }
    const supersededByRaw = required(values, 'superseded_by', sourcePath);
    let superseded_by;
    if (supersededByRaw === null) {
        superseded_by = null;
    }
    else {
        if (typeof supersededByRaw !== 'string' || !ID_RE.test(supersededByRaw)) {
            throw new ValidationError(`${sourcePath}: superseded_by is invalid`);
        }
        superseded_by = supersededByRaw;
    }
    if (status === 'superseded' && superseded_by === null) {
        throw new ValidationError(`${sourcePath}: status "superseded" requires superseded_by`);
    }
    if (superseded_by !== null && superseded_by === id) {
        throw new ValidationError(`${sourcePath}: an entry cannot supersede itself`);
    }
    const source = enumValue(required(values, 'source', sourcePath), ENTRY_SOURCES, 'source');
    const createdAt = isoValue(required(values, 'created_at', sourcePath), 'created_at');
    const updatedAt = isoValue(required(values, 'updated_at', sourcePath), 'updated_at');
    if (Date.parse(updatedAt) < Date.parse(createdAt)) {
        throw new ValidationError(`${sourcePath}: updated_at precedes created_at`);
    }
    return {
        id,
        title,
        summary,
        type,
        scope,
        project,
        tags,
        status,
        importance,
        supersedes,
        superseded_by,
        source,
        created_at: createdAt,
        updated_at: updatedAt,
    };
}
export function parseEntryFile(text, sourcePath) {
    const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    if (!normalized.startsWith('---\n')) {
        throw new ValidationError(`${sourcePath}: missing opening frontmatter delimiter`);
    }
    const end = normalized.indexOf('\n---\n', 4);
    if (end === -1)
        throw new ValidationError(`${sourcePath}: missing closing frontmatter delimiter`);
    const frontmatter = normalized.slice(4, end);
    const body = normalized.slice(end + 5).trim();
    if (body === '')
        throw new ValidationError(`${sourcePath}: body must not be empty`);
    if (Buffer.byteLength(body, 'utf8') > LIMITS.maxBody) {
        throw new ValidationError(`${sourcePath}: body is too large`);
    }
    const meta = validateMeta(parseFields(frontmatter, sourcePath), sourcePath);
    return { meta, body };
}
function serializeScalar(value) {
    if (value === null)
        return 'null';
    if (Array.isArray(value))
        return `[${value.map((item) => JSON.stringify(item)).join(', ')}]`;
    return JSON.stringify(value);
}
export function serializeEntryFile(meta, body) {
    const lines = ['---'];
    for (const key of FIELD_ORDER) {
        const value = meta[key];
        lines.push(`${key}: ${serializeScalar(value)}`);
    }
    lines.push('---', '', body.trim(), '');
    return lines.join('\n');
}
