'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import type { Role } from '@/db/schema';
import { patch, post } from '@/lib/api';
import type { Board } from '@/server/services/sessions';
import {
  Button,
  EmptyState,
  ErrorPanel,
  Skeleton,
  StatusBadge,
  dayKey,
  formatDay,
  formatTime,
  humanizeServiceType,
  inputClass,
} from './ui';

type Filter = 'attention' | 'all' | 'draft' | 'ready' | 'finalized' | 'unassigned';

interface Props {
  user: { name: string; email: string; role: Role };
  initialBoard: Board;
}

export function SessionBoard({ user, initialBoard }: Props) {
  const [filter, setFilter] = useState<Filter>(user.role === 'clinician' ? 'attention' : 'all');
  const [clinician, setClinician] = useState<string>('');
  const [query, setQuery] = useState('');

  const isOversight = user.role !== 'clinician';

  /*
   * Search posts to /api/sessions/search rather than putting the term in the
   * URL: patient initials in a query string end up in browser history, proxy
   * logs, and referrer headers (ARD D9). initialData means the first render
   * costs no round trip.
   */
  const { data, isFetching, isError, error, refetch } = useQuery({
    queryKey: ['board', filter, clinician, query],
    queryFn: () =>
      post<Board>('/api/sessions/search', {
        query: query.trim() || undefined,
        status: ['draft', 'ready', 'finalized'].includes(filter) ? filter : undefined,
        clinician: clinician || undefined,
        unassignedOnly: filter === 'unassigned',
      }),
    initialData:
      filter === (user.role === 'clinician' ? 'attention' : 'all') && !clinician && !query
        ? initialBoard
        : undefined,
  });

  const board = data ?? initialBoard;

  const visible = useMemo(() => {
    if (filter !== 'attention') return board.items;
    // "Needs attention" is the clinician's real working set: notes they still
    // owe. A finalized note is done; a session with no note yet has not happened.
    return board.items.filter((s) => s.noteStatus === 'draft' || s.noteStatus === 'ready');
  }, [board.items, filter]);

  const grouped = useMemo(() => {
    const map = new Map<string, typeof visible>();
    for (const item of visible) {
      // Grouped by the practice's calendar day. Using the viewer's day would
      // split a single clinic afternoon across two headings for anyone in a
      // different timezone.
      const day = dayKey(item.scheduledAt);
      const list = map.get(day) ?? [];
      list.push(item);
      map.set(day, list);
    }
    return [...map.entries()];
  }, [visible]);

  // Every chip carries a count. A row where some have numbers and some do not
  // looks uneven, and switching between them reads as the layout shifting.
  const filters: { key: Filter; label: string; count: number }[] = [
    ...(user.role === 'clinician'
      ? [
          {
            key: 'attention' as Filter,
            label: 'Needs attention',
            count: board.counts.draft + board.counts.ready,
          },
        ]
      : []),
    { key: 'all', label: 'All', count: board.counts.total },
    { key: 'draft', label: 'Draft', count: board.counts.draft },
    {
      key: 'ready',
      label: user.role === 'supervisor' ? 'Awaiting review' : 'Ready',
      count: board.counts.ready,
    },
    { key: 'finalized', label: 'Finalized', count: board.counts.finalized },
    ...(isOversight
      ? [{ key: 'unassigned' as Filter, label: 'Unassigned', count: board.counts.unassigned }]
      : []),
  ];

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="text-lg font-semibold tracking-tight">
          {isOversight ? 'Practice sessions' : 'My sessions'}
        </h1>
        <p className="muted text-sm" aria-live="polite">
          {visible.length} {visible.length === 1 ? 'session' : 'sessions'}
          {isFetching && ' · updating…'}
        </p>
      </div>

      {/* Horizontal scroll on narrow screens rather than wrapping into a wall
          of chips that pushes the list off the fold. */}
      <div className="-mx-4 mb-3 overflow-x-auto px-4">
        <div className="flex gap-2 pb-1" role="tablist" aria-label="Filter sessions">
          {filters.map((f) => {
            const active = filter === f.key;
            return (
              <button
                key={f.key}
                role="tab"
                aria-selected={active}
                onClick={() => setFilter(f.key)}
                className="tap shrink-0 rounded-full border px-3.5 text-sm"
                style={{
                  background: active ? 'var(--accent)' : 'var(--surface)',
                  color: active ? '#fff' : 'var(--text-muted)',
                  borderColor: active ? 'transparent' : 'var(--border)',
                }}
              >
                {f.label}
                {/*
                  The count is always rendered, even at zero. A badge that comes
                  and goes changes the chip width and reflows the row.
                  tabular-nums keeps every digit the same width, so only 9 → 10
                  can move anything.
                */}
                <span className="ml-1.5 min-w-3 text-right tabular-nums opacity-70">{f.count}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="mb-4 flex flex-col gap-2 sm:flex-row">
        <input
          className={inputClass}
          type="search"
          placeholder="Search patient initials"
          aria-label="Search patient initials"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {isOversight && (
          <select
            className={inputClass}
            aria-label="Filter by clinician"
            value={clinician}
            onChange={(e) => setClinician(e.target.value)}
          >
            <option value="">All clinicians</option>
            {board.clinicians.map((c) => (
              <option key={c.email} value={c.email}>
                {c.name}
              </option>
            ))}
          </select>
        )}
      </div>

      {isError ? (
        <ErrorPanel
          title="Could not load sessions"
          message={error instanceof Error ? error.message : 'Please try again.'}
          onRetry={() => void refetch()}
        />
      ) : isFetching && !data ? (
        <BoardSkeleton />
      ) : grouped.length === 0 ? (
        <EmptyState
          title="Nothing here"
          hint={
            filter === 'attention'
              ? 'Every note is finalized. Nothing is waiting on you.'
              : 'No sessions match these filters.'
          }
        />
      ) : (
        <div className="space-y-6">
          {grouped.map(([day, items]) => (
            <section key={day}>
              <h2 className="muted mb-2 text-xs font-semibold uppercase tracking-wide">
                {formatDay(items[0]!.scheduledAt)}
              </h2>
              <ul className="space-y-2">
                {items.map((s) => (
                  <li key={s.id}>
                    <SessionCard
                      session={s}
                      showHost={isOversight}
                      clinicians={isOversight ? board.clinicians : []}
                    />
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

function SessionCard({
  session: s,
  showHost,
  clinicians,
}: {
  session: Board['items'][number];
  showHost: boolean;
  clinicians: Board['clinicians'];
}) {
  const qc = useQueryClient();
  const [assignee, setAssignee] = useState('');

  const assign = useMutation({
    mutationFn: (hostEmail: string) => patch(`/api/sessions/${s.id}`, { hostEmail }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['board'] }),
  });

  // A session with no clinician is an operational problem, not a display quirk:
  // nobody owns the note. Oversight roles can resolve it here, where they find
  // it, rather than having to go looking for another screen.
  const needsAssignment = s.hostEmail === null && clinicians.length > 0;

  const card = (
    <div className="surface flex items-center gap-3 rounded-lg p-3 transition-colors hover:border-[var(--accent)]">
      <div className="w-16 shrink-0 text-sm font-medium tabular-nums">
        {formatTime(s.scheduledAt)}
      </div>

      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-sm font-semibold">{s.patientInitials}</span>
          {s.status === 'cancelled' && <StatusBadge status="cancelled" />}
          {s.status === 'cancellation_blocked' && <StatusBadge status="cancellation_blocked" />}
        </div>
        <div className="muted truncate text-xs">
          {humanizeServiceType(s.serviceType)} · {s.durationMinutes} min
          {showHost && ` · ${s.hostName ?? 'Unassigned'}`}
        </div>
      </div>

      <StatusBadge status={s.noteStatus ?? 'none'} compact />
    </div>
  );

  // A session with no note has nothing to open yet.
  const body = s.noteId ? (
    <Link href={`/sessions/${s.id}`} className="block">
      {card}
    </Link>
  ) : (
    <div className="opacity-70">{card}</div>
  );

  if (!needsAssignment) return body;

  return (
    <div>
      {body}
      {/* Outside the link: a select nested inside an anchor is a usability and
          accessibility trap. */}
      <div className="mt-1 flex flex-col gap-2 rounded-b-lg px-3 pb-2 sm:flex-row sm:items-center">
        <label htmlFor={`assign-${s.id}`} className="muted shrink-0 text-xs font-medium">
          No clinician assigned
        </label>
        <select
          id={`assign-${s.id}`}
          className={`${inputClass} sm:max-w-64`}
          value={assignee}
          onChange={(e) => setAssignee(e.target.value)}
        >
          <option value="">Choose a clinician…</option>
          {clinicians.map((c) => (
            <option key={c.email} value={c.email}>
              {c.name}
            </option>
          ))}
        </select>
        <Button
          disabled={!assignee}
          busy={assign.isPending}
          onClick={() => assign.mutate(assignee)}
        >
          Assign
        </Button>
      </div>
      {assign.isError && (
        <p className="px-3 pb-2 text-sm" role="alert" style={{ color: 'var(--danger)' }}>
          {assign.error instanceof Error ? assign.error.message : 'Could not assign.'}
        </p>
      )}
    </div>
  );
}

function BoardSkeleton() {
  return (
    <div className="space-y-2" aria-busy="true" aria-label="Loading sessions">
      {Array.from({ length: 6 }).map((_, i) => (
        <Skeleton key={i} className="h-[66px] w-full" />
      ))}
    </div>
  );
}
