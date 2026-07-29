/**
 * Typed failures. Route handlers translate these to responses; nothing else in
 * the stack constructs a Response directly.
 */
export type ErrorCode =
  | 'unauthenticated'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'invalid'
  | 'rate_limited'
  | 'internal';

const STATUS: Record<ErrorCode, number> = {
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  invalid: 400,
  rate_limited: 429,
  internal: 500,
};

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details?: unknown;

  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = STATUS[code];
    this.details = details;
  }
}

export const unauthenticated = (m = 'Sign in to continue.') => new AppError('unauthenticated', m);
export const forbidden = (m = 'You do not have access to this action.') =>
  new AppError('forbidden', m);
export const conflict = (m: string, details?: unknown) => new AppError('conflict', m, details);
export const invalid = (m: string, details?: unknown) => new AppError('invalid', m, details);

/**
 * Denial of a resource that exists but belongs to someone else returns 404, not
 * 403 (ARD §5). A 403 confirms the record exists, which is itself a disclosure:
 * an attacker enumerating session ids learns which are real.
 *
 * Named explicitly so the choice is visible at every call site rather than
 * looking like a mistake.
 */
export const notFoundOrForbidden = (m = 'Not found.') => new AppError('not_found', m);
