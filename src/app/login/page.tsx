'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import { ApiError, NetworkError, post } from '@/lib/api';
import { Button, Field, inputClass } from '@/components/ui';

const REASONS: Record<string, string> = {
  idle: 'You were signed out after 15 minutes of inactivity.',
  expired: 'Your session ended. Please sign in again.',
  signed_out: 'You have been signed out.',
};

function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  /*
   * Submission is handled in JavaScript, so before hydration this form does not
   * work — a click would trigger a native GET submit, reload the page, and
   * silently discard what the user typed. On a slow connection that window is
   * real, and "I pressed the button and nothing happened" is the worst possible
   * first impression of clinical software.
   *
   * The button is disabled until the handler is actually attached, which is the
   * honest representation of that state rather than a lie the user has to
   * discover.
   */
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);

  const notice = REASONS[params.get('reason') ?? ''];

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await post('/api/auth/login', { email, password });
      router.replace('/sessions');
    } catch (err) {
      if (err instanceof NetworkError) setError('Could not reach the server. Check your connection.');
      else if (err instanceof ApiError) setError(err.message);
      else setError('Something went wrong. Please try again.');
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-4 py-10">
      <h1 className="text-xl font-semibold tracking-tight">Lakeside Behavioral Health</h1>
      <p className="muted mt-1 text-sm">Session review console</p>

      {notice && (
        <p
          role="status"
          className="mt-4 rounded-md border px-3 py-2 text-sm"
          style={{ background: 'var(--warn-soft)', borderColor: 'var(--border)' }}
        >
          {notice}
        </p>
      )}

      <form onSubmit={submit} className="surface mt-6 space-y-4 rounded-lg p-5">
        <Field label="Email">
          <input
            className={inputClass}
            type="email"
            value={email}
            autoComplete="username"
            autoFocus
            required
            onChange={(e) => setEmail(e.target.value)}
          />
        </Field>
        <Field label="Password">
          <input
            className={inputClass}
            type="password"
            value={password}
            autoComplete="current-password"
            required
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>

        {error && (
          <p role="alert" className="text-sm" style={{ color: 'var(--danger)' }}>
            {error}
          </p>
        )}

        <Button
          type="submit"
          variant="primary"
          busy={busy || !hydrated}
          disabled={!hydrated}
          className="w-full"
        >
          Sign in
        </Button>
      </form>

      <div className="surface muted mt-4 rounded-lg p-4 text-xs leading-relaxed">
        <p className="font-semibold">Demo credentials</p>
        <p className="mt-1">
          Password for every seeded user: <code>lakeside2026</code>
        </p>
        <ul className="mt-2 space-y-0.5">
          <li>
            <code>r.okafor@lakesidebh.example</code> — clinician
          </li>
          <li>
            <code>h.vasquez@lakesidebh.example</code> — supervisor
          </li>
          <li>
            <code>g.amadi@lakesidebh.example</code> — admin
          </li>
        </ul>
      </div>
    </div>
  );
}

export default function LoginPage() {
  // useSearchParams needs a Suspense boundary in the App Router.
  return (
    <Suspense>
      <LoginForm />
    </Suspense>
  );
}
