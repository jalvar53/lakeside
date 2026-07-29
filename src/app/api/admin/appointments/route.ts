import { withAuth } from '@/server/http';
import { getInbox } from '@/server/services/appointments';

export const GET = withAuth(({ db, user, ctx }) => getInbox(db, user, ctx));
