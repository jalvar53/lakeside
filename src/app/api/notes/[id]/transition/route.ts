import { z } from 'zod';
import { AppError } from '@/server/errors';
import { readJson, withAuth } from '@/server/http';
import { transitionNote } from '@/server/services/notes';

const schema = z.object({
  to: z.enum(['draft', 'ready', 'finalized']),
  reason: z.string().max(500).optional(),
});

type Params = { params: Promise<{ id: string }> };

export const POST = withAuth(async ({ db, user, ctx }, request: Request, { params }: Params) => {
  const { id } = await params;
  const parsed = schema.safeParse(await readJson<unknown>(request));
  if (!parsed.success) throw new AppError('invalid', 'Invalid status change.');

  const note = transitionNote(db, id, parsed.data, user, ctx);
  return {
    id: note.id,
    status: note.status,
    version: note.version,
    updatedAt: note.updatedAt.toISOString(),
    finalizedAt: note.finalizedAt?.toISOString() ?? null,
  };
});
