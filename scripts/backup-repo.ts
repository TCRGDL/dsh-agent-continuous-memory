import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { runRepoBackup } from '../src/memory-repo/backup-runner.ts';

const { values } = parseArgs({
  options: {
    repo: { type: 'string' },
    out: { type: 'string' },
    keep: { type: 'string' },
    'if-due': { type: 'string' },
    prefix: { type: 'string' },
    json: { type: 'boolean', default: false },
  },
  allowPositionals: false,
});

if (values.repo === undefined || values.out === undefined) {
  console.error('usage: backup-repo.ts --repo <dir> --out <dir> [--keep N] [--if-due HOURS] [--prefix name] [--json]');
  process.exit(2);
}

try {
  const keep = values.keep === undefined ? 0 : Number(values.keep);
  if (!Number.isInteger(keep) || keep < 0) throw new Error('--keep must be a non-negative integer');
  const ifDueHours = values['if-due'] === undefined ? undefined : Number(values['if-due']);
  if (ifDueHours !== undefined && (!Number.isInteger(ifDueHours) || ifDueHours < 0)) {
    throw new Error('--if-due must be a non-negative integer');
  }
  const result = runRepoBackup({
    repoRoot: resolve(values.repo),
    outDir: resolve(values.out),
    keep,
    ...(ifDueHours === undefined ? {} : { ifDueHours }),
    ...(values.prefix === undefined ? {} : { prefix: values.prefix }),
  });
  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(result.skipped ? `skipped: ${result.reason}` : `backup: ${result.file}`);
    console.log(`bytes: ${result.bytes}`);
    console.log(`files: ${result.manifest_files}`);
    if (result.pruned.length > 0) console.log(`pruned: ${result.pruned.length}`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
