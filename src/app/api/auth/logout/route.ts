import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { getDb } from '@/db/client';
import { requestContext } from '@/server/http';
import { logout, SESSION_COOKIE } from '@/server/services/auth';

export async function POST() {
  const jar = await cookies();
  logout(getDb(), jar.get(SESSION_COOKIE)?.value, await requestContext());
  jar.delete(SESSION_COOKIE);
  return NextResponse.json({ ok: true });
}
