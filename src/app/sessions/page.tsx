import { AppShell } from '@/components/AppShell';
import { SessionBoard } from '@/components/SessionBoard';
import { requireUser } from '@/server/page';
import { getBoard } from '@/server/services/sessions';

/**
 * Server Component: auth gate, then the service layer directly (ARD D7).
 * No fetch() of our own API — this is one in-process call, and the PHI access
 * it performs is audited on the same path as every other read.
 */
export default async function SessionsPage() {
  const { db, user, ctx } = await requireUser();

  const initialBoard = getBoard(
    db,
    user,
    // Clinicians land on what needs their attention; oversight roles land on
    // the whole practice.
    user.role === 'clinician' ? {} : {},
    ctx,
  );

  return (
    <AppShell user={user}>
      <SessionBoard user={user} initialBoard={initialBoard} />
    </AppShell>
  );
}
