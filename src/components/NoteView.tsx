'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, NetworkError, post, put } from '@/lib/api';
import { actionLabel, describeDetail } from '@/lib/audit-labels';
import { clearDraft, readDraft, saveDraft } from '@/lib/drafts';
import type { HistoryEntry, NoteView as NoteViewData } from '@/server/services/notes';
import {
  Button,
  ErrorPanel,
  StatusBadge,
  formatDateTime,
  humanizeServiceType,
  inputClass,
} from './ui';

const AUTOSAVE_DELAY_MS = 1500;

type SaveState =
  | { kind: 'idle' }
  | { kind: 'dirty' }
  | { kind: 'saving' }
  | { kind: 'saved'; at: Date }
  | { kind: 'failed'; message: string; offline: boolean }
  | { kind: 'conflict'; currentVersion: number | null; updatedAt: string | null };

export function NoteView({
  initial,
  initialHistory,
  userId,
}: {
  initial: NoteViewData;
  initialHistory: HistoryEntry[];
  /** Part of the local-draft key, so drafts cannot cross users on a shared
   *  workstation. See src/lib/drafts.ts. */
  userId: string;
}) {
  const qc = useQueryClient();
  const [content, setContent] = useState(initial.note.content);
  const [version, setVersion] = useState(initial.note.version);
  const [status, setStatus] = useState(initial.note.status);
  const [save, setSave] = useState<SaveState>({ kind: 'idle' });
  const [recovered, setRecovered] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);

  const timer = useRef<number | null>(null);
  const savedContent = useRef(initial.note.content);

  /*
   * Derived from the CURRENT status, not from the flags the server computed at
   * page load. Status changes in place when a transition succeeds, so
   * server-computed per-action flags would go stale immediately — "Finalize"
   * would never appear after marking a note ready.
   *
   * This mirrors canWriteClinical() in src/domain/notes.ts. The server still
   * enforces every one of these independently; this only decides what to show.
   */
  const write = initial.permissions.canWrite;
  const permissions = {
    canWrite: write,
    canEdit: write && status !== 'finalized',
    canSubmit: write && status === 'draft',
    canFinalize: write && status === 'ready',
    canReturn: write && status === 'ready',
    canAddAddendum: write && status === 'finalized',
  };
  const canEdit = permissions.canEdit;

  const { data: history } = useQuery({
    queryKey: ['history', initial.note.id],
    queryFn: () =>
      api<{ entries: HistoryEntry[] }>(`/api/notes/${initial.note.id}/history`).then(
        (r) => r.entries,
      ),
    initialData: initialHistory,
    enabled: showHistory,
  });

  /*
   * Recovery from a failed save (ARD §8.2). If the last session left unsaved
   * text behind — the tab was closed, the browser crashed, the network died —
   * offer it back rather than silently discarding a clinician's typing.
   *
   * The exposure this creates, and what bounds it, is documented in
   * src/lib/drafts.ts. A server-side draft was considered and rejected: it
   * cannot help when the network is down, which is the case this exists for.
   */
  useEffect(() => {
    const stashed = readDraft(userId, initial.note.id);
    if (stashed !== null && stashed !== initial.note.content) setRecovered(stashed);
  }, [userId, initial.note.id, initial.note.content]);

  const persistLocally = useCallback(
    (text: string) => saveDraft(userId, initial.note.id, text),
    [userId, initial.note.id],
  );

  const clearLocal = useCallback(
    () => clearDraft(userId, initial.note.id),
    [userId, initial.note.id],
  );

  const doSave = useCallback(
    async (text: string) => {
      setSave({ kind: 'saving' });
      try {
        const result = await put<{ version: number; updatedAt: string }>(
          `/api/notes/${initial.note.id}`,
          { content: text, version },
        );
        setVersion(result.version);
        savedContent.current = text;
        clearLocal();
        setSave({ kind: 'saved', at: new Date(result.updatedAt) });
        void qc.invalidateQueries({ queryKey: ['history', initial.note.id] });
      } catch (err) {
        // Whatever happened, the text stays on screen and in localStorage.
        persistLocally(text);
        if (err instanceof ApiError && err.isConflict) {
          const d = (err.details ?? {}) as { currentVersion?: number; updatedAt?: string };
          setSave({
            kind: 'conflict',
            currentVersion: d.currentVersion ?? null,
            updatedAt: d.updatedAt ?? null,
          });
        } else if (err instanceof NetworkError) {
          setSave({ kind: 'failed', message: 'No connection. Your work is saved on this device.', offline: true });
        } else {
          setSave({
            kind: 'failed',
            message: err instanceof Error ? err.message : 'Save failed.',
            offline: false,
          });
        }
      }
    },
    [initial.note.id, version, clearLocal, persistLocally, qc],
  );

  // Debounced autosave. Explicit save is still available and does the same thing
  // immediately — some people do not trust an editor that saves silently.
  function onChange(text: string) {
    setContent(text);
    persistLocally(text);
    setSave({ kind: 'dirty' });
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void doSave(text), AUTOSAVE_DELAY_MS);
  }

  function saveNow() {
    if (timer.current) window.clearTimeout(timer.current);
    void doSave(content);
  }

  // Last-ditch warning if there is unsaved text and the tab is closing.
  useEffect(() => {
    const handler = (e: BeforeUnloadEvent) => {
      if (content !== savedContent.current) e.preventDefault();
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [content]);

  const transition = useMutation({
    mutationFn: (input: { to: string; reason?: string }) =>
      post<{ status: string; version: number }>(`/api/notes/${initial.note.id}/transition`, input),
    onSuccess: (result) => {
      setStatus(result.status as typeof status);
      setVersion(result.version);
      void qc.invalidateQueries({ queryKey: ['history', initial.note.id] });
    },
  });

  return (
    <div className="pb-24 lg:pb-0">
      <Link href="/sessions" className="muted mb-3 inline-block text-sm">
        ← Back to sessions
      </Link>

      <div className="grid gap-6 lg:grid-cols-[1fr_20rem]">
        <div className="min-w-0">
          <header className="mb-4">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-lg font-semibold tracking-tight">
                {initial.session.patientInitials}
              </h1>
              <StatusBadge status={status} />
              {initial.session.status === 'cancellation_blocked' && (
                <StatusBadge status="cancellation_blocked" />
              )}
            </div>
            <p className="muted mt-1 text-sm">
              {formatDateTime(initial.session.scheduledAt)} ·{' '}
              {humanizeServiceType(initial.session.serviceType)} ·{' '}
              {initial.session.durationMinutes} min
              {initial.session.hostName && ` · ${initial.session.hostName}`}
            </p>
          </header>

          {recovered !== null && (
            <div
              role="alert"
              className="mb-3 rounded-lg border p-3 text-sm"
              style={{ background: 'var(--warn-soft)', borderColor: 'var(--border)' }}
            >
              <p className="font-medium">Unsaved changes were recovered from this device.</p>
              <div className="mt-2 flex gap-2">
                <Button
                  onClick={() => {
                    setContent(recovered);
                    setRecovered(null);
                    setSave({ kind: 'dirty' });
                  }}
                >
                  Restore them
                </Button>
                <Button
                  variant="ghost"
                  onClick={() => {
                    clearLocal();
                    setRecovered(null);
                  }}
                >
                  Discard
                </Button>
              </div>
            </div>
          )}

          {save.kind === 'conflict' && (
            <ConflictPanel
              state={save}
              onReload={() => window.location.reload()}
              onOverwrite={() => {
                if (save.currentVersion) setVersion(save.currentVersion);
                setSave({ kind: 'dirty' });
              }}
            />
          )}

          {status === 'finalized' ? (
            <FinalizedNote view={initial} content={content} />
          ) : (
            <>
              <label htmlFor="note-content" className="sr-only">
                Progress note
              </label>
              <textarea
                id="note-content"
                className="surface min-h-[24rem] w-full rounded-lg p-4 font-mono text-sm leading-relaxed lg:min-h-[32rem]"
                value={content}
                readOnly={!canEdit}
                spellCheck
                onChange={(e) => onChange(e.target.value)}
              />
              {!canEdit && (
                <p className="muted mt-2 text-sm">
                  You have read-only access to this note.
                </p>
              )}
            </>
          )}

          <div className="mt-3 flex items-center justify-between gap-3">
            <SaveIndicator state={save} onRetry={saveNow} />
            {canEdit && (
              <Button onClick={saveNow} busy={save.kind === 'saving'}>
                Save
              </Button>
            )}
          </div>

          {transition.isError && (
            <div className="mt-3">
              <ErrorPanel
                title="Could not change status"
                message={
                  transition.error instanceof Error
                    ? transition.error.message
                    : 'Please try again.'
                }
              />
            </div>
          )}

          {status === 'finalized' && permissions.canAddAddendum && (
            <AddendumForm noteId={initial.note.id} />
          )}
        </div>

        <aside className="space-y-4">
          <div className="hidden lg:block">
            <Actions
              status={status}
              permissions={permissions}
              pending={transition.isPending}
              onTransition={(to, reason) => transition.mutate({ to, reason })}
            />
          </div>

          <section className="surface rounded-lg">
            <button
              className="tap flex w-full items-center justify-between px-4 text-sm font-semibold"
              onClick={() => setShowHistory((v) => !v)}
              aria-expanded={showHistory}
            >
              History
              <span className="muted">{showHistory ? '−' : '+'}</span>
            </button>
            {showHistory && (
              <ol className="space-y-3 border-t px-4 py-3" style={{ borderColor: 'var(--border)' }}>
                {(history ?? []).length === 0 && (
                  <li className="muted text-sm">No changes recorded yet.</li>
                )}
                {(history ?? []).map((h) => {
                  // Same labels as the audit log — one source of truth for how
                  // an event reads (src/lib/audit-labels.ts).
                  const detail = describeDetail(h.action, h.metadata);
                  return (
                    <li key={h.id} className="text-sm">
                      <div className="font-medium">{actionLabel(h.action)}</div>
                      <div className="muted text-xs">
                        {h.actorName}
                        {h.actorRole && ` (${h.actorRole})`} · {formatDateTime(h.occurredAt)}
                      </div>
                      {detail && <div className="muted mt-0.5 text-xs italic">{detail}</div>}
                    </li>
                  );
                })}
              </ol>
            )}
          </section>
        </aside>
      </div>

      {/* Mobile action bar. A clinician finishing a note on a phone should not
          have to scroll to find the button that files it. */}
      <div
        className="surface fixed inset-x-0 bottom-0 z-10 border-x-0 border-b-0 p-3 lg:hidden"
        style={{ paddingBottom: 'max(0.75rem, env(safe-area-inset-bottom))' }}
      >
        <Actions
          status={status}
          permissions={permissions}
          pending={transition.isPending}
          onTransition={(to, reason) => transition.mutate({ to, reason })}
          compact
        />
      </div>
    </div>
  );
}

function Actions({
  status,
  permissions,
  pending,
  onTransition,
  compact = false,
}: {
  status: string;
  permissions: NoteViewData['permissions'];
  pending: boolean;
  onTransition: (to: string, reason?: string) => void;
  compact?: boolean;
}) {
  const [returning, setReturning] = useState(false);
  const [reason, setReason] = useState('');

  if (status === 'finalized') {
    return compact ? null : (
      <div className="surface rounded-lg p-4 text-sm">
        <p className="font-medium">This note is finalized.</p>
        <p className="muted mt-1">
          The clinical record cannot be edited. Corrections are added as an addendum.
        </p>
      </div>
    );
  }

  const nothingToDo = !permissions.canSubmit && !permissions.canFinalize && !permissions.canReturn;
  if (nothingToDo) return null;

  return (
    <div className={compact ? '' : 'surface rounded-lg p-4'}>
      {!compact && <p className="mb-3 text-sm font-semibold">Workflow</p>}

      {returning ? (
        <div className="space-y-2">
          <label htmlFor="return-reason" className="muted block text-xs font-medium">
            Why is this being returned?
          </label>
          <input
            id="return-reason"
            className={inputClass}
            value={reason}
            autoFocus
            placeholder="e.g. Risk assessment is missing"
            onChange={(e) => setReason(e.target.value)}
          />
          <div className="flex gap-2">
            <Button
              variant="primary"
              disabled={!reason.trim()}
              busy={pending}
              onClick={() => onTransition('draft', reason)}
            >
              Return for revision
            </Button>
            <Button variant="ghost" onClick={() => setReturning(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex gap-2">
          {permissions.canSubmit && (
            <Button variant="primary" busy={pending} onClick={() => onTransition('ready')} className="flex-1">
              Mark ready for review
            </Button>
          )}
          {permissions.canFinalize && (
            <Button variant="primary" busy={pending} onClick={() => onTransition('finalized')} className="flex-1">
              Finalize
            </Button>
          )}
          {permissions.canReturn && (
            <Button onClick={() => setReturning(true)}>Return</Button>
          )}
        </div>
      )}
    </div>
  );
}

function SaveIndicator({ state, onRetry }: { state: SaveState; onRetry: () => void }) {
  // aria-live so a screen-reader user learns the save landed without hunting
  // for the indicator.
  return (
    <p className="text-sm" role="status" aria-live="polite">
      {state.kind === 'saving' && <span className="muted">Saving…</span>}
      {state.kind === 'dirty' && <span className="muted">Unsaved changes</span>}
      {state.kind === 'saved' && (
        <span className="muted">
          Saved{' '}
          {state.at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}
        </span>
      )}
      {state.kind === 'failed' && (
        <span style={{ color: 'var(--danger)' }}>
          {state.message}{' '}
          <button className="font-semibold underline" onClick={onRetry}>
            Retry
          </button>
        </span>
      )}
      {state.kind === 'conflict' && (
        <span style={{ color: 'var(--danger)' }}>Not saved — conflict</span>
      )}
    </p>
  );
}

function ConflictPanel({
  state,
  onReload,
  onOverwrite,
}: {
  state: Extract<SaveState, { kind: 'conflict' }>;
  onReload: () => void;
  onOverwrite: () => void;
}) {
  return (
    <div
      role="alert"
      className="mb-3 rounded-lg border p-4"
      style={{ background: 'var(--danger-soft)', borderColor: 'var(--danger)' }}
    >
      <p className="text-sm font-semibold">Someone else changed this note</p>
      <p className="mt-1 text-sm">
        It was updated
        {state.updatedAt ? ` at ${formatDateTime(state.updatedAt)}` : ''} while you were editing.
        Your text has not been saved and is still on screen.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button onClick={onReload}>Discard mine and reload theirs</Button>
        <Button variant="danger" onClick={onOverwrite}>
          Keep mine and overwrite
        </Button>
      </div>
    </div>
  );
}

function FinalizedNote({ view, content }: { view: NoteViewData; content: string }) {
  return (
    <div>
      <article className="surface whitespace-pre-wrap rounded-lg p-4 font-mono text-sm leading-relaxed">
        {content}
      </article>
      <p className="muted mt-2 text-xs">
        Finalized {view.note.finalizedAt ? formatDateTime(view.note.finalizedAt) : ''}
        {view.note.finalizedByName && ` by ${view.note.finalizedByName}`}
      </p>

      {view.addenda.length > 0 && (
        <section className="mt-4">
          <h2 className="mb-2 text-sm font-semibold">Addenda</h2>
          <ol className="space-y-2">
            {view.addenda.map((a) => (
              <li key={a.id} className="surface rounded-lg p-3">
                <p className="whitespace-pre-wrap font-mono text-sm">{a.content}</p>
                <p className="muted mt-1.5 text-xs">
                  {a.authorName} · {formatDateTime(a.createdAt)}
                </p>
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}

function AddendumForm({ noteId }: { noteId: string }) {
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);

  const add = useMutation({
    mutationFn: (content: string) => post(`/api/notes/${noteId}/addenda`, { content }),
    onSuccess: () => window.location.reload(),
  });

  if (!open) {
    return (
      <Button className="mt-4" onClick={() => setOpen(true)}>
        Add an addendum
      </Button>
    );
  }

  return (
    <section className="surface mt-4 rounded-lg p-4">
      <h2 className="text-sm font-semibold">Add an addendum</h2>
      <p className="muted mt-1 text-xs">
        A finalized note cannot be edited. An addendum is appended to the record, attributed and
        timestamped, and cannot itself be changed.
      </p>
      <textarea
        className="surface mt-3 min-h-32 w-full rounded-md p-3 font-mono text-sm"
        value={text}
        autoFocus
        onChange={(e) => setText(e.target.value)}
      />
      {add.isError && (
        <p className="mt-2 text-sm" style={{ color: 'var(--danger)' }} role="alert">
          {add.error instanceof Error ? add.error.message : 'Could not add the addendum.'}
        </p>
      )}
      <div className="mt-2 flex gap-2">
        <Button
          variant="primary"
          disabled={!text.trim()}
          busy={add.isPending}
          onClick={() => add.mutate(text)}
        >
          Append to record
        </Button>
        <Button variant="ghost" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </section>
  );
}


