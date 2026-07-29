import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getDb } from '@/db/client';
import { AppError } from '@/server/errors';
import { errorResponse, readJson, requestContext } from '@/server/http';
import { login, SESSION_COOKIE } from '@/server/services/auth';

const schema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export async function POST(request: Request) {
  try {
    const body = await readJson<unknown>(request);
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new AppError('invalid', 'Enter an email address and password.');

    const ctx = await requestContext();
    const { user, token, expiresAt } = login(
      getDb(),
      parsed.data.email,
      parsed.data.password,
      ctx,
    );

    const jar = await cookies();
    jar.set(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      // Secure in production; localhost is plain http, and a Secure cookie
      // there would simply never be sent.
      secure: process.env.NODE_ENV === 'production',
      path: '/',
      expires: expiresAt,
    });

    return NextResponse.json({ user });
  } catch (error) {
    return errorResponse(error);
  }
}
