#!/usr/bin/env node
/**
 * Small CLI over the library. Dependency-free and boring on purpose: every
 * command maps to one service call, so tests and humans exercise the same code.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MemoryService } from './core/memory-service.ts';
import { rebuildIndex, summarizeIndex } from './indexing/indexer.ts';
import { loadPolicy, setPolicyFlag } from './core/access-policy.ts';
import { buildReviewPack } from './review/review-pack.ts';
import { ValidationError } from './core/errors.ts';
import { AgentLock, breakLock, lockStatus } from './core/lock.ts';
import { INPUT_KINDS } from './core/memory-types.ts';
import { kindOf, statusOf } from './core/meta.ts';
import type { PolicyKey } from './core/memory-types.ts';

interface Args {
  [key: string]: string | boolean | undefined;
}

const BOOLEAN_FLAGS = new Set(['json', 'help', 'include-archived', 'force']);

/** Commands that never take the single-writer lock. */
const LOCK_EXEMPT = new Set(['', 'help', 'lock', 'pack']);

function parseArgs(argv: readonly string[]): { command: string; args: Args } {
  const [command = '', ...rest] = argv;
  const args: Args = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]!;
    if (!token.startsWith('--')) {
      // `lock status` and `lock break` are the only positional subcommands, and
      // the usage text puts flags first — so accept the action anywhere.
      if (
        command === 'lock' &&
        args['action'] === undefined &&
        (token === 'status' || token === 'break')
      ) {
        args['action'] = token;
        continue;
      }
      throw new ValidationError(`unexpected argument: ${token}`);
    }
    const name = token.slice(2);
    if (BOOLEAN_FLAGS.has(name)) {
      args[name] = true;
      continue;
    }
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) {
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

function serviceFrom(args: Args): MemoryService {
  return new MemoryService({ root: optional(args, 'root'), agentId: required(args, 'agent') });
}

function main(argv: readonly string[]): number {
  const { command, args } = parseArgs(argv);

  const lock = LOCK_EXEMPT.has(command)
    ? null
    : AgentLock.acquire(optional(args, 'root'), { command });

  try {
    switch (command) {
    case 'init': {
      const service = serviceFrom(args);
      const report = service.init();
      // Reaching this line means recovery had nothing unresolved.
      console.log(`initialised agent ${service.agentId} at ${service.store.memoriesDirPath()}`);
      if (report.restored.length > 0) console.log(`recovered: ${report.restored.join(', ')}`);
      if (report.purged.length > 0) console.log(`purged:    ${report.purged.join(', ')}`);
      if (report.cleared.length > 0) console.log(`cleared:   ${report.cleared.join(', ')} (stale records)`);
      return 0;
    }

    case 'write': {
      const service = serviceFrom(args);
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
      const service = serviceFrom(args);
      const id = required(args, 'id');
      const record = command === 'archive' ? service.archive(id) : service.unarchive(id);
      console.log(`${command}d ${id} (status: ${statusOf(record.meta)})`);
      return 0;
    }

    case 'delete': {
      const service = serviceFrom(args);
      const id = required(args, 'id');
      service.remove(id);
      console.log(`deleted ${id}`);
      return 0;
    }

    case 'reindex': {
      const service = serviceFrom(args);
      console.log(summarizeIndex(rebuildIndex(service.store)));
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
          '  reindex  --root <dir> --agent <id>',
          '  search   --root <dir> --agent <id> --query <text> [--include-archived]',
          '  lock     --root <dir> status | lock --root <dir> break --force --reason <why>',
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
  process.exitCode = 1;
}
