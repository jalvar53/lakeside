import { z } from 'zod';
import { AppError } from '@/server/errors';
import { readJson, withAuth } from '@/server/http';
import { assignHost } from '@/server/services/sessions';

const schema = z.object({ hostEmail: z.string().email() });

type Params = { params: Promise<{ id: string }> };

export const PATCH = withAuth(
  async ({ db, user, ctx }, request: Request, { params }: Params) => {
    const { id } = await params;
    const parsed = schema.safeParse(await readJson<unknown>(request));
    if (!parsed.success) throw new AppError('invalid', 'Choose a clinician to assign.');
    return { session: assignHost(db, id, parsed.data.hostEmail, user, ctx) };
  },
);
