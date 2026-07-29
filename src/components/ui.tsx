'use client';

import type { ButtonHTMLAttributes, ReactNode } from 'react';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger';

const VARIANTS: Record<Variant, string> = {
  primary: 'text-white border-transparent',
  secondary: 'surface',
  ghost: 'border-transparent bg-transparent',
  danger: 'border-transparent text-white',
};

export function Button({
  variant = 'secondary',
  busy = false,
  children,
  className = '',
  style,
  disabled,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; busy?: boolean }) {
  const bg =
    variant === 'primary' ? 'var(--accent)' : variant === 'danger' ? 'var(--danger)' : undefined;

  return (
    <button
      {...rest}
      // A busy button stays disabled so a double-tap on a slow connection
      // cannot fire the mutation twice.
      disabled={disabled || busy}
      aria-busy={busy}
      style={{ background: bg, ...style }}
      className={`tap inline-flex items-center justify-center gap-2 rounded-md border px-3.5 py-2 text-sm font-medium transition-opacity disabled:opacity-50 disabled:cursor-not-allowed ${VARIANTS[variant]} ${className}`}
    >
      {busy && <Spinner />}
      {children}
    </button>
  );
}

export function Spinner({ size = 14 }: { size?: number }) {
  return (
    <span
      aria-hidden="true"
      className="inline-block animate-spin rounded-full border-2 border-current border-t-transparent"
      style={{ width: size, height: size, opacity: 0.7 }}
    />
  );
}

const STATUS_STYLE: Record<string, { bg: string; fg: string; label: string }> = {
  draft: { bg: 'var(--warn-soft)', fg: 'var(--color-draft)', label: 'Draft' },
  ready: { bg: 'var(--accent-soft)', fg: 'var(--color-ready)', label: 'Ready for review' },
  finalized: { bg: 'var(--ok-soft)', fg: 'var(--color-final)', label: 'Finalized' },
  none: { bg: 'var(--surface-2)', fg: 'var(--text-muted)', label: 'No note' },
  cancelled: { bg: 'var(--danger-soft)', fg: 'var(--danger)', label: 'Cancelled' },
  cancellation_blocked: {
    bg: 'var(--danger-soft)',
    fg: 'var(--danger)',
    label: 'Cancellation blocked',
  },
};

export function StatusBadge({ status, compact = false }: { status: string; compact?: boolean }) {
  const s = STATUS_STYLE[status] ?? STATUS_STYLE.none!;
  return (
    <span
      className="inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs font-medium"
      style={{ background: s.bg, color: s.fg }}
    >
      {compact && s.label === 'Ready for review' ? 'Ready' : s.label}
    </span>
  );
}

export function Skeleton({ className = '' }: { className?: string }) {
  return <div className={`skeleton ${className}`} aria-hidden="true" />;
}

export function EmptyState({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="surface rounded-lg p-8 text-center">
      <p className="text-sm font-medium">{title}</p>
      {hint && <p className="muted mt-1 text-sm">{hint}</p>}
    </div>
  );
}

export function ErrorPanel({
  title,
  message,
  onRetry,
}: {
  title: string;
  message: string;
  onRetry?: () => void;
}) {
  return (
    <div
      role="alert"
      className="rounded-lg border p-4"
      style={{ background: 'var(--danger-soft)', borderColor: 'var(--danger)' }}
    >
      <p className="text-sm font-semibold" style={{ color: 'var(--danger)' }}>
        {title}
      </p>
      <p className="mt-1 text-sm">{message}</p>
      {onRetry && (
        <Button className="mt-3" onClick={onRetry}>
          Try again
        </Button>
      )}
    </div>
  );
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="muted mb-1 block text-xs font-medium uppercase tracking-wide">{label}</span>
      {children}
    </label>
  );
}

export const inputClass =
  'w-full rounded-md border px-3 py-2 text-sm surface tap focus:outline-none';

/**
 * Re-exported so existing imports keep working. The implementations live in a
 * framework-neutral module because Server Components need them too, and they
 * render in the PRACTICE's timezone rather than the viewer's.
 */
export { dayKey, formatDateTime, formatDay, formatTime, PRACTICE_TIMEZONE } from '@/lib/time';

export function humanizeServiceType(value: string): string {
  return value.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}
