#!/usr/bin/env node
/**
 * Small CLI over the library. Dependency-free and boring on purpose: every
 * command maps to one service call, so tests and humans exercise the same code.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MemoryService } from './core/memory-service.ts';
import { summarizeIndex } from './indexing/indexer.ts';
import { loadPolicy, setPolicyFlag } from './core/access-policy.ts';
import { buildReviewPack } from './review/review-pack.ts';
import { UsageError, ValidationError } from './core/errors.ts';
import { LEGACY_MAINTENANCE } from './core/memory-service.ts';
import { AgentLock, breakLock, lockStatus } from './core/lock.ts';
import { createRootBackup } from './backup/create.ts';
import { createAgentExport } from './backup/export.ts';
import { verifyArchive } from './backup/verify.ts';
import { readArchiveBounded } from './backup/read-archive.ts';
import { createRepoArchive, restoreRepoBackup, verifyRepoArchive } from './memory-repo/archive.ts';
import { initAgentWorkspace, migrateAgentWorkspace } from './workspace/initialize.ts';
import { assertInteractiveTty } from './workspace/tty.ts';
import { inspectAgent, inspectRoot, personasOf } from './workspace/inspect.ts';
import type { VerifyReport } from './backup/verify.ts';
import { INPUT_KINDS } from './core/memory-types.ts';
import { kindOf, statusOf } from './core/meta.ts';
import type { PolicyKey } from './core/memory-types.ts';
import {
  archiveEntry,
  checkRepo,
  compactTombstones,
  createEntry,
  deleteEntry,
  gcTombstonedEntries,
  initMemoryRepo,
  loadRepo,
  readEntry,
  readIndex,
  scanEntries,
  searchEntries,
  supersedeEntry,
  updateEntry,
} from './memory-repo/index.ts';
import { ENTRY_IMPORTANCES, ENTRY_SCOPES, ENTRY_STATUSES, ENTRY_TYPES } from './memory-repo/types.ts';
import type { EntryImportance, EntryScope, EntryStatus, EntryType } from './memory-repo/types.ts';
import {
  bindPreset,
  initHostBindings,
  listPresetBindings,
  resolvePreset,
} from './host/bindings.ts';
import {
  bindSession,
  initSessionBindings,
  resolveSession,
} from './host/sessions.ts';
import { openSessionContext, renderSessionBootstrap } from './host/context.ts';

interface Args {
  [key: string]: string | boolean | undefined;
}

const BOOLEAN_FLAGS = new Set(['json', 'help', 'include-archived', 'force', 'legacy-maintenance']);

/** Commands that bypass the generic lock wrapper and manage locking themselves. */
const LOCK_EXEMPT = new Set(['', 'help', 'lock', 'pack', 'backup', 'export', 'agent', 'persona', 'repo', 'host', 'memory']);

/** Commands with strict subcommand parsing (1a-6.4 / 1a-7.2). */
const STRICT_COMMANDS = new Set(['backup', 'export', 'agent', 'persona', 'repo', 'host', 'memory']);

const STRICT_ACTIONS: Record<string, readonly string[]> = {
  backup: ['create', 'verify'],
  export: ['create', 'verify'],
  agent: ['list', 'status', 'init', 'migrate'],
  persona: ['list', 'create', 'disable'],
  repo: ['init', 'show', 'check', 'backup', 'export', 'verify', 'restore', 'gc', 'compact'],
  host: ['init', 'bind', 'resolve', 'list', 'session-init', 'session-bind', 'session-resolve'],
  memory: ['add', 'list', 'search', 'read', 'context', 'archive', 'delete', 'supersede', 'update'],
};

const STRICT_ALLOWED: Record<string, Record<string, readonly string[]>> = {
  backup: {
    create: ['action', 'root', 'out', 'format-version'],
    verify: ['action', 'file'],
  },
  export: {
    create: ['action', 'root', 'agent', 'out', 'format-version'],
    verify: ['action', 'file'],
  },
  agent: {
    list: ['action', 'root', 'json'],
    status: ['action', 'root', 'agent', 'json'],
    init: ['action', 'root', 'agent'],
    migrate: ['action', 'root', 'agent'],
  },
  persona: {
    list: ['action', 'root', 'agent', 'json'],
    create: ['action', 'root', 'agent', 'json'],
    disable: ['action', 'root', 'agent', 'json'],
  },
  repo: {
    init: ['action', 'repo', 'agent'],
    show: ['action', 'repo', 'json'],
    backup: ['action', 'repo', 'out', 'json'],
    export: ['action', 'repo', 'out', 'json'],
    verify: ['action', 'file', 'json'],
    restore: ['action', 'file', 'repo', 'current', 'json'],
    gc: ['action', 'repo', 'json'],
    check: ['action', 'repo', 'json'],
    compact: ['action', 'repo', 'json'],
  },
  host: {
    init: ['action', 'bindings', 'primary'],
    bind: ['action', 'bindings', 'preset', 'agent', 'repo'],
    resolve: ['action', 'bindings', 'preset', 'json'],
    list: ['action', 'bindings', 'json'],
    'session-init': ['action', 'sessions'],
    'session-bind': ['action', 'bindings', 'sessions', 'host', 'session', 'preset'],
    'session-resolve': ['action', 'bindings', 'sessions', 'host', 'session', 'json'],
  },
  memory: {
    add: ['action', 'bindings', 'sessions', 'host', 'session', 'title', 'summary', 'type', 'scope', 'project', 'tags', 'body', 'importance'],
    list: ['action', 'bindings', 'sessions', 'host', 'session', 'json'],
    search: ['action', 'bindings', 'sessions', 'host', 'session', 'query', 'tags', 'scope', 'project', 'status', 'type', 'limit', 'json'],
    read: ['action', 'bindings', 'sessions', 'host', 'session', 'id', 'json'],
    context: ['action', 'bindings', 'sessions', 'host', 'session', 'json'],
    archive: ['action', 'bindings', 'sessions', 'host', 'session', 'id'],
    delete: ['action', 'bindings', 'sessions', 'host', 'session', 'id'],
    supersede: ['action', 'bindings', 'sessions', 'host', 'session', 'id', 'by'],
    update: ['action', 'bindings', 'sessions', 'host', 'session', 'id', 'title', 'summary', 'tags', 'importance', 'body', 'status'],
  },
};

