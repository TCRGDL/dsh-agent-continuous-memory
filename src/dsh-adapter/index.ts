import { NotFoundError, ValidationError } from '../core/errors.ts';
import { openSessionContext, renderSessionBootstrap } from '../host/context.ts';
import type { SessionContext } from '../host/context.ts';
import { bindSession } from '../host/sessions.ts';
import {
  archiveEntry,
  createEntry,
  deleteEntry,
  initializeRepoFromTemplate,
  readEntry,
  searchEntries,
  supersedeEntry,
} from '../memory-repo/index.ts';
import type {
  CreateEntryInput,
  EntryImportance,
  EntryScope,
  EntryStatus,
  EntryType,
} from '../memory-repo/types.ts';
import { ENTRY_IMPORTANCES, ENTRY_SCOPES, ENTRY_STATUSES, ENTRY_TYPES } from '../memory-repo/types.ts';

/** The subset of the DSH tool execution context this adapter relies on. */
export interface DshExecutionLike {
  readonly agent?: {
    readonly id?: string;
    /** DSH Session projection used by agentPresets.presetForSession. */
    readonly session?: unknown;
  };
}

export interface DshAdapterOptions {
  /** Host-owned preset binding file. Never supplied by the model. */
  readonly presetBindingsPath: string;
  /** Host-owned session binding file. Never supplied by the model. */
  readonly sessionsPath: string;
  readonly host?: string;
  /** Bind an unbound session from the user-selected DSH preset. */
  readonly autoBind?: boolean;
  /** Resolve the current DSH preset from host-only context. */
  readonly resolvePresetForSession?: (exec: DshExecutionLike) => string | null;
  /** Host-owned directory containing the generic repo template. */
  readonly templateDir?: string;
}

export interface DshToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly output: {
    readonly schema: Record<string, unknown>;
    render(args: unknown, value: unknown): Array<{ type: 'text'; text: string }>;
  };
  execute(args: unknown, exec: DshExecutionLike): unknown | Promise<unknown>;
}

function outputSchema(schema: Record<string, unknown>): DshToolDefinition['output'] {
  return {
    schema,
    render(_args, value) {
      return [{ type: 'text', text: JSON.stringify(value) }];
    },
  };
}

const CONTEXT_OUTPUT = outputSchema({
  type: 'object',
  additionalProperties: false,
  properties: { text: { type: 'string' } },
  required: ['text'],
});

const ADD_OUTPUT = outputSchema({
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string' },
    path: { type: 'string' },
    status: { type: 'string' },
  },
  required: ['id', 'path', 'status'],
});

const SEARCH_OUTPUT = outputSchema({
  type: 'object',
  additionalProperties: false,
  properties: { entries: { type: 'array', items: { type: 'object' } } },
  required: ['entries'],
});

const READ_OUTPUT = outputSchema({
  type: 'object',
  additionalProperties: false,
  properties: {
    meta: { type: 'object' },
    body: { type: 'string' },
    path: { type: 'string' },
  },
  required: ['meta', 'body', 'path'],
});

const DELETE_OUTPUT = outputSchema({
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string' },
    deleted_at: { type: 'string' },
    path: { type: 'string' },
  },
  required: ['id', 'deleted_at', 'path'],
});

const STATUS_OUTPUT = outputSchema({
  type: 'object',
  additionalProperties: false,
  properties: { id: { type: 'string' }, status: { type: 'string' } },
  required: ['id', 'status'],
});

const SUPERSEDE_OUTPUT = outputSchema({
  type: 'object',
  additionalProperties: false,
  properties: {
    old: { type: 'string' },
    by: { type: 'string' },
    status: { type: 'string' },
  },
  required: ['old', 'by', 'status'],
});

const INIT_OUTPUT = outputSchema({
  type: 'object',
  additionalProperties: false,
  properties: {
    repo_root: { type: 'string' },
    agent_id: { type: 'string' },
    files: { type: 'integer' },
  },
  required: ['repo_root', 'agent_id', 'files'],
});

function objectSchema(
  properties: Record<string, unknown>,
  required: string[] = [],
): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    properties,
    ...(required.length === 0 ? {} : { required }),
  };
}

function sessionIdFromExecution(exec: DshExecutionLike): string {
  const id = exec.agent?.id;
  if (typeof id !== 'string' || id.trim() === '') {
    throw new ValidationError(
      'HOST_SESSION_UNAVAILABLE: DSH tool execution has no agent SessionId',
    );
  }
  return id;
}

