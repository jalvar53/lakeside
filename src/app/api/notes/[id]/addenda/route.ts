import { z } from 'zod';
import { AppError } from '@/server/errors';
import { readJson, withAuth } from '@/server/http';
import { addAddendum } from '@/server/services/notes';

const schema = z.object({ content: z.string().min(1).max(20_000) });

type Params = { params: Promise<{ id: string }> };

export const POST = withAuth(async ({ db, user, ctx }, request: Request, { params }: Params) => {
  const { id } = await params;
  const parsed = schema.safeParse(await readJson<unknown>(request));
  if (!parsed.success) throw new AppError('invalid', 'An addendum needs content.');

  const row = addAddendum(db, id, parsed.data.content, user, ctx);
  return { id: row.id, createdAt: row.createdAt.toISOString() };
});
