import { z } from 'zod';
import { AppError } from '@/server/errors';
import { readJson, withAuth } from '@/server/http';
import { createSessionFrom, dismiss, linkToSession } from '@/server/services/appointments';

/**
 * One endpoint with an explicit `action`, rather than three sibling routes.
 * The resolutions are mutually exclusive ways of closing the same inbox item,
 * and keeping them together keeps the audit vocabulary in one place.
 */
const schema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('link'), sessionId: z.string().min(1) }),
  z.object({ action: z.literal('create_session') }),
  z.object({ action: z.literal('dismiss'), reason: z.string().min(1).max(500) }),
]);

type Params = { params: Promise<{ id: string }> };

export const POST = withAuth(async ({ db, user, ctx }, request: Request, { params }: Params) => {
  const { id } = await params;
  const parsed = schema.safeParse(await readJson<unknown>(request));
  if (!parsed.success) {
    throw new AppError('invalid', 'Choose link, create_session, or dismiss (with a reason).');
  }

  switch (parsed.data.action) {
    case 'link':
      return { link: linkToSession(db, id, parsed.data.sessionId, user, ctx) };
    case 'create_session':
      return { session: createSessionFrom(db, id, user, ctx) };
    case 'dismiss':
      return { link: dismiss(db, id, parsed.data.reason, user, ctx) };
  }
});
