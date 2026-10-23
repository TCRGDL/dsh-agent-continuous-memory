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

/** Requested object does not exist where the caller is allowed to look. */
export class NotFoundError extends AppError {
  constructor(message: string) {
    super('NOT_FOUND', message);
  }
}
