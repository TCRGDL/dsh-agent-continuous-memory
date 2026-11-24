/**
 * Typed error hierarchy.
 *
 * Every error carries a stable `code` so callers (and tests) can assert on the
 * *reason* rather than on message text.
 */

export class AppError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

/** Malformed input from the caller: bad agent id, bad kind, empty body, ... */
export class ValidationError extends AppError {
  constructor(message: string) {
    super('VALIDATION', message);
  }
}

/**
 * Command-line usage error: unknown flag, missing flag, duplicate flag,
 * unknown subcommand. Maps to exit code 2, unlike ValidationError (exit 1).
 */
export class UsageError extends AppError {
  constructor(message: string) {
    super('USAGE', message);
  }
}

/** A containment / isolation / tamper rule was violated. */
export class SecurityError extends AppError {
  constructor(message: string) {
    super('SECURITY', message);
  }
}

/** The user's authorization policy does not permit this operation. */
export class PolicyError extends AppError {
  constructor(message: string) {
    super('POLICY', message);
  }
}

/**
 * A file that exists in the memory directory but cannot be trusted as a card:
 * it is a link, a hard link, owned by another agent, or it changed while being
 * read. These are content-level findings — the scan reports them and continues.
 *
 * Deliberately distinct from a filesystem error (EACCES, EIO, ELOOP ...), which
 * means "the filesystem could not answer" and must abort the scan instead of
 * producing a partial index.
 */
export class UntrustedFileError extends AppError {
  constructor(message: string) {
    super('UNTRUSTED_FILE', message);
  }
}

/**
 * The store contains cards whose integrity could not be established, so any
 * index built from this scan would be a partial view. Thrown *instead of*
 * writing, leaving the previous index byte-for-byte intact.
 */
export class IntegrityError extends AppError {
  readonly details: string[];

  constructor(message: string, details: string[] = []) {
    super('INTEGRITY', message);
    this.details = details;
  }
}

/**
 * A card was written, a later step failed, and the card could not be proven to
 * be safe to remove. The caller must be told that disk state and index state
 * disagree; silently reporting "failed" would hide a card that exists.
 */
export class PartialCommitError extends AppError {
  readonly memoryId: string;

  constructor(message: string, memoryId: string) {
    super('PARTIAL_COMMIT', message);
    this.memoryId = memoryId;
  }
}

/**
 * The deletion journal exists but cannot be trusted: unreadable, not JSON, not
 * an array, or carrying records that fail validation. It must never be read as
 * "no pending transactions" — that would let a later write overwrite evidence
 * of an interrupted deletion.
 */
export class JournalCorruptError extends AppError {
  readonly details: string[];

  constructor(message: string, details: string[] = []) {
    super('JOURNAL_CORRUPT', message);
    this.details = details;
  }
}

/**
 * Recovery ran but left unresolved items. Writes and reads fail closed until a
 * human decides what to do; the journal records are preserved.
 */
export class RecoveryIncompleteError extends AppError {
  readonly details: string[];

  constructor(message: string, details: string[] = []) {
    super('RECOVERY_INCOMPLETE', message);
    this.details = details;
  }
}

/**
 * The platform cannot prove directory-entry durability. Deletion must stop
 * before any irreversible cleanup and preserve the existing evidence.
 */
export class DurabilityLimitedError extends AppError {
  constructor(message: string) {
    super('DURABILITY_LIMITED', message);
  }
}

/** Requested object does not exist where the caller is allowed to look. */
export class NotFoundError extends AppError {
  constructor(message: string) {
    super('NOT_FOUND', message);
  }
}

/**
 * Another process holds the single-writer lock, or the lock file cannot be
 * understood. Always fail closed: never delete a lock automatically.
 */
export class LockError extends AppError {
  readonly details: string[];

  constructor(message: string, details: string[] = []) {
    super('LOCKED', message);
    this.name = 'LockError';
    this.details = details;
  }
}

/**
 * Legacy v1 indexed journal: the old index has no txid, so commit cannot be
 * proven. Never auto-map this to v2 index_committed.
 */
export class LegacyIndexedUnprovableError extends AppError {
  constructor(message: string) {
    super('LEGACY_INDEXED_UNPROVABLE', message);
  }
}
