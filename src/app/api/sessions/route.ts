import type { NoteStatus } from '@/db/schema';
import { withAuth } from '@/server/http';
import { getBoard } from '@/server/services/sessions';

const STATUSES = new Set(['draft', 'ready', 'finalized']);

/**
 * Filters travel in the query string; the patient-initials search does NOT —
 * it is a POST to /api/sessions/search so initials never reach a URL, browser
 * history, or a proxy log (ARD D9).
 */
export const GET = withAuth(({ db, user, ctx }, request: Request) => {
  const params = new URL(request.url).searchParams;
  const status = params.get('status');
  const from = params.get('from');
  const to = params.get('to');

  return getBoard(
    db,
    user,
    {
      noteStatus: status && STATUSES.has(status) ? (status as NoteStatus) : undefined,
      clinicianEmail: params.get('clinician') ?? undefined,
      unassignedOnly: params.get('unassigned') === 'true',
      from: from ? new Date(from) : undefined,
      to: to ? new Date(to) : undefined,
    },
    ctx,
  );
});
