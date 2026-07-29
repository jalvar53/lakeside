import type { Db } from '@/db/client';
import type { NoteStatus } from '@/db/schema';
import {
  actionFor,
  canReadSession,
  canTransition,
  canWriteClinical,
  requiresReason,
} from '@/domain/notes';
import { conflict, forbidden, invalid, notFoundOrForbidden } from '../errors';
import {
  auditRepo,
  noteRepo,
  sessionRepo,
  userRepo,
  type NoteRecord,
  type UserRow,
} from '../repos';
import type { RequestContext } from './auth';

/**
 * Note service. Authorization lives HERE, not in route handlers and never in
 * the client (ARD §5). The UI hides what a role cannot do; this layer
 * independently rejects it.
 */

export interface NoteView {
  note: {
    id: string;
    status: NoteStatus;
    content: string;
    version: number;
    updatedAt: string;
    finalizedAt: string | null;
    finalizedByName: string | null;
  };
  session: {
    id: string;
    hostEmail: string | null;
    hostName: string | null;
    scheduledAt: string;
    durationMinutes: number;
    patientInitials: string;
    serviceType: string;
    externalApptId: string | null;
    status: string;
  };
  addenda: { id: string; content: string; authorName: string; createdAt: string }[];
  permissions: {
    /**
     * Whether this user may write clinical content at all. Role-derived and
     * therefore stable for the life of the page.
     *
     * The client derives the per-action flags below from this plus the note's
     * CURRENT status, because status changes without a reload — computing
     * `canFinalize` server-side once would leave it false forever after a
     * draft → ready transition.
     */
    canWrite: boolean;
    canEdit: boolean;
    canSubmit: boolean;
    canFinalize: boolean;
    canReturn: boolean;
    canAddAddendum: boolean;
  };
}

function loadOrDeny(db: Db, noteId: string, user: UserRow) {
  const note = noteRepo.byId(db, noteId);
  // 404 rather than 403 for a note that exists but is not theirs — a 403 would
  // confirm the record exists (ARD §5).
  if (!note) throw notFoundOrForbidden();

  const session = sessionRepo.byId(db, note.sessionId);
  if (!session) throw notFoundOrForbidden();

  const isOwn = session.hostEmail !== null && session.hostEmail === user.email;
  if (!canReadSession(user.role, isOwn)) throw notFoundOrForbidden();

  return { note, session, isOwn };
}

export function getNote(
  db: Db,
  noteId: string,
  user: UserRow,
  ctx: RequestContext = {},
): NoteView {
  const { note, session, isOwn } = loadOrDeny(db, noteId, user);

  // PHI *read* logging (ARD D6, §164.312(b)). Recording only mutations is the
  // common half-measure; the access log is what an audit actually asks for.
  auditRepo.record(db, {
    actorId: user.id,
    actorRole: user.role,
    action: 'note.read',
    resourceType: 'note',
    resourceId: note.id,
    metadata: { sessionId: session.id, status: note.status },
    ip: ctx.ip,
    userAgent: ctx.userAgent,
  });

  const writable = canWriteClinical(user.role, isOwn);
  const host = session.hostEmail ? userRepo.byEmail(db, session.hostEmail) : undefined;
  const finalizedBy = note.finalizedBy ? userRepo.byId(db, note.finalizedBy) : undefined;

  return {
    note: {
      id: note.id,
      status: note.status,
      content: note.content,
      version: note.version,
      updatedAt: note.updatedAt.toISOString(),
      finalizedAt: note.finalizedAt?.toISOString() ?? null,
      finalizedByName: finalizedBy?.name ?? null,
    },
    session: {
      id: session.id,
      hostEmail: session.hostEmail,
      hostName: host?.name ?? null,
      scheduledAt: session.scheduledAt.toISOString(),
      durationMinutes: session.durationMinutes,
      patientInitials: session.patientInitials,
      serviceType: session.serviceType,
      externalApptId: session.externalApptId,
      status: session.status,
    },
    addenda: noteRepo.addenda(db, note.id).map((a) => ({
      id: a.id,
      content: a.content,
      authorName: userRepo.byId(db, a.authorId)?.name ?? 'Unknown',
      createdAt: a.createdAt.toISOString(),
    })),
    permissions: {
      canWrite: writable,
      canEdit: writable && note.status !== 'finalized',
      canSubmit: writable && note.status === 'draft',
      canFinalize: writable && note.status === 'ready',
      canReturn: writable && note.status === 'ready',
      canAddAddendum: writable && note.status === 'finalized',
    },
  };
}

export function updateNoteContent(
  db: Db,
  noteId: string,
  input: { content: string; version: number },
  user: UserRow,
  ctx: RequestContext = {},
): NoteRecord {
  const { note, isOwn } = loadOrDeny(db, noteId, user);

  if (!canWriteClinical(user.role, isOwn)) {
    auditRepo.record(db, {
      actorId: user.id,
      actorRole: user.role,
      action: 'access.denied',
      resourceType: 'note',
      resourceId: noteId,
      metadata: { attempted: 'note.update' },
      ip: ctx.ip,
      userAgent: ctx.userAgent,
    });
    throw forbidden(
      user.role === 'admin'
        ? 'Administrators cannot author or alter clinical content.'
        : 'You cannot edit this note.',
    );
  }

  // A finalized note is the record the practice stands behind (ARD D5).
  if (note.status === 'finalized') {
    throw conflict('This note is finalized. Add an addendum instead of editing it.');
  }

  const ok = noteRepo.updateContent(db, noteId, {
    content: input.content,
    expectedVersion: input.version,
    authorId: user.id,
  });

  if (!ok) {
    const current = noteRepo.byId(db, noteId);
    throw conflict('This note was changed by someone else while you were editing.', {
      currentVersion: current?.version ?? null,
      updatedAt: current?.updatedAt.toISOString() ?? null,
    });
  }

  auditRepo.record(db, {
    actorId: user.id,
    actorRole: user.role,
    action: 'note.updated',
    resourceType: 'note',
    resourceId: noteId,
    // Length, never content.
    metadata: { fromVersion: input.version, toVersion: input.version + 1, length: input.content.length },
    ip: ctx.ip,
    userAgent: ctx.userAgent,
  });

  const updated = noteRepo.byId(db, noteId);
  if (!updated) throw notFoundOrForbidden();
  return updated;
}

