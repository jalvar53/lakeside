'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, post } from '@/lib/api';
import type { Inbox } from '@/server/services/appointments';
import {
  Button,
  EmptyState,
  ErrorPanel,
  formatDateTime,
  humanizeServiceType,
  inputClass,
} from './ui';

/**
 * "Someone at the practice should be able to deal with the ones that don't
 * [match]" — the brief. This is that person's screen.
 */
export function AppointmentInbox({ initial }: { initial: Inbox }) {
  const qc = useQueryClient();
  const [confirmation, setConfirmation] = useState<string | null>(null);
  const [showResolved, setShowResolved] = useState(false);

  const { data, isError, error, refetch } = useQuery({
    queryKey: ['inbox'],
    queryFn: () => api<Inbox>('/api/admin/appointments'),
    initialData: initial,
  });

  const inbox = data ?? initial;

  /*
   * Resolving an item removes it from the list, which on its own is
   * indistinguishable from the click doing nothing. Say what happened, and
   * where the item went.
   */
  const onResolved = (message: string) => {
    setConfirmation(message);
    void qc.invalidateQueries({ queryKey: ['inbox'] });
    window.setTimeout(() => setConfirmation(null), 6000);
  };

  if (isError) {
    return (
      <ErrorPanel
        title="Could not load the appointment inbox"
        message={error instanceof Error ? error.message : 'Please try again.'}
        onRetry={() => void refetch()}
      />
    );
  }

  return (
    <div className="space-y-8">
      <section>
        <h1 className="text-lg font-semibold tracking-tight">Appointment inbox</h1>
        <p className="muted mt-1 text-sm">
          Appointments the scheduling system sent that could not be matched to a session, and
          cancellations that were blocked because the session already has a finalized note.
        </p>

        {confirmation && (
          <p
            role="status"
            className="mt-3 rounded-md border px-3 py-2 text-sm"
            style={{ background: 'var(--ok-soft)', borderColor: 'var(--border)' }}
          >
            {confirmation}
          </p>
        )}

        <div className="mt-4 space-y-3">
          {inbox.items.length === 0 ? (
            <EmptyState
              title="Nothing to reconcile"
              hint={
                inbox.resolved.length > 0
                  ? 'Every appointment is matched or has been dealt with. Resolved items are below.'
                  : 'Every appointment is matched.'
              }
            />
          ) : (
            inbox.items.map((item) => (
              <InboxCard
                key={item.id}
                item={item}
                candidates={inbox.candidateSessions}
                onDone={onResolved}
              />
            ))
          )}
        </div>
      </section>

      {inbox.resolved.length > 0 && (
        <section>
          <button
            className="tap flex w-full items-center justify-between text-left"
            onClick={() => setShowResolved((v) => !v)}
            aria-expanded={showResolved}
          >
            <span className="text-base font-semibold tracking-tight">
              Resolved ({inbox.resolved.length})
            </span>
            <span className="muted">{showResolved ? 'Hide' : 'Show'}</span>
          </button>
          <p className="muted mt-1 text-sm">
            Appointments already dealt with. A dismissal is a judgement someone made, not a
            deletion — it stays here, attributed, with the reason given.
          </p>

          {showResolved && (
            <ul className="mt-3 space-y-2">
              {inbox.resolved.map((r) => {
                const snap = (r.snapshot ?? {}) as Record<string, unknown>;
                return (
                  <li key={r.id} className="surface rounded-lg p-3 text-sm">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <code className="font-semibold">{r.externalApptId}</code>
                      <span
                        className="rounded-full px-2 py-0.5 text-xs font-medium"
                        style={{
                          background:
                            r.state === 'dismissed' ? 'var(--surface-2)' : 'var(--ok-soft)',
                          color:
                            r.state === 'dismissed' ? 'var(--text-muted)' : 'var(--color-final)',
                        }}
                      >
                        {r.state === 'dismissed' ? 'Dismissed' : 'Linked'}
                      </span>
                    </div>
                    {snap.patientInitials !== undefined && (
                      <p className="muted mt-1 text-xs">
                        {String(snap.patientInitials)}
                        {snap.startsAt ? ` · ${formatDateTime(String(snap.startsAt))}` : ''}
                      </p>
                    )}
                    {r.resolutionNote && <p className="mt-1.5 italic">“{r.resolutionNote}”</p>}
                    <p className="muted mt-1 text-xs">
                      {r.resolvedByName ?? 'Unknown'}
                      {r.resolvedAt ? ` · ${formatDateTime(r.resolvedAt)}` : ''}
                    </p>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}

      {inbox.failedEvents.length > 0 && (
        <section>
          <h2 className="text-base font-semibold tracking-tight">Failed events</h2>
          <p className="muted mt-1 text-sm">
            Events that were received and stored but could not be processed. They are retryable —
            nothing was lost, and a poison event does not block later ones.
          </p>
          <ul className="mt-3 space-y-2">
            {inbox.failedEvents.map((e) => (
              <FailedEventRow
                key={e.id}
                event={e}
                onDone={() => onResolved(`Retried ${e.eventId}.`)}
              />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function InboxCard({
  item,
  candidates,
  onDone,
}: {
  item: Inbox['items'][number];
  candidates: Inbox['candidateSessions'];
  onDone: (message: string) => void;
}) {
  const [mode, setMode] = useState<'idle' | 'link' | 'dismiss'>('idle');
  const [sessionId, setSessionId] = useState('');
  const [reason, setReason] = useState('');

  const act = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      post(`/api/admin/appointments/${item.id}`, body),
    onSuccess: (_result, body) => {
      const action = (body as { action: string }).action;
      onDone(
        action === 'dismiss'
          ? `${item.externalApptId} dismissed. It has moved to Resolved below, with your reason and name against it.`
          : action === 'link'
            ? `${item.externalApptId} linked to a session.`
            : `${item.externalApptId} now has a session.`,
      );
    },
  });

  const snap = (item.snapshot ?? {}) as Record<string, unknown>;
  const blocked = item.state === 'cancel_blocked';

  return (
    <div
      className="surface rounded-lg p-4"
      style={blocked ? { borderColor: 'var(--danger)' } : undefined}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <code className="text-sm font-semibold">{item.externalApptId}</code>
        <span
          className="rounded-full px-2 py-0.5 text-xs font-medium"
          style={{
            background: blocked ? 'var(--danger-soft)' : 'var(--warn-soft)',
            color: blocked ? 'var(--danger)' : 'var(--color-draft)',
          }}
        >
          {blocked ? 'Cancellation blocked' : 'Unmatched'}
        </span>
      </div>

      {blocked ? (
        <p className="mt-2 text-sm">
          The scheduling system cancelled this appointment, but its session already has a{' '}
          <strong>finalized note</strong>. The cancellation was not applied — a clinical record
          cannot be retracted by the scheduling vendor. Review with the clinician.
        </p>
      ) : (
        <dl className="muted mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-4">
          <Detail label="Patient" value={String(snap.patientInitials ?? '—')} />
          <Detail
            label="Starts"
            value={snap.startsAt ? formatDateTime(String(snap.startsAt)) : '—'}
          />
          <Detail
            label="Service"
            value={snap.serviceType ? humanizeServiceType(String(snap.serviceType)) : '—'}
          />
          <Detail label="Clinician" value={String(snap.clinicianEmail ?? '—')} />
        </dl>
      )}

      {act.isError && (
        <p className="mt-2 text-sm" style={{ color: 'var(--danger)' }} role="alert">
          {act.error instanceof Error ? act.error.message : 'Action failed.'}
        </p>
      )}

      {mode === 'idle' && (
        <div className="mt-3 flex flex-wrap gap-2">
          {!blocked && (
            <>
              <Button onClick={() => setMode('link')}>Link to a session</Button>
              <Button
                busy={act.isPending}
                onClick={() => act.mutate({ action: 'create_session' })}
              >
                Create a session
              </Button>
            </>
          )}
          {/* Named for what it does next, not for the end state: the first
              click asks for a reason, it does not dismiss anything. */}
          <Button variant="ghost" onClick={() => setMode('dismiss')}>
            Dismiss…
          </Button>
        </div>
      )}

      {mode === 'link' && (
        <div className="mt-3 space-y-2">
          <select
            className={inputClass}
            aria-label="Session to link"
            value={sessionId}
            onChange={(e) => setSessionId(e.target.value)}
          >
            <option value="">Choose a session…</option>
            {candidates.map((c) => (
              <option key={c.id} value={c.id}>
                {formatDateTime(c.scheduledAt)} — {c.patientInitials} ({c.hostEmail ?? 'unassigned'})
              </option>
            ))}
          </select>
          <div className="flex gap-2">
            <Button
              variant="primary"
              disabled={!sessionId}
              busy={act.isPending}
              onClick={() => act.mutate({ action: 'link', sessionId })}
            >
              Link
            </Button>
            <Button variant="ghost" onClick={() => setMode('idle')}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {mode === 'dismiss' && (
        <div className="mt-3 space-y-2">
          <p className="muted text-xs">
            This will not delete the appointment. It moves to Resolved with your name and reason
            recorded.
          </p>
          <input
            className={inputClass}
            placeholder="Why is this being dismissed?"
            aria-label="Dismissal reason"
            value={reason}
            autoFocus
            onChange={(e) => setReason(e.target.value)}
          />
          <div className="flex gap-2">
            <Button
              variant="danger"
              disabled={!reason.trim()}
              busy={act.isPending}
              onClick={() => act.mutate({ action: 'dismiss', reason })}
            >
              Dismiss
            </Button>
            <Button variant="ghost" onClick={() => setMode('idle')}>
              Cancel
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function FailedEventRow({
  event,
  onDone,
}: {
  event: Inbox['failedEvents'][number];
  onDone: () => void;
}) {
  const retry = useMutation({
    mutationFn: () => post(`/api/admin/webhook-events/${event.id}/retry`, {}),
    onSuccess: onDone,
  });

  return (
    <li className="surface rounded-lg p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <code className="text-sm">{event.eventId}</code>
          <span className="muted ml-2 text-xs">{event.eventType}</span>
        </div>
        <Button busy={retry.isPending} onClick={() => retry.mutate()}>
          Retry
        </Button>
      </div>
      {event.lastError && (
        <p className="muted mt-1 break-words font-mono text-xs">{event.lastError}</p>
      )}
      <p className="muted mt-1 text-xs">
        {event.attempts} attempt{event.attempts === 1 ? '' : 's'} · received{' '}
        {formatDateTime(event.receivedAt)}
      </p>
    </li>
  );
}

function Detail({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs uppercase tracking-wide opacity-70">{label}</dt>
      <dd className="truncate" style={{ color: 'var(--text)' }}>
        {value}
      </dd>
    </div>
  );
}
