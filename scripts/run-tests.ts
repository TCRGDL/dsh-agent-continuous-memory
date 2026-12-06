/**
 * Single-process test entry point.
 *
 * `node --test tests/` is the normal way to run this suite, but some restricted
 * environments forbid the runner from spawning one child process per file
 * (`spawn EPERM`). Importing the suites into one process runs exactly the same
 * tests without spawning anything, so both environments can be verified.
 *
 * Usage: node scripts/run-tests.ts
 */

import '../tests/memory.test.ts';
import '../tests/isolation.test.ts';
import '../tests/indexer.test.ts';
import '../tests/policy.test.ts';
import '../tests/review-pack.test.ts';
import '../tests/fs-safe.test.ts';
import '../tests/write-safety.test.ts';
import '../tests/deletion.test.ts';
import '../tests/recovery-fail-closed.test.ts';
import '../tests/memory-view.test.ts';
import '../tests/v1-format.test.ts';
import '../tests/archive.test.ts';
import '../tests/fsops.test.ts';
import '../tests/lock.test.ts';
import '../tests/backup-archive.test.ts';
import '../tests/backup-v2.test.ts';
import '../tests/workspace-init.test.ts';
import '../tests/backup-create.test.ts';
import '../tests/export-create.test.ts';
import '../tests/export-v2.test.ts';
import '../tests/schema-v2.test.ts';
import '../tests/write-authorization.test.ts';
import '../tests/journal-v2.test.ts';
import '../tests/journal-migrate.test.ts';
import '../tests/journal-migrate-cases.test.ts';
import '../tests/deletion-multi-agent.test.ts';
import '../tests/index-v2.test.ts';
import '../tests/index-upgrade.test.ts';
import '../tests/deletion-marker.test.ts';
import '../tests/deletion-v2.test.ts';
import '../tests/recovery-v2.test.ts';
import '../tests/recovery-crash.test.ts';
import '../tests/deletion-durability.test.ts';
import '../tests/deletion-atomic-faults.test.ts';
import '../tests/deletion-preflight.test.ts';
import '../tests/checkpoint-order.test.ts';
import '../tests/tombstone-writer.test.ts';
import '../tests/tombstone-faults.test.ts';
import '../tests/tombstone-v3.test.ts';
import '../tests/tombstone-v3-matrix.test.ts';
import '../tests/cli-lock-fixes.test.ts';
import '../tests/fsops-v1b.test.ts';
import '../tests/recovery-lock.test.ts';
import '../tests/cli-readonly.test.ts';
import '../tests/e2e-system.test.ts';
import '../tests/cli-backup-export.test.ts';
import '../tests/cli-verify-matrix.test.ts';
import '../tests/memory-repo.test.ts';
import '../tests/memory-repo-links.test.ts';
import '../tests/repo-lock.test.ts';
import '../tests/repo-archive.test.ts';
import '../tests/repo-delete.test.ts';
import '../tests/backup-runner.test.ts';
import '../tests/repo-delete.test.ts';
import '../tests/backup-runner.test.ts';
import '../tests/host-bindings.test.ts';
import '../tests/memory-repo-cli.test.ts';
import '../tests/host-sessions.test.ts';
import '../tests/dsh-adapter.test.ts';
import '../tests/memory-template.test.ts';
import '../tests/mcp-server.test.ts';