function parseArgs(argv: readonly string[]): { command: string; args: Args } {
  const [command = '', ...rest] = argv;
  const args: Args = {};
  const seen = new Set<string>();
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]!;
    if (!token.startsWith('--')) {
      // `lock status|break` and `backup|export create|verify` are the only
      // positional subcommands; accept the action anywhere.
      const actions = command === 'lock' ? ['status', 'break'] : STRICT_ACTIONS[command];
      if (actions !== undefined && args['action'] === undefined && actions.includes(token)) {
        args['action'] = token;
        continue;
      }
      if (STRICT_COMMANDS.has(command)) {
        throw new UsageError(
          args['action'] === undefined
            ? `${command} expects "create" or "verify"; got ${JSON.stringify(token)}`
            : `unexpected extra argument for ${command} ${String(args['action'])}: ${JSON.stringify(token)}`,
        );
      }
      throw new ValidationError(`unexpected argument: ${token}`);
    }
    const name = token.slice(2);
    if (STRICT_COMMANDS.has(command) && seen.has(name)) {
      throw new UsageError(`flag --${name} was specified more than once`);
    }
    seen.add(name);
    if (BOOLEAN_FLAGS.has(name)) {
      args[name] = true;
      continue;
    }
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) {
      // Missing values are usage errors for the strict commands (exit 2);
      // existing commands keep their historical ValidationError behaviour.
      if (STRICT_COMMANDS.has(command)) {
        throw new UsageError(`flag --${name} needs a value`);
      }
      throw new ValidationError(`flag --${name} needs a value`);
    }
    args[name] = value;
    i += 1;
  }
  return { command, args };
}

function required(args: Args, name: string): string {
  const value = args[name];
  if (typeof value !== 'string' || value === '') {
    throw new ValidationError(`missing required flag --${name}`);
  }
  return value;
}

function optional(args: Args, name: string): string | undefined {
  const value = args[name];
  return typeof value === 'string' ? value : undefined;
}

function serviceFrom(
  args: Args,
  legacyMaintenance = false,
  lock: AgentLock | null = null,
): MemoryService {
  if (legacyMaintenance) {
    if (args['legacy-maintenance'] !== true) {
      throw new UsageError('legacy maintenance requires --legacy-maintenance');
    }
    assertInteractiveTty();
    return new MemoryService({
      root: optional(args, 'root'),
      agentId: required(args, 'agent'),
      ...(lock === null ? {} : { lock }),
      [LEGACY_MAINTENANCE]: true,
    });
  }
  return new MemoryService({
    root: optional(args, 'root'),
    agentId: required(args, 'agent'),
    ...(lock === null ? {} : { lock }),
  });
}

function agentJson(agent: ReturnType<typeof inspectRoot>['agents'][number]) {
  return {
    agentId: agent.agentId,
    state: agent.state,
    directoryPresent: agent.directoryPresent,
    workspacePresent: agent.workspacePresent,
    ...(agent.workspace === null
      ? {}
      : {
          displayName: agent.workspace.displayName,
          templateVersion: agent.workspace.templateVersion,
          personaCount: agent.workspace.personas.length,
        }),
    diagnostics: [...agent.diagnostics],
  };
}

function requiredUsage(args: Args, name: string): string {
  const value = args[name];
  if (typeof value !== 'string' || value === '') {
    throw new UsageError(`missing required flag --${name}`);
  }
  return value;
}

/** Validate a strict (backup/export) subcommand and its flag allowlist. */
function strictAction(command: string, args: Args): string {
  const action = optional(args, 'action');
  const actions = STRICT_ACTIONS[command] ?? [];
  if (action === undefined || !actions.includes(action)) {
    const expected = actions.map((value) => `"${value}"`).join(' or ');
    throw new UsageError(`${command} expects ${expected}`);
  }
  const allowed = new Set(STRICT_ALLOWED[command]?.[action] ?? []);
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) {
      throw new UsageError(`--${key} is not supported by ${command} ${action}`);
    }
  }
  return action;
}


function archiveFormatVersion(args: Args): 2 | 3 {
  const raw = optional(args, 'format-version');
  if (raw === undefined) return 3;
  if (raw === '2') return 2;
  if (raw === '3') return 3;
  throw new UsageError('--format-version must be 2 or 3');
}

function printVerifyReport(file: string, report: VerifyReport): number {
  if (!report.valid) {
    console.error(`[VERIFY] ${file} is not a valid ${report.kind} archive`);
    for (const error of report.errors) console.error(`  - ${error}`);
    return 3;
  }
  const manifest = report.manifest;
  if (manifest === undefined) {
    console.error('[VERIFY] archive has no manifest after verification');
    return 3;
  }
  const payloadBytes = manifest.files.reduce((sum, entry) => sum + entry.bytes, 0);
  const tombstones = manifest.files.find((entry) => entry.path.endsWith('tombstones.jsonl'));
  console.log(`archive: ${file}`);
  console.log(`format: ${manifest.format}  version: ${manifest.format_version}`);
  console.log(`archive entries: ${report.entries.length}`);
  console.log(`payload files: ${manifest.files.length}`);
  console.log(`payload bytes: ${payloadBytes}`);
  const ledger = manifest.deletion_ledger;
  const ledgerText =
    ledger.status === 'included'
      ? `included; count ${ledger.tombstone_count}; ${ledger.bytes} bytes; durability ${ledger.ledger_durability}`
      : 'unavailable_in_1a';
  console.log(`tombstone payload: ${tombstones?.bytes ?? 0} bytes; deletion history: ${ledgerText}`);
  console.log('valid: true');
  console.log(
    'note: structure/hash verification only; restore/import is not implemented and this does not imply a safe restore',
  );
  return 0;
}

