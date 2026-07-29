import { withAuth } from '@/server/http';

export const GET = withAuth(({ user }) => ({ user }));
