/**
 * Logging with PHI redaction (ARD §10 build item 3, D9).
 *
 * Logs leak: they go to stdout, to CloudWatch, into stack traces, into error
 * reporters. The redaction is enforced here rather than left to whoever writes
 * the next log line, and `redact` is exercised directly by tests.
 */

/** Fields that carry PHI or credentials and must never be logged. */
const DENYLIST = new Set([
  'content',
  'patientinitials',
  'patient_initials',
  'password',
  'passwordhash',
  'password_hash',
  'token',
  'tokenhash',
  'token_hash',
  'authorization',
  'cookie',
  'note_encryption_key',
  'noteencryptionkey',
  'webhook_signing_secret',
  'ct',
  'snapshot',
  'addendum',
]);

/** Fields that identify a person and are reduced rather than dropped. */
const PARTIAL = new Set(['email', 'hostemail', 'host_email', 'clinicianemail', 'clinician_email']);

export const REDACTED = '[redacted]';

function maskEmail(value: string): string {
  const at = value.indexOf('@');
  if (at <= 0) return REDACTED;
  return `${value[0]}***${value.slice(at)}`;
}

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return REDACTED;
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value instanceof Date) return value.toISOString();
  if (typeof value !== 'object') return value;

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const key = k.toLowerCase();
    if (DENYLIST.has(key)) {
      out[k] = REDACTED;
    } else if (PARTIAL.has(key) && typeof v === 'string') {
      out[k] = maskEmail(v);
    } else {
      out[k] = redact(v, depth + 1);
    }
  }
  return out;
}

type Level = 'info' | 'warn' | 'error';

function emit(level: Level, message: string, context?: Record<string, unknown>): void {
  if (process.env.NODE_ENV === 'test') return;
  const line = {
    at: new Date().toISOString(),
    level,
    message,
    ...(context ? { context: redact(context) as Record<string, unknown> } : {}),
  };
  const serialized = JSON.stringify(line);
  if (level === 'error') console.error(serialized);
  else if (level === 'warn') console.warn(serialized);
  else console.log(serialized);
}

export const log = {
  info: (m: string, c?: Record<string, unknown>) => emit('info', m, c),
  warn: (m: string, c?: Record<string, unknown>) => emit('warn', m, c),
  error: (m: string, c?: Record<string, unknown>) => emit('error', m, c),
};
