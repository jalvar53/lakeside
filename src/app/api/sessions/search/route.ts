import { z } from 'zod';
import type { NoteStatus } from '@/db/schema';
import { AppError } from '@/server/errors';
import { readJson, withAuth } from '@/server/http';
import { getBoard } from '@/server/services/sessions';

const schema = z.object({
  query: z.string().max(20).optional(),
  status: z.enum(['draft', 'ready', 'finalized']).optional(),
  clinician: z.string().email().optional(),
  unassignedOnly: z.boolean().optional(),
});

/**
 * POST rather than GET purely so patient initials stay out of the URL.
 * URLs end up in browser history, referrer headers, proxy logs, and crash
 * reports; a request body does not (ARD D9).
 */
export const POST = withAuth(async ({ db, user, ctx }, request: Request) => {
  const parsed = schema.safeParse(await readJson<unknown>(request));
  if (!parsed.success) throw new AppError('invalid', 'Invalid search.');

  return getBoard(
    db,
    user,
    {
      query: parsed.data.query,
      noteStatus: parsed.data.status as NoteStatus | undefined,
      clinicianEmail: parsed.data.clinician,
      unassignedOnly: parsed.data.unassignedOnly,
    },
    ctx,
  );
});
