import type { Db } from '@/db/client';
import { forbidden, invalid, notFoundOrForbidden } from '../errors';
import { appointmentRepo, auditRepo, sessionRepo, userRepo, webhookRepo } from '../repos';
import type { UserRow } from '../repos';
import type { RequestContext } from './auth';
import { processEvent } from './webhooks';

/**
 * Appointment reconciliation — the admin inbox (ARD §6).
 *
 * "Someone at the practice should be able to deal with the ones that don't
 * [match]" is a requirement, not polish. Every resolution is attributed and
 * audited, because linking an appointment to the wrong session misfiles a
 * clinical record.
 */

export interface InboxItem {
  id: string;
  externalApptId: string;
  state: string;
  sessionId: string | null;
  lastEventOccurredAt: string;
  snapshot: Record<string, unknown> | null;
}

export interface ResolvedItem extends InboxItem {
  resolvedByName: string | null;
  resolvedAt: string | null;
  resolutionNote: string | null;
}

export interface Inbox {
  items: InboxItem[];
  /**
   * Appointments a human has already dealt with.
   *
   * Dismissing is a decision, not a delete: someone judged that an appointment
   * the scheduling system sent does not correspond to anything real. That
   * judgement has to remain visible and attributable, or the inbox becomes a
   * way to make inconvenient events disappear silently.
   */
  resolved: ResolvedItem[];
  failedEvents: {
    id: string;
    eventId: string;
    eventType: string;
    lastError: string | null;
    attempts: number;
    receivedAt: string;
  }[];
  candidateSessions: {
    id: string;
    scheduledAt: string;
    patientInitials: string;
    hostEmail: string | null;
    serviceType: string;
  }[];
}

function requireAdmin(db: Db, user: UserRow, resourceId: string | null, attempted: string): void {
  if (user.role === 'admin') return;
  auditRepo.record(db, {
    actorId: user.id,
    actorRole: user.role,
    action: 'access.denied',
    resourceType: 'appointment',
    resourceId,
    metadata: { attempted },
  });
  throw forbidden('Appointment reconciliation is an administrator function.');
}

export function getInbox(db: Db, user: UserRow, ctx: RequestContext = {}): Inbox {
  requireAdmin(db, user, null, 'appointments.inbox');

  auditRepo.record(db, {
    actorId: user.id,
    actorRole: user.role,
    action: 'appointments.inbox_viewed',
    resourceType: 'appointment',
    resourceId: null,
    ip: ctx.ip,
    userAgent: ctx.userAgent,
  });

  const items = appointmentRepo.needingAttention(db);

  // Sessions with no scheduling-system id are the plausible link targets: a
  // session that already carries an externalApptId is spoken for.
  const candidates = sessionRepo
    .list(db, {})
    .filter((s) => s.externalApptId === null)
    .slice(0, 100);

  const resolved = appointmentRepo.resolvedRecently(db);

  return {
    items: items.map((i) => ({
      id: i.id,
      externalApptId: i.externalApptId,
      state: i.state,
      sessionId: i.sessionId,
      lastEventOccurredAt: i.lastEventOccurredAt.toISOString(),
      snapshot: i.snapshot,
    })),
    resolved: resolved.map((i) => ({
      id: i.id,
      externalApptId: i.externalApptId,
      state: i.state,
      sessionId: i.sessionId,
      lastEventOccurredAt: i.lastEventOccurredAt.toISOString(),
      snapshot: i.snapshot,
      resolvedByName: i.resolvedBy ? (userRepo.byId(db, i.resolvedBy)?.name ?? null) : null,
      resolvedAt: i.resolvedAt ? i.resolvedAt.toISOString() : null,
      resolutionNote: i.resolutionNote,
    })),
    failedEvents: webhookRepo.failed(db).map((e) => ({
      id: e.id,
      eventId: e.eventId,
      eventType: e.eventType,
      lastError: e.lastError,
      attempts: e.attempts,
      receivedAt: e.receivedAt.toISOString(),
    })),
    candidateSessions: candidates.map((s) => ({
      id: s.id,
      scheduledAt: s.scheduledAt.toISOString(),
      patientInitials: s.patientInitials,
      hostEmail: s.hostEmail,
      serviceType: s.serviceType,
    })),
  };
}

