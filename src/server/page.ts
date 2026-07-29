import { redirect } from 'next/navigation';
import type { Db } from '@/db/client';
import { currentSession } from './http';
import type { UserRow } from './repos';
import type { RequestContext } from './services/auth';

/**
 * Auth gate for Server Components (ARD D7).
 *
 * Pages call this and then call services DIRECTLY — never fetch() this app's
 * own REST API. A self-fetch would add an HTTP hop inside the same process,
 * require forwarding the cookie to re-authenticate an already-authenticated
 * request, and serialise data only to parse it straight back.
 */
export async function requireUser(): Promise<{ db: Db; user: UserRow; ctx: RequestContext }> {
  const session = await currentSession();
  if ('reason' in session) {
    redirect(session.reason === 'idle' ? '/login?reason=idle' : '/login?reason=expired');
  }
  return session;
}