/**
 * Resolve the Agent context from the DSH execution context.
 *
 * The only identity input is `exec.agent.id`. Binding paths and host namespace
 * are adapter configuration, not model arguments.
 */
export function contextFromExecution(
  options: DshAdapterOptions,
  exec: DshExecutionLike,
): SessionContext {
  const host = options.host ?? 'dsh';
  const sessionId = sessionIdFromExecution(exec);
  try {
    return openSessionContext(options.presetBindingsPath, options.sessionsPath, host, sessionId);
  } catch (error) {
    if (!(error instanceof NotFoundError) || options.autoBind !== true) throw error;
    const presetId = options.resolvePresetForSession?.(exec) ?? null;
    if (presetId === null || presetId.trim() === '') throw error;
    bindSession(options.presetBindingsPath, options.sessionsPath, {
      host,
      sessionId,
      presetId,
    });
    return openSessionContext(options.presetBindingsPath, options.sessionsPath, host, sessionId);
  }
}

function asRecord(args: unknown): Record<string, unknown> {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new ValidationError('tool arguments must be an object');
  }
  return args as Record<string, unknown>;
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ValidationError(`${key} must be a non-empty string`);
  }
  return value;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new ValidationError(`${key} must be a string`);
  return value;
}

function optionalStringArray(args: Record<string, unknown>, key: string): string[] | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new ValidationError(`${key} must be a string array`);
  }
  return value as string[];
}

function enumValue<T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string,
): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new ValidationError(`${field} must be one of ${allowed.join(', ')}`);
  }
  return value as T;
}

function addInput(args: Record<string, unknown>): CreateEntryInput {
  const scope = enumValue<EntryScope>(args['scope'], ENTRY_SCOPES, 'scope');
  const type = enumValue<EntryType>(args['type'], ENTRY_TYPES, 'type');
  if (scope === undefined || type === undefined) {
    throw new ValidationError('scope and type are required');
  }
  return {
    title: requiredString(args, 'title'),
    summary: requiredString(args, 'summary'),
    type,
    scope,
    ...(args['project'] === undefined ? {} : { project: args['project'] as string | null }),
    ...(optionalStringArray(args, 'tags') === undefined ? {} : { tags: optionalStringArray(args, 'tags') }),
    ...(enumValue<EntryImportance>(args['importance'], ENTRY_IMPORTANCES, 'importance') === undefined
      ? {}
      : { importance: enumValue<EntryImportance>(args['importance'], ENTRY_IMPORTANCES, 'importance') }),
    body: requiredString(args, 'body'),
  };
}

