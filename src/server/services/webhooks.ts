import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '@/db/client';
import { log } from '../logger';
import {
  appointmentRepo,
  auditRepo,
  noteRepo,
  sessionRepo,
  userRepo,
  webhookRepo,
} from '../repos';

/**
 * Scheduling vendor webhook (ARD §6).
 *
 * Treated as a production integration: signed, idempotent, tolerant of
 * out-of-order delivery, fast to acknowledge, and incapable of silently
 * destroying a clinical record.
 */

export const SIGNATURE_TOLERANCE_MS = 5 * 60 * 1000;

export const eventSchema = z.object({
  eventId: z.string().min(1),
  eventType: z.enum(['appointment.created', 'appointment.updated', 'appointment.cancelled']),
  occurredAt: z.string().datetime(),
  version: z.literal('1'),
  data: z.object({
    externalApptId: z.string().min(1),
    status: z.enum(['scheduled', 'rescheduled', 'cancelled']),
    startsAt: z.string().datetime(),
    durationMinutes: z.number().int().positive().max(24 * 60),
    clinicianEmail: z.string().email().nullable(),
    patientInitials: z.string().min(1).max(10),
    serviceType: z.string().min(1),
    locationType: z.enum(['telehealth', 'in_person']),
  }),
});

export type SchedulingEvent = z.infer<typeof eventSchema>;

// ---------------------------------------------------------------------------
// Signature
// ---------------------------------------------------------------------------

export function sign(rawBody: string, timestamp: number, secret: string): string {
  return `v1=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`;
}

export type SignatureResult =
  | { ok: true }
  | { ok: false; reason: 'missing' | 'malformed' | 'stale' | 'mismatch' };

/**
 * Signature is computed over the RAW body, before JSON parsing: re-serializing
 * a parsed object changes key order and whitespace, and the signature would
 * never match.
 */
export function verifySignature(
  rawBody: string,
  headers: { signature?: string | null; timestamp?: string | null },
  secret: string,
  now = Date.now(),
): SignatureResult {
  if (!headers.signature || !headers.timestamp) return { ok: false, reason: 'missing' };

  const ts = Number(headers.timestamp);
  if (!Number.isFinite(ts)) return { ok: false, reason: 'malformed' };

  // Replay protection: a captured request stops being useful once it ages out.
  if (Math.abs(now - ts * 1000) > SIGNATURE_TOLERANCE_MS) return { ok: false, reason: 'stale' };

  const expected = Buffer.from(sign(rawBody, ts, secret));
  const actual = Buffer.from(headers.signature);
  if (expected.length !== actual.length) return { ok: false, reason: 'mismatch' };
  // Constant-time: a fast-fail comparison leaks the correct prefix.
  if (!timingSafeEqual(expected, actual)) return { ok: false, reason: 'mismatch' };

  return { ok: true };
}

// ---------------------------------------------------------------------------
// Intake
// ---------------------------------------------------------------------------

/** Schema validation happens in the route, before intake — there is no
 *  `invalid` outcome here. */
export type IntakeResult =
  | { outcome: 'accepted'; webhookEventId: string }
  | { outcome: 'duplicate' };

/**
 * Persist first, acknowledge immediately, process afterwards. If processing
 * throws, the event is already durable and can be retried from the admin inbox
 * — the vendor is not asked to redeliver something we already hold.
 */
export function intake(db: Db, event: SchedulingEvent): IntakeResult {
  const inserted = webhookRepo.insertIfNew(db, {
    eventId: event.eventId,
    eventType: event.eventType,
    payload: event as unknown as Record<string, unknown>,
    signatureValid: true,
    occurredAt: new Date(event.occurredAt),
  });

  // Duplicate delivery is normal vendor traffic, not an error. Zero side
  // effects, and the caller answers 200 rather than an error the vendor would
  // retry forever.
  if (!inserted) return { outcome: 'duplicate' };

  return { outcome: 'accepted', webhookEventId: inserted.id };
}

// ---------------------------------------------------------------------------
// Processing
// ---------------------------------------------------------------------------

export type ProcessOutcome =
  | 'matched'
  | 'unmatched'
  | 'cancelled'
  | 'cancel_blocked'
  | 'discarded_stale'
  | 'failed';

export function processEvent(db: Db, webhookEventId: string): ProcessOutcome {
  const row = webhookRepo.byId(db, webhookEventId);
  if (!row) return 'failed';

  try {
    const event = eventSchema.parse(row.payload);
    const outcome = apply(db, event);
    webhookRepo.markProcessed(
      db,
      webhookEventId,
      outcome === 'discarded_stale' ? 'discarded' : 'processed',
    );
    return outcome;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    webhookRepo.markProcessed(db, webhookEventId, 'failed', message);
    log.error('webhook processing failed', { webhookEventId, error: message });
    return 'failed';
  }
}

