import type { Db } from '@/db/client';
import { hashToken, newToken, verifyPassword } from '@/lib/crypto';
import { AppError, unauthenticated } from '../errors';
import { auditRepo, authSessionRepo, userRepo, type UserRow } from '../repos';

export const SESSION_COOKIE = 'lakeside_session';

/**
 * Idle timeout (ARD §8.6, §164.312(a)(2)(iii) automatic logoff). Enforced
 * server-side against last_seen_at — a client-only timer is decoration, since
 * anyone holding the cookie can ignore it.
 */
export const IDLE_TIMEOUT_MS = 15 * 60 * 1000;
export const ABSOLUTE_TIMEOUT_MS = 12 * 60 * 60 * 1000;

export interface RequestContext {
  ip?: string | null;
  userAgent?: string | null;
}

// ---------------------------------------------------------------------------
// Login rate limiting (ARD §10 build item 6)
// ---------------------------------------------------------------------------

const MAX_ATTEMPTS = 5;
const WINDOW_MS = 5 * 60 * 1000;
const attempts = new Map<string, { count: number; firstAt: number }>();

/**
 * In-memory and therefore per-process: it resets on restart and does not span
 * instances. Adequate for a single-node console, explicitly NOT adequate for
 * production, where this belongs in Redis or at the edge (documented in NOTES).
 */
function checkRateLimit(key: string): void {
  const now = Date.now();
  const entry = attempts.get(key);
  if (!entry || now - entry.firstAt > WINDOW_MS) {
    attempts.set(key, { count: 1, firstAt: now });
    return;
  }
  entry.count += 1;
  if (entry.count > MAX_ATTEMPTS) {
    throw new AppError('rate_limited', 'Too many sign-in attempts. Try again in a few minutes.');
  }
}

function clearRateLimit(key: string): void {
  attempts.delete(key);
}

export function resetRateLimits(): void {
  attempts.clear();
}

// ---------------------------------------------------------------------------

export function login(
  db: Db,
  email: string,
  password: string,
  ctx: RequestContext = {},
): { user: UserRow; token: string; expiresAt: Date } {
  const key = `${ctx.ip ?? 'unknown'}:${email.toLowerCase()}`;
  checkRateLimit(key);

  const user = userRepo.byEmail(db, email);

  // Same failure for "no such user" and "wrong password": distinguishing them
  // turns the login form into an account-existence oracle.
  if (!user || !verifyPassword(password, user.passwordHash)) {
    auditRepo.record(db, {
      actorId: user?.id ?? null,
      actorRole: user?.role ?? null,
      action: 'auth.login_failed',
      resourceType: 'auth',
      resourceId: null,
      metadata: { reason: user ? 'bad_password' : 'unknown_email' },
      ip: ctx.ip,
      userAgent: ctx.userAgent,
    });
    throw unauthenticated('Email or password is incorrect.');
  }

  clearRateLimit(key);

  const token = newToken();
  const expiresAt = new Date(Date.now() + ABSOLUTE_TIMEOUT_MS);
  authSessionRepo.create(db, {
    userId: user.id,
    // Only the hash is persisted — a database leak does not yield live sessions.
    tokenHash: hashToken(token),
    expiresAt,
    ip: ctx.ip ?? undefined,
    userAgent: ctx.userAgent ?? undefined,
  });

  auditRepo.record(db, {
    actorId: user.id,
    actorRole: user.role,
    action: 'auth.login',
    resourceType: 'auth',
    resourceId: user.id,
    ip: ctx.ip,
    userAgent: ctx.userAgent,
  });

  return {
    user: { id: user.id, name: user.name, email: user.email, role: user.role },
    token,
    expiresAt,
  };
}

export type SessionCheck =
  | { ok: true; user: UserRow }
  | { ok: false; reason: 'absent' | 'invalid' | 'expired' | 'idle' | 'revoked' };

export function resolveSession(db: Db, token: string | undefined): SessionCheck {
  if (!token) return { ok: false, reason: 'absent' };

  const row = authSessionRepo.byTokenHash(db, hashToken(token));
  if (!row) return { ok: false, reason: 'invalid' };
  if (row.revokedAt) return { ok: false, reason: 'revoked' };

  const now = Date.now();
  if (row.expiresAt.getTime() < now) return { ok: false, reason: 'expired' };

  if (now - row.lastSeenAt.getTime() > IDLE_TIMEOUT_MS) {
    // Revoke rather than merely reject: the session is over, and a later request
    // with the same cookie must not resurrect it.
    authSessionRepo.revoke(db, row.id);
    return { ok: false, reason: 'idle' };
  }

  const user = userRepo.byId(db, row.userId);
  if (!user) return { ok: false, reason: 'invalid' };

  authSessionRepo.touch(db, row.id);
  return { ok: true, user };
}

export function logout(db: Db, token: string | undefined, ctx: RequestContext = {}): void {
  if (!token) return;
  const row = authSessionRepo.byTokenHash(db, hashToken(token));
  if (!row) return;
  authSessionRepo.revoke(db, row.id);
  auditRepo.record(db, {
    actorId: row.userId,
    actorRole: null,
    action: 'auth.logout',
    resourceType: 'auth',
    resourceId: row.userId,
    ip: ctx.ip,
    userAgent: ctx.userAgent,
  });
}