/** Plain tool definitions; a DSH Host entry can pass these to `ctx.tools.register`. */
export function createMemoryTools(options: DshAdapterOptions): DshToolDefinition[] {
  return [
    {
      name: 'memory_repo_init',
      description:
        'Create a new Agent memory repository from the bundled template. The target must be absent or empty; an existing repository is never overwritten. Does not bind the current session.',
      parameters: objectSchema(
        {
          target_path: { type: 'string' },
          agent_id: { type: 'string' },
        },
        ['target_path', 'agent_id'],
      ),
      output: INIT_OUTPUT,
      execute(args) {
        if (options.templateDir === undefined || options.templateDir.trim() === '') {
          throw new ValidationError('memory_repo_init is unavailable: templateDir is not configured');
        }
        const input = asRecord(args);
        const target = requiredString(input, 'target_path');
        const result = initializeRepoFromTemplate(
          options.templateDir,
          target,
          requiredString(input, 'agent_id'),
        );
        return {
          repo_root: target,
          agent_id: result.record.agent_id,
          files: result.files,
        };
      },
    },
    {
      name: 'memory_context',
      description:
        'Load this Agent session\'s P0/P1 memory contracts. Does not load the entry index.',
      parameters: objectSchema({}),
      output: CONTEXT_OUTPUT,
      execute(_args, exec) {
        return { text: renderSessionBootstrap(contextFromExecution(options, exec)) };
      },
    },
    {
      name: 'memory_add',
      description:
        'Create one durable memory Entry in this session\'s Agent repository. The host owns ids, paths, timestamps and the index.',
      parameters: objectSchema(
        {
          title: { type: 'string' },
          summary: { type: 'string', maxLength: 200 },
          type: { type: 'string', enum: [...ENTRY_TYPES] },
          scope: { type: 'string', enum: [...ENTRY_SCOPES] },
          project: { type: ['string', 'null'] },
          tags: { type: 'array', items: { type: 'string' } },
          importance: { type: 'string', enum: [...ENTRY_IMPORTANCES] },
          body: { type: 'string' },
        },
        ['title', 'summary', 'type', 'scope', 'body'],
      ),
      output: ADD_OUTPUT,
      execute(args, exec) {
        const context = contextFromExecution(options, exec);
        const entry = createEntry(context.binding.repo_root, addInput(asRecord(args)));
        return { id: entry.meta.id, path: entry.path, status: entry.meta.status };
      },
    },
    {
      name: 'memory_search',
      description:
        'Search this Agent\'s generated index and return metadata only. Read full text with memory_read.',
      parameters: objectSchema({
        query: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        scope: { type: 'string', enum: [...ENTRY_SCOPES] },
        project: { type: 'string' },
        status: { type: 'string', enum: [...ENTRY_STATUSES] },
        type: { type: 'string', enum: [...ENTRY_TYPES] },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      }),
      output: SEARCH_OUTPUT,
      execute(args, exec) {
        const context = contextFromExecution(options, exec);
        const input = asRecord(args);
        return { entries: searchEntries(context.binding.repo_root, {
          ...(optionalString(input, 'query') === undefined ? {} : { query: optionalString(input, 'query') }),
          ...(optionalStringArray(input, 'tags') === undefined ? {} : { tags: optionalStringArray(input, 'tags') }),
          ...(enumValue<EntryScope>(input['scope'], ENTRY_SCOPES, 'scope') === undefined
            ? {}
            : { scope: enumValue<EntryScope>(input['scope'], ENTRY_SCOPES, 'scope') }),
          ...(optionalString(input, 'project') === undefined ? {} : { project: optionalString(input, 'project') }),
          ...(enumValue<EntryStatus>(input['status'], ENTRY_STATUSES, 'status') === undefined
            ? {}
            : { status: enumValue<EntryStatus>(input['status'], ENTRY_STATUSES, 'status') }),
          ...(enumValue<EntryType>(input['type'], ENTRY_TYPES, 'type') === undefined
            ? {}
            : { type: enumValue<EntryType>(input['type'], ENTRY_TYPES, 'type') }),
          ...(input['limit'] === undefined ? {} : { limit: input['limit'] as number }),
        }) };
      },
    },
    {
      name: 'memory_read',
      description: 'Read one full Entry from this Agent\'s repository by id.',
      parameters: objectSchema({ id: { type: 'string' } }, ['id']),
      output: READ_OUTPUT,
      execute(args, exec) {
        const context = contextFromExecution(options, exec);
        const entry = readEntry(context.binding.repo_root, requiredString(asRecord(args), 'id'));
        return { meta: entry.meta, body: entry.body, path: entry.path };
      },
    },
    {
      name: 'memory_delete',
      description: 'Delete one Entry with a tombstone. The Entry file is removed; the tombstone prevents reuse and survives backup.',
      parameters: objectSchema({ id: { type: 'string' } }, ['id']),
      output: DELETE_OUTPUT,
      execute(args, exec) {
        const context = contextFromExecution(options, exec);
        const tombstone = deleteEntry(context.binding.repo_root, requiredString(asRecord(args), 'id'));
        return { id: tombstone.id, deleted_at: tombstone.deleted_at, path: `tombstones/${tombstone.id}.json` };
      },
    },
    {
      name: 'memory_archive',
      description: 'Archive one Entry in this Agent\'s repository.',
      parameters: objectSchema({ id: { type: 'string' } }, ['id']),
      output: STATUS_OUTPUT,
      execute(args, exec) {
        const context = contextFromExecution(options, exec);
        const entry = archiveEntry(context.binding.repo_root, requiredString(asRecord(args), 'id'));
        return { id: entry.meta.id, status: entry.meta.status };
      },
    },
    {
      name: 'memory_supersede',
      description: 'Mark one Entry as superseded by another Entry in this Agent\'s repository.',
      parameters: objectSchema({ id: { type: 'string' }, by: { type: 'string' } }, ['id', 'by']),
      output: SUPERSEDE_OUTPUT,
      execute(args, exec) {
        const context = contextFromExecution(options, exec);
        const input = asRecord(args);
        const result = supersedeEntry(
          context.binding.repo_root,
          requiredString(input, 'id'),
          requiredString(input, 'by'),
        );
        return {
          old: result.old.meta.id,
          by: result.next.meta.id,
          status: result.old.meta.status,
        };
      },
    },
  ];
}
