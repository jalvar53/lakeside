'use client';

import { useMemo, useState } from 'react';
import {
  actionLabel,
  actionTone,
  describeDetail,
  isDeniedAction,
  resourceLabel,
  type Tone,
} from '@/lib/audit-labels';
import { EmptyState, formatDateTime, inputClass } from './ui';

export interface AuditRow {
  id: string;
  actorId: string | null;
  actorName: string | null;
  actorRole: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  metadata: Record<string, unknown> | null;
  occurredAt: string;
}

const TONE_STYLE: Record<Tone, { bg: string; fg: string }> = {
  denied: { bg: 'var(--danger-soft)', fg: 'var(--danger)' },
  clinical: { bg: 'var(--accent-soft)', fg: 'var(--accent)' },
  read: { bg: 'var(--surface-2)', fg: 'var(--text-muted)' },
  neutral: { bg: 'var(--surface-2)', fg: 'var(--text)' },
};

/**
 * Makes the audit trail readable rather than merely present.
 * §164.308(a)(1)(ii)(D) expects someone to review activity — and the someone is
 * a practice administrator, not an engineer.
 */
export function AuditLog({ initial }: { initial: AuditRow[] }) {
  const [filter, setFilter] = useState('');
  const [onlyDenied, setOnlyDenied] = useState(false);

  // Precompute the human strings once so filtering can search what is on
  // screen, not the underlying codes.
  const rows = useMemo(
    () =>
      initial.map((r) => ({
        ...r,
        label: actionLabel(r.action),
        tone: actionTone(r.action),
        resource: resourceLabel(r.resourceType),
        detail: describeDetail(r.action, r.metadata),
      })),
    [initial],
  );

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return rows.filter((r) => {
      if (onlyDenied && !isDeniedAction(r.action)) return false;
      if (!q) return true;
      return (
        r.label.toLowerCase().includes(q) ||
        r.action.toLowerCase().includes(q) ||
        (r.actorName ?? '').toLowerCase().includes(q) ||
        r.resource.toLowerCase().includes(q) ||
        (r.detail ?? '').toLowerCase().includes(q)
      );
    });
  }, [rows, filter, onlyDenied]);

  const deniedCount = useMemo(() => rows.filter((r) => isDeniedAction(r.action)).length, [rows]);

  return (
    <div>
      <h1 className="text-lg font-semibold tracking-tight">Audit log</h1>
      <p className="muted mt-1 text-sm">
        Append-only. Records who opened patient data as well as who changed it, and never contains
        the note text itself.
      </p>

      <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-center">
        <input
          className={inputClass}
          type="search"
          placeholder="Search by person, action, or detail"
          aria-label="Filter audit entries"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <label className="tap flex shrink-0 items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={onlyDenied}
            onChange={(e) => setOnlyDenied(e.target.checked)}
          />
          Refused only
          <span className="muted tabular-nums">({deniedCount})</span>
        </label>
      </div>

      <p className="muted mt-3 text-sm" aria-live="polite">
        {visible.length} {visible.length === 1 ? 'entry' : 'entries'}
        {onlyDenied && ' — attempts that were blocked'}
      </p>

      {visible.length === 0 ? (
        <div className="mt-3">
          <EmptyState
            title="No matching entries"
            hint={onlyDenied ? 'Nothing has been refused in this period.' : undefined}
          />
        </div>
      ) : (
        <>
          {/* Table on desktop, cards on mobile: a five-column table on a phone
              is unreadable, and horizontally scrolling a log is worse. */}
          <div className="mt-3 hidden overflow-x-auto sm:block">
            <table className="w-full text-left text-sm">
              <thead className="muted text-xs uppercase tracking-wide">
                <tr>
                  <th className="py-2 pr-4 font-medium">When</th>
                  <th className="py-2 pr-4 font-medium">Who</th>
                  <th className="py-2 pr-4 font-medium">What happened</th>
                  <th className="py-2 pr-4 font-medium">Record</th>
                  <th className="py-2 font-medium">Details</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((r) => (
                  <tr key={r.id} className="border-t align-top" style={{ borderColor: 'var(--border)' }}>
                    <td className="py-2 pr-4 whitespace-nowrap tabular-nums">
                      {formatDateTime(r.occurredAt)}
                    </td>
                    <td className="py-2 pr-4">
                      {r.actorName ?? 'System'}
                      {r.actorRole && <span className="muted capitalize"> · {r.actorRole}</span>}
                    </td>
                    <td className="py-2 pr-4">
                      <ActionTag label={r.label} tone={r.tone} code={r.action} />
                    </td>
                    <td className="muted py-2 pr-4 whitespace-nowrap">{r.resource}</td>
                    <td className="muted py-2">{r.detail ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <ul className="mt-3 space-y-2 sm:hidden">
            {visible.map((r) => (
              <li key={r.id} className="surface rounded-lg p-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <ActionTag label={r.label} tone={r.tone} code={r.action} />
                  <span className="muted text-xs">{formatDateTime(r.occurredAt)}</span>
                </div>
                <div className="mt-1">
                  {r.actorName ?? 'System'}
                  {r.actorRole && <span className="muted capitalize"> · {r.actorRole}</span>}
                </div>
                <div className="muted text-xs">
                  {r.resource}
                  {r.detail ? ` · ${r.detail}` : ''}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function ActionTag({ label, tone, code }: { label: string; tone: Tone; code: string }) {
  const style = TONE_STYLE[tone];
  return (
    <span
      className="inline-block rounded px-1.5 py-0.5 text-xs font-medium"
      style={{ background: style.bg, color: style.fg }}
      // The raw code stays reachable: an audit trail is evidence, and an
      // engineer chasing a specific event needs the exact identifier.
      title={code}
    >
      {label}
    </span>
  );
}
