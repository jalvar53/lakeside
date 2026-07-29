import { cookies, headers } from 'next/headers';
import { NextResponse } from 'next/server';
import { getDb, type Db } from '@/db/client';
import { AppError } from './errors';
import { log } from './logger';
import type { UserRow } from './repos';
import { resolveSession, SESSION_COOKIE, type RequestContext } from './services/auth';

/**
 * Route-handler plumbing. Handlers parse input, call a service, and serialise
 * the result — no business logic and no database access above this line.
 */

export async function requestContext(): Promise<RequestContext> {
  const h = await headers();
  return {
    // Behind a load balancer this is the client address; locally it is absent.
    ip: h.get('x-forwarded-for')?.split(',')[0]?.trim() ?? null,
    userAgent: h.get('user-agent'),
  };
}

export interface Session {
  db: Db;
  user: UserRow;
  ctx: RequestContext;
}

export type AuthFailure = { reason: 'absent' | 'invalid' | 'expired' | 'idle' | 'revoked' };

export async function currentSession(): Promise<Session | AuthFailure> {
  const db = getDb();
  const jar = await cookies();
  const result = resolveSession(db, jar.get(SESSION_COOKIE)?.value);
  if (!result.ok) return { reason: result.reason };
  return { db, user: result.user, ctx: await requestContext() };
}

function isFailure(s: Session | AuthFailure): s is AuthFailure {
  return 'reason' in s;
}

/**
 * Wraps a handler with authentication and uniform error translation. `idle` is
 * surfaced distinctly so the client can say "signed out for inactivity" rather
 * than the misleading "session expired".
 */
export function withAuth<A extends unknown[]>(
  handler: (session: Session, ...args: A) => Promise<unknown> | unknown,
): (...args: A) => Promise<NextResponse> {
  return async (...args: A) => {
    const session = await currentSession();
    if (isFailure(session)) return unauthenticatedResponse(session.reason);
    try {
      return NextResponse.json(await handler(session, ...args));
    } catch (error) {
      return errorResponse(error);
    }
  };
}

export function unauthenticatedResponse(reason: AuthFailure['reason']): NextResponse {
  return NextResponse.json(
    {
      error: {
        code: 'unauthenticated',
        message:
          reason === 'idle'
            ? 'Signed out after 15 minutes of inactivity.'
            : 'Sign in to continue.',
        reason,
      },
    },
    { status: 401 },
  );
}

export function errorResponse(error: unknown): NextResponse {
  if (error instanceof AppError) {
    return NextResponse.json(
      { error: { code: error.code, message: error.message, details: error.details } },
      { status: error.status },
    );
  }
  // Never surface an internal message: stack traces and driver errors can carry
  // query fragments, and query fragments can carry PHI.
  log.error('unhandled error in route handler', {
    message: error instanceof Error ? error.message : String(error),
  });
  return NextResponse.json(
    { error: { code: 'internal', message: 'Something went wrong. Please try again.' } },
    { status: 500 },
  );
}

export async function readJson<T>(request: Request): Promise<T> {
  try {
    return (await request.json()) as T;
  } catch {
    throw new AppError('invalid', 'Request body must be valid JSON.');
  }
}
