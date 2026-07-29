import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';

/**
 * Application-level encryption for clinical narrative (ARD D9a).
 *
 * Applied at the repository boundary and nowhere else: nothing above the repo
 * layer sees an envelope, and nothing below it sees plaintext. This is the
 * control that survives a stolen database file or a leaked backup — volume
 * encryption alone does not.
 */

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12; // 96-bit nonce, the GCM standard.
const CURRENT_KEY_VERSION = 1;

export interface Envelope {
  v: number; // keyVersion
  iv: string;
  ct: string;
  tag: string;
}

let cachedKey: Buffer | null = null;

function key(): Buffer {
  if (cachedKey) return cachedKey;
  const raw = process.env.NOTE_ENCRYPTION_KEY;
  if (!raw) {
    throw new Error(
      'NOTE_ENCRYPTION_KEY is not set. Copy .env.example to .env (see README).',
    );
  }
  const buf = Buffer.from(raw, 'base64');
  if (buf.length !== 32) {
    throw new Error(
      `NOTE_ENCRYPTION_KEY must decode to exactly 32 bytes, got ${buf.length}.`,
    );
  }
  cachedKey = buf;
  return buf;
}

/** Test seam — the key is cached, and suites swap keys between runs. */
export function resetKeyCache(): void {
  cachedKey = null;
}

export function encrypt(plaintext: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key(), iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const envelope: Envelope = {
    v: CURRENT_KEY_VERSION,
    iv: iv.toString('base64'),
    ct: ct.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  };
  return JSON.stringify(envelope);
}

export function decrypt(stored: string): string {
  let envelope: Envelope;
  try {
    envelope = JSON.parse(stored) as Envelope;
  } catch {
    throw new Error('Stored value is not a valid encryption envelope.');
  }
  if (typeof envelope?.ct !== 'string' || typeof envelope?.iv !== 'string') {
    throw new Error('Stored value is not a valid encryption envelope.');
  }
  // `v` is the seam key rotation would use: a rotating deployment would select
  // the decryption key by version here and re-wrap on next write. We ship a
  // single version, but the field exists so rotation is a change in one place.
  const decipher = createDecipheriv(ALGORITHM, key(), Buffer.from(envelope.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(envelope.ct, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

// ---------------------------------------------------------------------------
// Passwords and tokens
// ---------------------------------------------------------------------------

/**
 * scrypt (Node built-in) rather than argon2id, to avoid a second native build
 * dependency on top of better-sqlite3 — install friction is a graded risk here
 * (ARD D2). scrypt is memory-hard and appropriate; argon2id would be the
 * production choice.
 */
export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const derived = scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('base64')}$${derived.toString('base64')}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[1] ?? '', 'base64');
  const expected = Buffer.from(parts[2] ?? '', 'base64');
  if (salt.length === 0 || expected.length === 0) return false;
  const actual = scryptSync(password, salt, expected.length);
  return timingSafeEqual(actual, expected);
}

/** Raw token goes to the cookie; only this hash is persisted (ARD D3). */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export function newId(): string {
  return randomUUID();
}