export function linkToSession(
  db: Db,
  linkId: string,
  sessionId: string,
  user: UserRow,
  ctx: RequestContext = {},
) {
  requireAdmin(db, user, linkId, 'appointments.link');

  const link = appointmentRepo.byId(db, linkId);
  if (!link) throw notFoundOrForbidden();

  const session = sessionRepo.byId(db, sessionId);
  if (!session) throw invalid('That session does not exist.');

  // Reassigning an appointment id already bound elsewhere would silently
  // detach the other session's scheduling link.
  if (session.externalApptId && session.externalApptId !== link.externalApptId) {
    throw invalid('That session is already linked to a different appointment.');
  }

  const externalApptId = link.externalApptId;

  sessionRepo.setExternalApptId(db, sessionId, externalApptId);
  appointmentRepo.resolve(db, link.id, {
    sessionId,
    state: 'matched',
    resolvedBy: user.id,
    note: 'Linked manually from the appointment inbox.',
  });

  auditRepo.record(db, {
    actorId: user.id,
    actorRole: user.role,
    action: 'appointment.linked',
    resourceType: 'appointment',
    resourceId: externalApptId,
    metadata: { sessionId, linkId: link.id },
    ip: ctx.ip,
    userAgent: ctx.userAgent,
  });

  return appointmentRepo.byId(db, link.id);
}

export function createSessionFrom(
  db: Db,
  linkId: string,
  user: UserRow,
  ctx: RequestContext = {},
) {
  requireAdmin(db, user, linkId, 'appointments.create_session');

  const link = appointmentRepo.byId(db, linkId);
  if (!link) throw notFoundOrForbidden();
  if (link.sessionId) throw invalid('That appointment is already linked to a session.');

  const snap = (link.snapshot ?? {}) as Record<string, unknown>;
  const startsAt = typeof snap.startsAt === 'string' ? snap.startsAt : null;
  const initials = typeof snap.patientInitials === 'string' ? snap.patientInitials : null;
  if (!startsAt || !initials) {
    throw invalid('This appointment does not carry enough detail to create a session.');
  }

  const clinicianEmail = typeof snap.clinicianEmail === 'string' ? snap.clinicianEmail : null;
  const known = clinicianEmail ? userRepo.byEmail(db, clinicianEmail) : undefined;

  const session = sessionRepo.create(db, {
    // An unrecognised clinician email is left unassigned rather than invented —
    // the session surfaces in the Unassigned bucket for a human to route.
    hostEmail: known?.role === 'clinician' ? known.email : null,
    scheduledAt: new Date(startsAt),
    durationMinutes: typeof snap.durationMinutes === 'number' ? snap.durationMinutes : 50,
    patientInitials: initials,
    serviceType: typeof snap.serviceType === 'string' ? snap.serviceType : 'individual_therapy',
    externalApptId: link.externalApptId,
  });

  appointmentRepo.resolve(db, linkId, {
    sessionId: session.id,
    state: 'matched',
    resolvedBy: user.id,
    note: 'Session created from the appointment inbox.',
  });

  auditRepo.record(db, {
    actorId: user.id,
    actorRole: user.role,
    action: 'appointment.session_created',
    resourceType: 'appointment',
    resourceId: link.externalApptId,
    metadata: { sessionId: session.id, hostAssigned: session.hostEmail !== null },
    ip: ctx.ip,
    userAgent: ctx.userAgent,
  });

  return session;
}

export function dismiss(
  db: Db,
  linkId: string,
  reason: string,
  user: UserRow,
  ctx: RequestContext = {},
) {
  requireAdmin(db, user, linkId, 'appointments.dismiss');

  const link = appointmentRepo.byId(db, linkId);
  if (!link) throw notFoundOrForbidden();
  // A dismissal without a reason is an unexplained gap in the record.
  if (!reason.trim()) throw invalid('Dismissing an appointment requires a reason.');

  appointmentRepo.resolve(db, linkId, {
    sessionId: link.sessionId,
    state: 'dismissed',
    resolvedBy: user.id,
    note: reason,
  });

  auditRepo.record(db, {
    actorId: user.id,
    actorRole: user.role,
    action: 'appointment.dismissed',
    resourceType: 'appointment',
    resourceId: link.externalApptId,
    metadata: { linkId, reason },
    ip: ctx.ip,
    userAgent: ctx.userAgent,
  });

  return appointmentRepo.byId(db, linkId);
}

export function retryEvent(db: Db, eventRowId: string, user: UserRow, ctx: RequestContext = {}) {
  requireAdmin(db, user, eventRowId, 'webhook.retry');

  const row = webhookRepo.byId(db, eventRowId);
  if (!row) throw notFoundOrForbidden();

  auditRepo.record(db, {
    actorId: user.id,
    actorRole: user.role,
    action: 'webhook.retried',
    resourceType: 'webhook_event',
    resourceId: row.eventId,
    metadata: { attempts: row.attempts },
    ip: ctx.ip,
    userAgent: ctx.userAgent,
  });

  return processEvent(db, eventRowId);
}
