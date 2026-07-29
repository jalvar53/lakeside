import { withAuth } from '@/server/http';
import { retryEvent } from '@/server/services/appointments';

type Params = { params: Promise<{ id: string }> };

export const POST = withAuth(async ({ db, user, ctx }, _request: Request, { params }: Params) => {
  const { id } = await params;
  return { outcome: retryEvent(db, id, user, ctx) };
});