function apply(db: Db, event: SchedulingEvent): ProcessOutcome {
  const { data } = event;
  const occurredAt = new Date(event.occurredAt);
  const existingLink = appointmentRepo.byExternalApptId(db, data.externalApptId);

  // Ordering by EVENT time, not arrival time. A retried "created" landing after
  // a "cancelled" must not resurrect the appointment (ARD §6).
  if (existingLink && existingLink.lastEventOccurredAt.getTime() > occurredAt.getTime()) {
    auditRepo.record(db, {
      actorId: null,
      actorRole: null,
      action: 'webhook.discarded_stale',
      resourceType: 'appointment',
      resourceId: data.externalApptId,
      metadata: {
        eventId: event.eventId,
        eventOccurredAt: event.occurredAt,
        lastAppliedAt: existingLink.lastEventOccurredAt.toISOString(),
      },
    });
    return 'discarded_stale';
  }

  const session =
    sessionRepo.byExternalApptId(db, data.externalApptId) ??
    (existingLink?.sessionId ? sessionRepo.byId(db, existingLink.sessionId) : undefined);

  const snapshot = data as unknown as Record<string, unknown>;

  // No session carries this appointment id. Exact match or nothing — fuzzy
  // candidate matching was cut at plan time (ARD §11). It lands in the admin
  // inbox for a human, which is the workflow the brief asks for.
  if (!session) {
    appointmentRepo.upsert(db, {
      externalApptId: data.externalApptId,
      sessionId: null,
      state: 'unmatched',
      lastEventOccurredAt: occurredAt,
      snapshot,
    });
    auditRepo.record(db, {
      actorId: null,
      actorRole: null,
      action: 'webhook.unmatched',
      resourceType: 'appointment',
      resourceId: data.externalApptId,
      metadata: { eventId: event.eventId, eventType: event.eventType },
    });
    return 'unmatched';
  }

  if (event.eventType === 'appointment.cancelled' || data.status === 'cancelled') {
    const note = noteRepo.bySessionId(db, session.id);

    // A cancellation cannot erase a session that already produced a clinical
    // record (ARD §6). The scheduling system does not get to retract the
    // practice's own signed documentation — flag it for a human instead.
    if (note?.status === 'finalized') {
      sessionRepo.applyAppointment(db, session.id, { status: 'cancellation_blocked' });
      appointmentRepo.upsert(db, {
        externalApptId: data.externalApptId,
        sessionId: session.id,
        state: 'cancel_blocked',
        lastEventOccurredAt: occurredAt,
        snapshot,
      });
      auditRepo.record(db, {
        actorId: null,
        actorRole: null,
        action: 'webhook.cancel_blocked',
        resourceType: 'session',
        resourceId: session.id,
        metadata: {
          eventId: event.eventId,
          reason: 'session has a finalized note',
          externalApptId: data.externalApptId,
        },
      });
      return 'cancel_blocked';
    }

    sessionRepo.applyAppointment(db, session.id, { status: 'cancelled' });
    appointmentRepo.upsert(db, {
      externalApptId: data.externalApptId,
      sessionId: session.id,
      state: 'matched',
      lastEventOccurredAt: occurredAt,
      snapshot,
    });
    auditRepo.record(db, {
      actorId: null,
      actorRole: null,
      action: 'webhook.session_cancelled',
      resourceType: 'session',
      resourceId: session.id,
      metadata: { eventId: event.eventId, externalApptId: data.externalApptId },
    });
    return 'cancelled';
  }

  // Created or updated: apply the schedule change. Reassigning the host is only
  // honoured when the vendor names a clinician who actually works here.
  const clinician = data.clinicianEmail ? userRepo.byEmail(db, data.clinicianEmail) : undefined;
  const nextHost = clinician?.role === 'clinician' ? clinician.email : session.hostEmail;

  sessionRepo.applyAppointment(db, session.id, {
    scheduledAt: new Date(data.startsAt),
    durationMinutes: data.durationMinutes,
    hostEmail: nextHost,
    status: session.status === 'cancelled' ? 'scheduled' : session.status,
  });

  appointmentRepo.upsert(db, {
    externalApptId: data.externalApptId,
    sessionId: session.id,
    state: 'matched',
    lastEventOccurredAt: occurredAt,
    snapshot,
  });

  auditRepo.record(db, {
    actorId: null,
    actorRole: null,
    action: 'webhook.session_updated',
    resourceType: 'session',
    resourceId: session.id,
    metadata: {
      eventId: event.eventId,
      eventType: event.eventType,
      externalApptId: data.externalApptId,
      rescheduledTo: data.startsAt,
      hostChanged: nextHost !== session.hostEmail,
    },
  });

  return 'matched';
}