function main(argv: readonly string[]): number {
  const { command, args } = parseArgs(argv);

  const lock = LOCK_EXEMPT.has(command)
    ? null
    : AgentLock.acquire(optional(args, 'root'), { command });

  try {
    switch (command) {
    case 'init': {
      const service = serviceFrom(args, false, lock);
      const report = service.init();
      // Reaching this line means recovery had nothing unresolved.
      console.log(`initialised agent ${service.agentId} at ${service.store.memoriesDirPath()}`);
      if (report.restored.length > 0) console.log(`recovered: ${report.restored.join(', ')}`);
      if (report.purged.length > 0) console.log(`purged:    ${report.purged.join(', ')}`);
      if (report.cleared.length > 0) console.log(`cleared:   ${report.cleared.join(', ')} (stale records)`);
      return 0;
    }

    case 'write': {
      const service = serviceFrom(args, args['legacy-maintenance'] === true, lock);
      const bodyFile = optional(args, 'body-file');
      const body = bodyFile ? readFileSync(resolve(bodyFile), 'utf8') : optional(args, 'body');
      if (!body) throw new ValidationError('provide --body or --body-file');

      // Required, not defaulted: an omitted class would otherwise be stored as
      // "distilled" and slip past the raw-egress switch.
      const contentClass = required(args, 'content-class');
      if (contentClass !== 'raw' && contentClass !== 'raw_conversation' && contentClass !== 'distilled') {
        throw new ValidationError('--content-class must be "raw_conversation" (or legacy "raw") or "distilled"');
      }

      const kindRaw = required(args, 'kind');
      if (!INPUT_KINDS.includes(kindRaw as (typeof INPUT_KINDS)[number])) {
        throw new ValidationError(
          `--kind must be one of ${INPUT_KINDS.join(', ')}; got ${JSON.stringify(kindRaw)}`,
        );
      }

      // The service API can create an archived card on purpose; the CLI must not
      // expose that yet, and a silently ignored flag would look like it worked.
      if (optional(args, 'status') !== undefined) {
        throw new ValidationError(
          '--status is not available on the CLI yet; archived cards can only be created through the service API',
        );
      }

      const sourceRefs =
        optional(args, 'source-refs')
          ?.split(',')
          .map((ref) => ref.trim())
          .filter(Boolean) ?? undefined;
      if (!optional(args, 'source') && (sourceRefs === undefined || sourceRefs.length === 0)) {
        throw new ValidationError('provide --source or --source-refs');
      }
      const record = service.create({
        kind: kindRaw as (typeof INPUT_KINDS)[number],
        title: required(args, 'title'),
        sourceId: optional(args, 'source'),
        sourceRefs,
        body,
        eventTime: optional(args, 'event-time') ?? null,
        tags: optional(args, 'tags')?.split(',').map((tag) => tag.trim()).filter(Boolean) ?? [],
        contentClass,
      });
      console.log(record.meta.id);
      return 0;
    }

    case 'read': {
      const service = serviceFrom(args);
      const record = service.read(required(args, 'id'));
      if (args['json']) {
        console.log(JSON.stringify(record.meta, null, 2));
      } else {
        console.log(`# ${record.meta.title}\n`);
        console.log(record.body);
      }
      return 0;
    }

    case 'list': {
      const service = serviceFrom(args);
      const records = service.list({ includeArchived: args['include-archived'] === true });
      if (args['json']) {
        console.log(JSON.stringify(records.map((record) => record.meta), null, 2));
      } else if (records.length === 0) {
        console.log('(no memories)');
      } else {
        for (const record of records) {
          console.log(
            `${record.meta.id}\t${kindOf(record.meta)}\t${statusOf(record.meta)}\t${record.meta.title}`,
          );
        }
      }
      return 0;
    }

    case 'archive':
    case 'unarchive': {
      const service = serviceFrom(args, args['legacy-maintenance'] === true, lock);
      const id = required(args, 'id');
      const record = command === 'archive' ? service.archive(id) : service.unarchive(id);
      console.log(`${command}d ${id} (status: ${statusOf(record.meta)})`);
      return 0;
    }

    case 'delete': {
      const service = serviceFrom(args, false, lock);
      const id = required(args, 'id');
      service.remove(id);
      console.log(`deleted ${id}`);
      return 0;
    }

    case 'recover': {
      const service = serviceFrom(args, false, lock);
      const report = service.recoverDeletions();
      if (args['json'] === true) {
        console.log(JSON.stringify(report));
      } else {
        console.log(
          `recovered: restored=${report.restored.length} purged=${report.purged.length} ` +
            `cleared=${report.cleared.length} needsAttention=${report.needsAttention.length}`,
        );
        for (const item of report.needsAttention) console.log(`blocked: ${item}`);
      }
      return report.needsAttention.length === 0 ? 0 : 1;
    }

    case 'reindex': {
      const service = serviceFrom(args, false, lock);
      console.log(summarizeIndex(service.reindex()));
      return 0;
    }

    case 'search': {
      const service = serviceFrom(args);
      const hits = service.search(required(args, 'query'), {
        includeArchived: args['include-archived'] === true,
      });
      for (const hit of hits) {
        console.log(`${hit.entry.id}\t${hit.entry.kind}\t${hit.entry.status}\t${hit.entry.title}`);
        if (hit.matchedIn === 'body') console.log(`    … ${hit.excerpt}`);
      }
      if (hits.length === 0) console.log('(no matches)');
      return 0;
    }

    case 'policy': {
      const root = optional(args, 'root');
      const set = optional(args, 'set');
      if (set) {
        const [key, raw] = set.split('=');
        if (!key || (raw !== 'true' && raw !== 'false')) {
          throw new ValidationError('--set expects key=true|false');
        }
        console.log(JSON.stringify(setPolicyFlag(root, key as PolicyKey, raw === 'true'), null, 2));
      } else {
        console.log(JSON.stringify(loadPolicy(root), null, 2));
      }
      return 0;
    }

    case 'pack': {
      const include = required(args, 'include')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
      const resultsFile = optional(args, 'test-results');

      const allowFlagged = optional(args, 'allow-flagged');
      const allowReason = optional(args, 'allow-reason');
      if (allowReason !== undefined && allowFlagged === undefined) {
        throw new ValidationError('--allow-reason requires --allow-flagged <paths>');
      }
      const sensitiveAllowlist =
        allowFlagged === undefined
          ? undefined
          : {
              paths: allowFlagged.split(',').map((item) => item.trim()).filter(Boolean),
              reason: required(args, 'allow-reason'),
            };

      const result = buildReviewPack({
        projectRoot: required(args, 'project'),
        outputDir: required(args, 'out'),
        include,
        reviewMarkdown: readFileSync(resolve(required(args, 'review')), 'utf8'),
        testResults: resultsFile ? readFileSync(resolve(resultsFile), 'utf8') : undefined,
        memoryRoot: optional(args, 'memory-root'),
        sensitiveAllowlist,
      });
      console.log(`zip:      ${result.zipPath}`);
      console.log(`manifest: ${result.sidecarPath}`);
      console.log(`files:    ${result.files.length} (${result.totalBytes} bytes)`);
      console.log(`entries:  ${result.zipEntries.length}`);
      const flagged = result.files.filter((file) => file.scan === 'flagged');
      console.log(`flagged:  ${flagged.length}`);
      for (const file of flagged) console.log(`  ! ${file.path} [${file.findings.join(', ')}]`);
      if (sensitiveAllowlist) {
        console.error(
          `[warn] allowlisted by hand: ${sensitiveAllowlist.paths.join(', ')} ` +
            `(reason: ${sensitiveAllowlist.reason}). The scan did not clear these.`,
        );
      }
      return 0;
    }

    case 'agent': {
      const action = strictAction('agent', args);
      const root = optional(args, 'root');
      if (action === 'list') {
        const report = inspectRoot(root);
        if (args['json']) {
          console.log(
            JSON.stringify(
              {
                rootExists: report.rootExists,
                rootState: report.rootState,
                registryPresent: report.registryPresent,
                agents: report.agents.map(agentJson),
              },
              null,
              2,
            ),
          );
          return 0;
        }
        console.log(`root: ${report.rootState}`);
        if (report.agents.length === 0) {
          console.log('(no Agent entries observed)');
          return 0;
        }
        for (const agent of report.agents) {
          console.log(`${agent.agentId}\t${agent.state}${agent.diagnostics.length ? '  !' : ''}`);
          for (const diagnostic of agent.diagnostics) console.log(`  ! ${diagnostic}`);
        }
        return 0;
      }

      if (action === 'status') {
        const agentId = requiredUsage(args, 'agent');
        const report = inspectAgent(root, agentId);
        const agent = report.agent;
        if (args['json']) {
          console.log(
            JSON.stringify(
              {
                rootExists: report.rootExists,
                rootState: report.rootState,
                registryPresent: report.registryPresent,
                agent: agentJson(agent),
              },
              null,
              2,
            ),
          );
          return 0;
        }
        console.log(`agent: ${agent.agentId}`);
        console.log(`root: ${report.rootState}`);
        console.log(`directory: ${agent.directoryPresent ? 'present' : 'absent'}`);
        console.log(`workspace: ${agent.workspacePresent ? agent.state : 'absent'}`);
        console.log(`state: ${agent.state}`);
        console.log(`registry: ${report.registryPresent ? 'present' : 'absent'}`);
        if (agent.workspace) {
          console.log(`display name: ${agent.workspace.displayName}`);
          console.log(`template version: ${agent.workspace.templateVersion}`);
          console.log(`personas: ${agent.workspace.personas.length}`);
        }
        for (const diagnostic of agent.diagnostics) console.log(`diagnostic: ${diagnostic}`);
        if (agent.state === 'uninitialized') {
          console.log(
            'note: no registration was observed now; this does not prove the Agent was never initialized',
          );
        }
        return 0;
      }

      assertInteractiveTty();
      const agentId = requiredUsage(args, 'agent');
      const lock = AgentLock.acquire(root, { command: `agent ${action}` });
      let code = 0;
      try {
        const result =
          action === 'init'
            ? initAgentWorkspace({ root, agentId, lock })
            : migrateAgentWorkspace({ root, agentId, lock });
        console.log(`agent ${result.status}: ${result.agentId}`);
        console.log(`workspace: ${result.workspacePath}`);
        console.log(`registry:  ${result.registryPath}`);
        console.log('main persona: main (active)');
      } finally {
        if (!lock.release()) {
          console.error(
            '[LOCK] warning: the lock file changed before release; ownership was not confirmed ' +
              'and no file was removed',
          );
          code = 1;
        }
      }
      return code;
    }

    case 'persona': {
      const action = strictAction('persona', args);
      if (action !== 'list') {
        throw new UsageError(`persona ${action} is not implemented in 1a-7`);
      }
      const agentId = requiredUsage(args, 'agent');
      const report = inspectAgent(optional(args, 'root'), agentId);
      const personas = personasOf(report.agent);
      if (args['json']) {
        console.log(
          JSON.stringify(
            {
              agentId,
              displayName: report.agent.workspace?.displayName ?? null,
              mainPersonaId: 'main',
              personas: personas.map((persona) => ({
                personaId: persona.personaId,
                displayName: persona.displayName,
                status: persona.status,
                createdAt: persona.createdAt,
                ...(persona.configRef === undefined ? {} : { configRef: persona.configRef }),
                main: persona.personaId === 'main',
              })),
            },
            null,
            2,
          ),
        );
        return 0;
      }
      console.log(`agent: ${agentId}${report.agent.workspace ? ` (${report.agent.workspace.displayName})` : ''}`);
      console.log(`template version: ${report.agent.workspace?.templateVersion ?? '?'}`);
      for (const persona of personas) {
        const marker = persona.personaId === 'main' ? '  [main]' : '';
        console.log(
          `${persona.personaId}\t${persona.displayName}\t${persona.status}\t${persona.createdAt}${marker}`,
        );
        if (persona.configRef !== undefined) console.log(`  config_ref: ${persona.configRef}`);
      }
      return 0;
    }

    case 'backup': {
      const action = strictAction('backup', args);
      if (action === 'create') {
        const out = requiredUsage(args, 'out');
        const root = optional(args, 'root');
        // Backup needs the live root lock; the handle is passed to the API so it
        // can assert ownership at entry and again before publishing.
        const lock = AgentLock.acquire(root, { command: 'backup create' });
        let code = 0;
        try {
          const manifest = createRootBackup({ root, outputPath: out, lock, formatVersion: archiveFormatVersion(args) });
          const memories = manifest.agents.reduce((sum, agent) => sum + agent.memory_count, 0);
          const legacy = manifest.agents.reduce((sum, agent) => sum + agent.legacy_count, 0);
          const v1 = manifest.agents.reduce((sum, agent) => sum + agent.v1_count, 0);
          console.log(`backup written: ${out}`);
          console.log(`format: ${manifest.format}  version: ${manifest.format_version}`);
          if (manifest.deletion_ledger.status === 'included') {
            console.log(
              `deletion ledger: included; tombstones ${manifest.deletion_ledger.tombstone_count}; ` +
                `bytes ${manifest.deletion_ledger.bytes}; durability ${manifest.deletion_ledger.ledger_durability}`,
            );
          }
          console.log(
            `agents: ${manifest.agents.length}  memories: ${memories} (legacy ${legacy}, v1 ${v1})`,
          );
          console.log(
            `policy: ${
              manifest.policy.included
                ? 'included (restore requires explicit opt-in)'
                : 'not included'
            }`,
          );
          console.log('plaintext archive: contains memory text; store it safely');
        } finally {
          if (!lock.release()) {
            console.error(
              '[LOCK] warning: the archive may already exist, but the lock file changed before release; ' +
                'ownership was not confirmed and no file was removed',
            );
            code = 1;
          }
        }
        return code;
      }

      const file = requiredUsage(args, 'file');
      return printVerifyReport(file, verifyArchive(readArchiveBounded(file), 'agentmemory-backup'));
    }

    case 'export': {
      const action = strictAction('export', args);
      if (action === 'create') {
        const out = requiredUsage(args, 'out');
        const agent = requiredUsage(args, 'agent');
        const root = optional(args, 'root');
        // Export is intentionally NOT wrapped in the root lock: the API performs
        // its own optimistic lock checks around two full scans.
        const manifest = createAgentExport({
          root,
          agentId: agent,
          outputPath: out,
          formatVersion: archiveFormatVersion(args),
        });
        const status = manifest.status_counts;
        console.log(`export written: ${out}`);
        console.log(`format: ${manifest.format}  version: ${manifest.format_version}`);
        if (manifest.deletion_ledger.status === 'included') {
          console.log(
            `deletion ledger: included; tombstones ${manifest.deletion_ledger.tombstone_count}; ` +
              `bytes ${manifest.deletion_ledger.bytes}; durability ${manifest.deletion_ledger.ledger_durability}`,
          );
        }
        console.log(
          `agent: ${manifest.source_agent_id}  memories: ${manifest.memory_count} ` +
            `(legacy ${manifest.legacy_count}, v1 ${manifest.v1_count}; ` +
            `active ${status['active'] ?? 0}, superseded ${status['superseded'] ?? 0}, ` +
            `archived ${status['archived'] ?? 0})`,
        );
        console.log(
          'note: optimistic double-scan, NOT an atomic snapshot; external writers bypassing ' +
            'AgentLock are not covered',
        );
        return 0;
      }

      const file = requiredUsage(args, 'file');
      return printVerifyReport(file, verifyArchive(readArchiveBounded(file), 'agentmemory-export'));
    }

    case 'lock': {
      const action = optional(args, 'action') ?? 'status';
      if (action === 'status') {
        console.log(JSON.stringify(lockStatus(optional(args, 'root')), null, 2));
        return 0;
      }
      if (action === 'break') {
        const reason = optional(args, 'reason') ?? '';
        const status = breakLock(optional(args, 'root'), {
          force: args['force'] === true,
          reason,
          ...(optional(args, 'expect-nonce') === undefined
            ? {}
            : { expectedNonce: optional(args, 'expect-nonce') }),
        });
        if (!status.held) {
          console.log('no lock file');
          return 0;
        }
        console.log(
          `broke lock held by pid ${status.info?.pid ?? 'unknown'} ` +
            `(reason: ${reason.trim()}; not a persistent audit record)`,
        );
        if (status.pidAlive === true) {
          console.error(
            `[LOCK] warning: pid ${status.info?.pid} still appears to be alive; ` +
              'breaking its lock may allow concurrent writes',
          );
        }
        return 0;
      }
      throw new ValidationError('lock expects "status" or "break"');
    }

    case 'repo': {
      const action = strictAction('repo', args);
      const repoRoot = optional(args, 'repo');
      if (action === 'init') {
        const record = initMemoryRepo(required(args, 'repo'), required(args, 'agent'));
        console.log(`repo initialised: ${record.agent_id}`);
        console.log(`root: ${resolve(required(args, 'repo'))}`);
        console.log(`template: ${record.template_version}`);
        return 0;
      }
      if (action === 'show') {
        const loaded = loadRepo(required(args, 'repo'));
        if (args['json']) {
          console.log(JSON.stringify({ root: loaded.root, repo: loaded.record }, null, 2));
        } else {
          console.log(`agent: ${loaded.record.agent_id}`);
          console.log(`template: ${loaded.record.template_version}`);
          console.log(`created: ${loaded.record.created_at}`);
          console.log(`root: ${loaded.root}`);
        }
        return 0;
      }
      if (action === 'backup' || action === 'export') {
        const manifest = createRepoArchive(
          action,
          required(args, 'repo'),
          required(args, 'out'),
        );
        if (args['json']) console.log(JSON.stringify(manifest, null, 2));
        else {
          console.log(`${action}: ${manifest.source_agent_id}`);
          console.log(`files: ${manifest.files.length}`);
          console.log(`out: ${required(args, 'out')}`);
        }
        return 0;
      }
      if (action === 'check') {
        const report = checkRepo(required(args, 'repo'));
        if (args['json']) console.log(JSON.stringify(report, null, 2));
        else {
          console.log(`valid: ${report.valid}`);
          console.log(`entries: ${report.entries}`);
          console.log(`tombstones: ${report.tombstones}`);
          for (const error of report.errors) console.log(`  ! ${error}`);
        }
        return report.valid ? 0 : 3;
      }
      if (action === 'compact') {
        const result = compactTombstones(required(args, 'repo'));
        if (args['json']) console.log(JSON.stringify(result, null, 2));
        else console.log(`moved: ${result.moved}; ledger: ${result.ledger}`);
        return 0;
      }
      if (action === 'gc') {
        const removed = gcTombstonedEntries(required(args, 'repo'));
        if (args['json']) console.log(JSON.stringify({ removed }, null, 2));
        else console.log(`removed: ${removed.length}`);
        return 0;
      }
      if (action === 'restore') {
        const current = optional(args, 'current');
        if (current === undefined) {
          console.error('warning: restore has no --current repository; tombstones inside the backup are the only death records');
        }
        const result = restoreRepoBackup(
          required(args, 'file'),
          required(args, 'repo'),
          current === undefined ? new Date() : { currentRoot: current },
        );
        if (args['json']) console.log(JSON.stringify(result, null, 2));
        else {
          console.log(`restored: ${result.agent_id}`);
          console.log(`root: ${result.root}`);
          console.log(`files: ${result.files}`);
        }
        return 0;
      }
      if (action === 'verify') {
        const report = verifyRepoArchive(required(args, 'file'));
        if (args['json']) console.log(JSON.stringify(report, null, 2));
        else {
          console.log(`file: ${required(args, 'file')}`);
          console.log(`valid: ${report.valid}`);
          if (report.format) console.log(`format: ${report.format}`);
          if (report.source_agent_id) console.log(`source: ${report.source_agent_id}`);
          for (const error of report.errors) console.log(`  ! ${error}`);
        }
        return report.valid ? 0 : 3;
      }
      throw new UsageError(`unsupported repo action: ${action}`);
    }

    case 'memory': {
      const action = strictAction('memory', args);
      const context = openSessionContext(
        required(args, 'bindings'),
        required(args, 'sessions'),
        required(args, 'host'),
        required(args, 'session'),
      );
      if (action === 'add') {
        const type = required(args, 'type');
        if (!ENTRY_TYPES.includes(type as EntryType)) {
          throw new ValidationError(`--type must be one of ${ENTRY_TYPES.join(', ')}`);
        }
        const scope = required(args, 'scope');
        if (!ENTRY_SCOPES.includes(scope as EntryScope)) {
          throw new ValidationError(`--scope must be one of ${ENTRY_SCOPES.join(', ')}`);
        }
        const importance = optional(args, 'importance');
        if (importance !== undefined && !ENTRY_IMPORTANCES.includes(importance as EntryImportance)) {
          throw new ValidationError(`--importance must be one of ${ENTRY_IMPORTANCES.join(', ')}`);
        }
        const entry = createEntry(context.binding.repo_root, {
          title: required(args, 'title'),
          summary: required(args, 'summary'),
          type: type as EntryType,
          scope: scope as EntryScope,
          ...(optional(args, 'project') === undefined ? {} : { project: optional(args, 'project') }),
          ...(optional(args, 'tags') === undefined
            ? {}
            : { tags: optional(args, 'tags')!.split(',').map((tag) => tag.trim()).filter(Boolean) }),
          ...(importance === undefined ? {} : { importance: importance as EntryImportance }),
          body: required(args, 'body'),
        });
        console.log(entry.meta.id);
        console.log(entry.path);
        return 0;
      }
      if (action === 'list') {
        const index = readIndex(context.binding.repo_root);
        if (args['json']) {
          console.log(JSON.stringify(index, null, 2));
        } else {
          for (const entry of index.entries) {
            console.log(`${entry.id}\t${entry.scope}\t${entry.status}\t${entry.title}`);
          }
        }
        return 0;
      }
      if (action === 'search') {
        const scope = optional(args, 'scope');
        if (scope !== undefined && !ENTRY_SCOPES.includes(scope as EntryScope)) {
          throw new ValidationError(`--scope must be one of ${ENTRY_SCOPES.join(', ')}`);
        }
        const status = optional(args, 'status');
        if (status !== undefined && !ENTRY_STATUSES.includes(status as EntryStatus)) {
          throw new ValidationError(`--status must be one of ${ENTRY_STATUSES.join(', ')}`);
        }
        const type = optional(args, 'type');
        if (type !== undefined && !ENTRY_TYPES.includes(type as EntryType)) {
          throw new ValidationError(`--type must be one of ${ENTRY_TYPES.join(', ')}`);
        }
        const limitRaw = optional(args, 'limit');
        const limit = limitRaw === undefined ? undefined : Number(limitRaw);
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 200)) {
          throw new ValidationError('--limit must be an integer from 1 to 200');
        }
        const tags = optional(args, 'tags')?.split(',').map((tag) => tag.trim()).filter(Boolean);
        const results = searchEntries(context.binding.repo_root, {
          ...(optional(args, 'query') === undefined ? {} : { query: optional(args, 'query') }),
          ...(tags === undefined ? {} : { tags }),
          ...(scope === undefined ? {} : { scope: scope as EntryScope }),
          ...(optional(args, 'project') === undefined ? {} : { project: optional(args, 'project') }),
          ...(status === undefined ? {} : { status: status as EntryStatus }),
          ...(type === undefined ? {} : { type: type as EntryType }),
          ...(limit === undefined ? {} : { limit }),
        });
        if (args['json']) {
          console.log(JSON.stringify(results, null, 2));
        } else {
          for (const entry of results) {
            console.log(`${entry.id}\t${entry.type}\t${entry.scope}\t${entry.summary}`);
          }
        }
        return 0;
      }
      if (action === 'delete') {
        const tombstone = deleteEntry(context.binding.repo_root, required(args, 'id'));
        console.log(`deleted ${tombstone.id}`);
        console.log(`tombstone: tombstones/${tombstone.id}.json`);
        return 0;
      }
      if (action === 'archive') {
        const entry = archiveEntry(context.binding.repo_root, required(args, 'id'));
        console.log(`${entry.meta.id}\t${entry.meta.status}`);
        return 0;
      }
      if (action === 'supersede') {
        const result = supersedeEntry(
          context.binding.repo_root,
          required(args, 'id'),
          required(args, 'by'),
        );
        console.log(`${result.old.meta.id}\tsuperseded by\t${result.next.meta.id}`);
        return 0;
      }
      if (action === 'update') {
        const status = optional(args, 'status');
        if (status !== undefined && status !== 'active' && status !== 'archived') {
          throw new ValidationError('--status must be "active" or "archived"; use supersede for replacement');
        }
        const importance = optional(args, 'importance');
        if (importance !== undefined && !ENTRY_IMPORTANCES.includes(importance as EntryImportance)) {
          throw new ValidationError(`--importance must be one of ${ENTRY_IMPORTANCES.join(', ')}`);
        }
        const tags = optional(args, 'tags')?.split(',').map((tag) => tag.trim()).filter(Boolean);
        const entry = updateEntry(context.binding.repo_root, required(args, 'id'), {
          ...(optional(args, 'title') === undefined ? {} : { title: optional(args, 'title') }),
          ...(optional(args, 'summary') === undefined ? {} : { summary: optional(args, 'summary') }),
          ...(tags === undefined ? {} : { tags }),
          ...(optional(args, 'body') === undefined ? {} : { body: optional(args, 'body') }),
          ...(importance === undefined ? {} : { importance: importance as EntryImportance }),
          ...(status === undefined ? {} : { status }),
        });
        console.log(`${entry.meta.id}\t${entry.meta.status}`);
        return 0;
      }
      if (action === 'read') {
        const entry = readEntry(context.binding.repo_root, required(args, 'id'));
        if (args['json']) {
          console.log(JSON.stringify({ meta: entry.meta, body: entry.body, path: entry.path }, null, 2));
        } else {
          console.log(entry.body);
        }
        return 0;
      }
      if (action === 'context') {
        if (args['json']) {
          console.log(JSON.stringify({
            binding: context.binding,
            preset: context.preset,
            repo: context.repo,
            contracts: context.contracts,
          }, null, 2));
        } else {
          console.log(renderSessionBootstrap(context));
        }
        return 0;
      }
      throw new UsageError(`unsupported memory action: ${action}`);
    }

    case 'host': {
      const action = strictAction('host', args);
      if (action === 'init') {
        const path = required(args, 'bindings');
        const file = initHostBindings(path, required(args, 'primary'));
        console.log(`bindings initialised: ${path}`);
        console.log(`primary agent: ${file.primary_agent_id}`);
        return 0;
      }
      if (action === 'bind') {
        const binding = bindPreset(required(args, 'bindings'), {
          presetId: required(args, 'preset'),
          agentId: required(args, 'agent'),
          repoRoot: required(args, 'repo'),
        });
        console.log(`bound: ${binding.preset_id} -> ${binding.agent_id}`);
        console.log(`repo: ${binding.repo_root}`);
        return 0;
      }
      if (action === 'resolve') {
        const resolved = resolvePreset(required(args, 'bindings'), required(args, 'preset'));
        if (args['json']) {
          console.log(JSON.stringify(resolved, null, 2));
        } else {
          console.log(`preset: ${resolved.binding.preset_id}`);
          console.log(`agent: ${resolved.repo.agent_id}`);
          console.log(`repo: ${resolved.binding.repo_root}`);
        }
        return 0;
      }
      if (action === 'list') {
        const bindings = listPresetBindings(required(args, 'bindings'));
        if (args['json']) {
          console.log(JSON.stringify(bindings, null, 2));
        } else {
          for (const binding of bindings) {
            console.log(`${binding.preset_id}\t${binding.agent_id}\t${binding.repo_root}`);
          }
        }
        return 0;
      }
      if (action === 'session-init') {
        const file = initSessionBindings(required(args, 'sessions'));
        console.log(`session bindings initialised: ${required(args, 'sessions')}`);
        console.log(`bindings: ${file.bindings.length}`);
        return 0;
      }
      if (action === 'session-bind') {
        const binding = bindSession(
          required(args, 'bindings'),
          required(args, 'sessions'),
          {
            host: required(args, 'host'),
            sessionId: required(args, 'session'),
            presetId: required(args, 'preset'),
          },
        );
        console.log(`session bound: ${binding.host}/${binding.session_id}`);
        console.log(`preset: ${binding.preset_id}`);
        console.log(`agent: ${binding.agent_id}`);
        console.log(`repo: ${binding.repo_root}`);
        return 0;
      }
      if (action === 'session-resolve') {
        const resolved = resolveSession(
          required(args, 'bindings'),
          required(args, 'sessions'),
          required(args, 'host'),
          required(args, 'session'),
        );
        if (args['json']) {
          console.log(JSON.stringify(resolved, null, 2));
        } else {
          console.log(`session: ${resolved.binding.host}/${resolved.binding.session_id}`);
          console.log(`preset: ${resolved.binding.preset_id}`);
          console.log(`agent: ${resolved.repo.agent_id}`);
          console.log(`repo: ${resolved.binding.repo_root}`);
        }
        return 0;
      }
      throw new UsageError(`unsupported host action: ${action}`);
    }

    default:
      console.log(
        [
          'usage: node src/cli.ts <command> [flags]',
          '',
          '  init     --root <dir> --agent <id>',
          '  archive  --root <dir> --agent <id> --id <memory-id>',
          '  unarchive --root <dir> --agent <id> --id <memory-id>',
          '  write    --root <dir> --agent <id> --kind <event|lesson|experience|error|relationship|fact> --title <t> (--source <id> | --source-refs a,b) --content-class raw_conversation|distilled (--body <b> | --body-file <f>)',
          '  read     --root <dir> --agent <id> --id <memory-id> [--json]',
          '  list     --root <dir> --agent <id> [--json] [--include-archived]',
          '  delete   --root <dir> --agent <id> --id <memory-id>',
          '  recover  --root <dir> --agent <id> [--json]',
          '  reindex  --root <dir> --agent <id>',
          '  lock     --root <dir> status | lock --root <dir> break --force --reason <why>',
          '  backup   create --root <dir> --out <file.zip> [--format-version 2|3]',
          '  backup   verify --file <file.zip>',
          '  export   create --root <dir> --agent <id> --out <file.zip> [--format-version 2|3]',
          '  export   verify --file <file.zip>',
          '  agent    init --root <dir> --agent <id>',
          '  agent    migrate --root <dir> --agent <id>',
          '  repo     init --repo <dir> --agent <id>',
          '  repo     show --repo <dir> [--json]',
          '  repo     backup --repo <dir> --out <file.zip> [--json]',
          '  repo     export --repo <dir> --out <file.zip> [--json]',
          '  repo     verify --file <file.zip> [--json]',
          '  repo     restore --file <file.zip> --repo <new-dir> [--current <current-repo>] [--json]',
          '  repo     gc --repo <dir> [--json]',
          '  repo     compact --repo <dir> [--json]',
          '  repo     check --repo <dir> [--json]',
          '  memory   add --bindings <f> --sessions <f> --host <h> --session <id> --title <t> --summary <s> --type <type> --scope agent|project [--project <id>] [--tags a,b] --body <text>',
          '  memory   list --bindings <f> --sessions <f> --host <h> --session <id> [--json]',
          '  memory   search --bindings <f> --sessions <f> --host <h> --session <id> [--query <text>] [--tags a,b] [--scope agent|project] [--project <id>] [--status active|archived|superseded] [--type <type>] [--limit N] [--json]',
          '  memory   read --bindings <f> --sessions <f> --host <h> --session <id> --id <entry-id> [--json]',
          '  memory   archive --bindings <f> --sessions <f> --host <h> --session <id> --id <entry-id>',
          '  memory   supersede --bindings <f> --sessions <f> --host <h> --session <id> --id <old> --by <new>',
          '  memory   update --bindings <f> --sessions <f> --host <h> --session <id> --id <entry-id> [--title <t>] [--summary <s>] [--tags a,b] [--importance high|normal|low] [--body <text>] [--status active|archived]',
          '  memory   context --bindings <f> --sessions <f> --host <h> --session <id> [--json]',
          '  host     init --bindings <file> --primary <agent-id>',
          '  host     bind --bindings <file> --preset <id> --agent <id> --repo <dir>',
          '  host     resolve --bindings <file> --preset <id> [--json]',
          '  host     list --bindings <file> [--json]',
          '  host     session-init --sessions <file>',
          '  host     session-bind --bindings <file> --sessions <file> --host <host> --session <id> --preset <id>',
          '  host     session-resolve --bindings <file> --sessions <file> --host <host> --session <id> [--json]',
          '',
          'export is an optimistic double-scan, not an atomic snapshot; verify only checks',
          'structure and hashes — restore/import is not implemented in this stage.',
          '  policy   --root <dir> [--set key=true|false]',
          '  pack     --project <dir> --out <dir> --include a,b --review <md> [--test-results <txt>] [--allow-flagged <paths> --allow-reason <text>]',
        ].join('\n'),
      );
      return command === '' || command === 'help' ? 0 : 2;
    }
  } finally {
    if (lock !== null) {
      const released = lock.release();
      if (!released) {
        // The lock file changed under us: report it, never try to delete the
        // replacement — that would be exactly the race the identity check exists
        // to prevent.
        console.error(
          '[LOCK] warning: the lock file changed before release; ownership was not confirmed ' +
            'and no file was removed',
        );
      }
    }
  }
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const code =
    typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'ERROR';
  console.error(`[${code}] ${message}`);

  // Integrity, journal and recovery errors carry per-item details; printing
  // them is the difference between "failed" and "here is what to fix".
  const details = (error as { details?: unknown }).details;
  if (Array.isArray(details)) {
    for (const line of details) console.error(`  - ${String(line)}`);
  }
  // Usage errors are exit 2; every other failure stays exit 1 (existing
  // commands keep their current behaviour).
  process.exitCode = code === 'USAGE' ? 2 : 1;
}
