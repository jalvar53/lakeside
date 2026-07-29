import { withAuth } from '@/server/http';
import { getNoteHistory } from '@/server/services/notes';

type Params = { params: Promise<{ id: string }> };

export const GET = withAuth(async ({ db, user }, _request: Request, { params }: Params) => {
  const { id } = await params;
  return { entries: getNoteHistory(db, id, user) };
});
