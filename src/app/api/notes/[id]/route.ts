import { z } from 'zod';
import { AppError } from '@/server/errors';
import { readJson, withAuth } from '@/server/http';
import { getNote, updateNoteContent } from '@/server/services/notes';

type Params = { params: Promise<{ id: string }> };

export const GET = withAuth(async ({ db, user, ctx }, _request: Request, { params }: Params) => {
  const { id } = await params;
  return getNote(db, id, user, ctx);
});

const updateSchema = z.object({
  content: z.string().max(100_000),
  // Optimistic concurrency: the client sends the version it loaded, and a
  // mismatch is a 409 rather than a silent overwrite (ARD §8.4).
  version: z.number().int().positive(),
});

export const PUT = withAuth(async ({ db, user, ctx }, request: Request, { params }: Params) => {
  const { id } = await params;
  const parsed = updateSchema.safeParse(await readJson<unknown>(request));
  if (!parsed.success) throw new AppError('invalid', 'Invalid note update.');

  const note = updateNoteContent(db, id, parsed.data, user, ctx);
  return {
    id: note.id,
    version: note.version,
    updatedAt: note.updatedAt.toISOString(),
    status: note.status,
  };
});