export function transitionNote(
  db: Db,
  noteId: string,
  input: { to: NoteStatus; reason?: string },
  user: UserRow,
  ctx: RequestContext = {},
): NoteRecord {
  const { note, isOwn } = loadOrDeny(db, noteId, user);

  if (!canWriteClinical(user.role, isOwn)) {
    auditRepo.record(db, {
      actorId: user.id,
      actorRole: user.role,
      action: 'access.denied',
      resourceType: 'note',
      resourceId: noteId,
      metadata: { attempted: `note.transition:${input.to}` },
      ip: ctx.ip,
      userAgent: ctx.userAgent,
    });
    throw forbidden(
      user.role === 'admin'
        ? 'Administrators cannot move notes through the clinical workflow.'
        : 'You cannot change the status of this note.',
    );
  }

  if (!canTransition(note.status, input.to)) {
    throw conflict(
      note.status === 'finalized'
        ? 'A finalized note cannot change status.'
        : `A note cannot move from ${note.status} to ${input.to}.`,
    );
  }

  if (requiresReason(note.status, input.to) && !input.reason?.trim()) {
    throw invalid('Returning a note for revision requires a reason.');
  }

  if (input.to === 'finalized' && !note.content.trim()) {
    throw invalid('An empty note cannot be finalized.');
  }

  const action = actionFor(note.status, input.to);
  const applied = noteRepo.setStatus(
    db,
    noteId,
    note.status,
    input.to,
    input.to === 'finalized' ? user.id : null,
  );

  // Someone else moved the note between our read and our write. Do not write an
  // audit event for a transition that did not happen.
  if (!applied) {
    const current = noteRepo.byId(db, noteId);
    throw conflict(
      `This note is no longer ${note.status} — someone else changed it to ${current?.status ?? 'another status'}.`,
      { currentStatus: current?.status ?? null },
    );
  }

  auditRepo.record(db, {
    actorId: user.id,
    actorRole: user.role,
    action: `note.${action}`,
    resourceType: 'note',
    resourceId: noteId,
    metadata: {
      from: note.status,
      to: input.to,
      ...(input.reason ? { reason: input.reason } : {}),
    },
    ip: ctx.ip,
    userAgent: ctx.userAgent,
  });

  const updated = noteRepo.byId(db, noteId);
  if (!updated) throw notFoundOrForbidden();
  return updated;
}

export function addAddendum(
  db: Db,
  noteId: string,
  content: string,
  user: UserRow,
  ctx: RequestContext = {},
) {
  const { note, isOwn } = loadOrDeny(db, noteId, user);

  if (!canWriteClinical(user.role, isOwn)) {
    auditRepo.record(db, {
      actorId: user.id,
      actorRole: user.role,
      action: 'access.denied',
      resourceType: 'note',
      resourceId: noteId,
      metadata: { attempted: 'note.addendum' },
      ip: ctx.ip,
      userAgent: ctx.userAgent,
    });
    throw forbidden('You cannot add an addendum to this note.');
  }

  // Addenda exist to correct the immutable record. On anything else, the edit
  // path is the correct tool and the distinction matters clinically.
  if (note.status !== 'finalized') {
    throw conflict('Addenda apply only to finalized notes. Edit the note directly.');
  }
  if (!content.trim()) throw invalid('An addendum cannot be empty.');

  const row = noteRepo.addAddendum(db, noteId, content, user.id);

  auditRepo.record(db, {
    actorId: user.id,
    actorRole: user.role,
    action: 'note.addendum_added',
    resourceType: 'note',
    resourceId: noteId,
    metadata: { addendumId: row.id, length: content.length },
    ip: ctx.ip,
    userAgent: ctx.userAgent,
  });

  return row;
}

export interface HistoryEntry {
  id: string;
  action: string;
  actorName: string;
  actorRole: string | null;
  occurredAt: string;
  /**
   * Raw metadata, not a pre-rendered sentence.
   *
   * The note history and the audit log describe the same events, so how an
   * event reads belongs in one place (`src/lib/audit-labels.ts`) rather than
   * being formatted here and again there — which is how the two screens ended
   * up calling the same event "Content edited" and "Edited note content".
   */
  metadata: Record<string, unknown> | null;
}

/** "How a note reached its current state" (the brief, §3). */
export function getNoteHistory(
  db: Db,
  noteId: string,
  user: UserRow,
): HistoryEntry[] {
  loadOrDeny(db, noteId, user);

  return auditRepo
    .forResource(db, 'note', noteId)
    // Routine reads are excluded so the clinical history stays legible; they
    // remain in the audit log, which is where access review happens.
    .filter((e) => e.action !== 'note.read')
    .map((e) => ({
      id: e.id,
      action: e.action,
      actorName: e.actorId ? (userRepo.byId(db, e.actorId)?.name ?? 'Unknown') : 'System',
      actorRole: e.actorRole,
      occurredAt: e.occurredAt.toISOString(),
      metadata: e.metadata,
    }));
}
