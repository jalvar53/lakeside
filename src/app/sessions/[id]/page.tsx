import { notFound } from 'next/navigation';
import { AppShell } from '@/components/AppShell';
import { NoteView } from '@/components/NoteView';
import { AppError } from '@/server/errors';
import { requireUser } from '@/server/page';
import { noteRepo } from '@/server/repos';
import { getNote, getNoteHistory } from '@/server/services/notes';

/** Server Component: services called directly, never via our own API (ARD D7). */
export default async function NotePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { db, user, ctx } = await requireUser();

  // The route is keyed by session id; the note is what we render.
  const note = noteRepo.bySessionId(db, id);
  if (!note) notFound();

  try {
    const view = getNote(db, note.id, user, ctx);
    const history = getNoteHistory(db, note.id, user);
    return (
      <AppShell user={user}>
        <NoteView initial={view} initialHistory={history} userId={user.id} />
      </AppShell>
    );
  } catch (error) {
    // A note belonging to another clinician surfaces as a 404, identical to a
    // note that does not exist (ARD §5).
    if (error instanceof AppError && error.status === 404) notFound();
    throw error;
  }
}
