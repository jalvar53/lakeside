'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Role } from '@/db/schema';
import { post } from '@/lib/api';
import { clearAllDrafts, purgeExpiredDrafts } from '@/lib/drafts';
import { Button } from './ui';

const IDLE_LIMIT_MS = 15 * 60 * 1000;
const WARN_AT_MS = 60 * 1000;

interface Props {
  user: { name: string; email: string; role: Role };
  children: React.ReactNode;
}

export function AppShell({ user, children }: Props) {
  const router = useRouter();
  const pathname = usePathname();
  const [msLeft, setMsLeft] = useState<number | null>(null);
  const lastActivity = useRef(Date.now());

  const signOut = useCallback(async () => {
    // Clear local narrative FIRST. If the logout request hangs on a bad
    // connection, the device must not be left holding a clinician's unsaved
    // note while the screen sits on a login page.
    clearAllDrafts();
    try {
      await post('/api/auth/logout', {});
    } catch {
      // The cookie is cleared server-side on a best-effort basis; the redirect
      // happens regardless so the screen never sits on visible PHI.
    }
    router.replace('/login?reason=signed_out');
  }, [router]);

  /*
   * A browser closed without signing out leaves drafts behind, and the next
   * sign-out may never come. Purging on load bounds that: anything past the age
   * cap is gone the next time anyone opens the console on this device.
   */
  useEffect(() => {
    purgeExpiredDrafts();
  }, []);

  /*
   * Idle warning (ARD §8.6). This is the courtesy half — it warns before the
   * user loses unsaved work. The ENFORCEMENT is server-side against
   * last_seen_at, because a client-only timer is decoration: anyone holding the
   * cookie can simply not run it.
   */
  useEffect(() => {
    const bump = () => {
      lastActivity.current = Date.now();
      setMsLeft(null);
    };
    const events = ['mousedown', 'keydown', 'touchstart', 'scroll'] as const;
    for (const e of events) window.addEventListener(e, bump, { passive: true });

    const timer = window.setInterval(() => {
      const idle = Date.now() - lastActivity.current;
      const remaining = IDLE_LIMIT_MS - idle;
      if (remaining <= 0) void signOut();
      else if (remaining <= WARN_AT_MS) setMsLeft(remaining);
    }, 1000);

    return () => {
      for (const e of events) window.removeEventListener(e, bump);
      window.clearInterval(timer);
    };
  }, [signOut]);

  const nav = [
    { href: '/sessions', label: 'Sessions', show: true },
    { href: '/admin/appointments', label: 'Appointments', show: user.role === 'admin' },
    { href: '/audit', label: 'Audit log', show: user.role !== 'clinician' },
  ].filter((n) => n.show);

  return (
    <div className="min-h-screen">
      <header className="surface sticky top-0 z-20 border-x-0 border-t-0">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
          <Link href="/sessions" className="text-sm font-semibold tracking-tight">
            Lakeside <span className="muted font-normal">Session Console</span>
          </Link>

          <nav className="order-3 flex w-full gap-1 sm:order-none sm:w-auto" aria-label="Main">
            {nav.map((n) => {
              const active = pathname.startsWith(n.href);
              return (
                <Link
                  key={n.href}
                  href={n.href}
                  aria-current={active ? 'page' : undefined}
                  className="tap flex items-center rounded-md px-3 text-sm"
                  style={{
                    background: active ? 'var(--accent-soft)' : 'transparent',
                    color: active ? 'var(--accent)' : 'var(--text-muted)',
                    fontWeight: active ? 600 : 400,
                  }}
                >
                  {n.label}
                </Link>
              );
            })}
          </nav>

          <div className="ml-auto flex items-center gap-3">
            <div className="hidden text-right sm:block">
              <div className="text-sm font-medium leading-tight">{user.name}</div>
              <div className="muted text-xs capitalize leading-tight">{user.role}</div>
            </div>
            <Button variant="ghost" onClick={() => void signOut()} className="muted">
              Sign out
            </Button>
          </div>
        </div>
      </header>

      {msLeft !== null && (
        <div
          role="alertdialog"
          aria-live="assertive"
          className="border-b px-4 py-2 text-center text-sm"
          style={{ background: 'var(--warn-soft)', borderColor: 'var(--border)' }}
        >
          Signing you out in {Math.ceil(msLeft / 1000)}s for inactivity.{' '}
          <button
            className="font-semibold underline"
            onClick={() => {
              lastActivity.current = Date.now();
              setMsLeft(null);
            }}
          >
            Stay signed in
          </button>
        </div>
      )}

      <main className="mx-auto max-w-6xl px-4 py-6">{children}</main>
    </div>
  );
}
