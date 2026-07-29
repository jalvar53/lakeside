import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appointmentRepo, noteRepo, sessionRepo, userRepo, webhookRepo } from '@/server/repos';
import { createSessionFrom, dismiss, getInbox, linkToSession } from '@/server/services/appointments';
import {
  eventSchema,
  intake,
  processEvent,
  sign,
  verifySignature,
  type SchedulingEvent,
} from '@/server/services/webhooks';
import { makeTestDb, SESSIONS, USERS, type TestDb } from './helpers';

const SECRET = 'test-webhook-secret';

let counter = 0;
function makeEvent(overrides: Partial<SchedulingEvent> = {}): SchedulingEvent {
  counter += 1;
  return {
    eventId: `evt_test_${counter}`,
    eventType: 'appointment.updated',
    occurredAt: '2026-07-28T12:00:00.000Z',
    version: '1',
    data: {
      externalApptId: 'appt_10026',
      status: 'rescheduled',
      startsAt: '2026-07-28T18:00:00.000Z',
      durationMinutes: 50,
      clinicianEmail: USERS.okafor.email,
      patientInitials: 'J.D.',
      serviceType: 'individual_therapy',
      locationType: 'telehealth',
    },
    ...overrides,
  } as SchedulingEvent;
}

/** Intake + process in one step, the way the route handler does it. */
function deliver(t: TestDb, event: SchedulingEvent) {
  const result = intake(t.db, event);
  if (result.outcome === 'duplicate') return { outcome: 'duplicate' as const };
  return { outcome: processEvent(t.db, result.webhookEventId), rowId: result.webhookEventId };
}

describe('scheduling webhook', () => {
  let t: TestDb;
  beforeEach(() => {
    t = makeTestDb();
  });
  afterEach(() => t.cleanup());

  describe('signature verification', () => {
    const body = JSON.stringify({ hello: 'world' });
    const now = 1_800_000_000_000;
    const ts = Math.floor(now / 1000);

    it('accepts a correct signature', () => {
      const sig = sign(body, ts, SECRET);
      expect(verifySignature(body, { signature: sig, timestamp: String(ts) }, SECRET, now)).toEqual({
        ok: true,
      });
    });

    it('rejects a signature made with the wrong secret', () => {
      const sig = sign(body, ts, 'wrong-secret');
      expect(
        verifySignature(body, { signature: sig, timestamp: String(ts) }, SECRET, now),
      ).toEqual({ ok: false, reason: 'mismatch' });
    });

    it('rejects a body altered after signing', () => {
      const sig = sign(body, ts, SECRET);
      const tampered = JSON.stringify({ hello: 'goodbye' });
      expect(
        verifySignature(tampered, { signature: sig, timestamp: String(ts) }, SECRET, now),
      ).toEqual({ ok: false, reason: 'mismatch' });
    });

    it('rejects a stale timestamp — replay protection', () => {
      const oldTs = ts - 10 * 60; // ten minutes ago, tolerance is five
      const sig = sign(body, oldTs, SECRET);
      expect(
        verifySignature(body, { signature: sig, timestamp: String(oldTs) }, SECRET, now),
      ).toEqual({ ok: false, reason: 'stale' });
    });

    it('rejects a future timestamp beyond tolerance', () => {
      const futureTs = ts + 10 * 60;
      const sig = sign(body, futureTs, SECRET);
      expect(
        verifySignature(body, { signature: sig, timestamp: String(futureTs) }, SECRET, now),
      ).toEqual({ ok: false, reason: 'stale' });
    });

    it('rejects missing headers', () => {
      expect(verifySignature(body, {}, SECRET, now)).toEqual({ ok: false, reason: 'missing' });
      expect(
        verifySignature(body, { signature: 'v1=abc', timestamp: 'not-a-number' }, SECRET, now),
      ).toEqual({ ok: false, reason: 'malformed' });
    });
  });

  describe('schema validation', () => {
    it('rejects an unknown event type', () => {
      expect(eventSchema.safeParse(makeEvent({ eventType: 'appointment.exploded' as never })).success).toBe(
        false,
      );
    });

    it('rejects a negative duration', () => {
      const bad = makeEvent();
      bad.data.durationMinutes = -5;
      expect(eventSchema.safeParse(bad).success).toBe(false);
    });

    it('rejects an unsupported payload version', () => {
      expect(eventSchema.safeParse(makeEvent({ version: '2' as never })).success).toBe(false);
    });
  });

  describe('idempotency', () => {
    it('applies a replayed event exactly once', () => {
      const event = makeEvent();

      const first = deliver(t, event);
      expect(first.outcome).toBe('matched');

      const second = deliver(t, event);
      expect(second.outcome).toBe('duplicate');

      // One stored row, and the reschedule applied once.
      expect(webhookRepo.recent(t.db).filter((e) => e.eventId === event.eventId)).toHaveLength(1);
      const session = sessionRepo.byId(t.db, SESSIONS.upcoming)!;
      expect(session.scheduledAt.toISOString()).toBe('2026-07-28T18:00:00.000Z');
    });

    it('treats a duplicate as success, not an error the vendor would retry', () => {
      const event = makeEvent();
      intake(t.db, event);
      expect(intake(t.db, event)).toEqual({ outcome: 'duplicate' });
    });
  });

  describe('out-of-order delivery', () => {
    it('discards an update that occurred before the last applied event', () => {
      const newer = makeEvent({
        occurredAt: '2026-07-28T15:00:00.000Z',
      });
      newer.data.startsAt = '2026-07-29T14:00:00.000Z';
      expect(deliver(t, newer).outcome).toBe('matched');

      // Arrives later, but happened earlier — a vendor retry overtaking itself.
      const older = makeEvent({ occurredAt: '2026-07-28T09:00:00.000Z' });
      older.data.startsAt = '2026-07-30T20:00:00.000Z';
      expect(deliver(t, older).outcome).toBe('discarded_stale');

      // The newer state survives.
      expect(sessionRepo.byId(t.db, SESSIONS.upcoming)!.scheduledAt.toISOString()).toBe(
        '2026-07-29T14:00:00.000Z',
      );
    });

    it('marks the discarded event as such rather than failing it', () => {
      const newer = makeEvent({ occurredAt: '2026-07-28T15:00:00.000Z' });
      deliver(t, newer);
      const older = makeEvent({ occurredAt: '2026-07-28T09:00:00.000Z' });
      const result = deliver(t, older);
      const row = webhookRepo.byId(t.db, result.rowId!)!;
      expect(row.processingStatus).toBe('discarded');
    });
  });

  describe('matching', () => {
    it('routes an unknown appointment id to the admin inbox', () => {
      const event = makeEvent({ eventType: 'appointment.created' });
      event.data.externalApptId = 'appt_99999';
      event.data.status = 'scheduled';

      expect(deliver(t, event).outcome).toBe('unmatched');

      const link = appointmentRepo.byExternalApptId(t.db, 'appt_99999');
      expect(link?.state).toBe('unmatched');
      expect(link?.sessionId).toBeNull();
    });

    it('applies a reschedule to the matched session', () => {
      const event = makeEvent();
      event.data.startsAt = '2026-08-01T13:30:00.000Z';
      event.data.durationMinutes = 80;
      expect(deliver(t, event).outcome).toBe('matched');

      const session = sessionRepo.byId(t.db, SESSIONS.upcoming)!;
      expect(session.scheduledAt.toISOString()).toBe('2026-08-01T13:30:00.000Z');
      expect(session.durationMinutes).toBe(80);
    });

    it('ignores a clinician reassignment to someone who does not work here', () => {
      const before = sessionRepo.byId(t.db, SESSIONS.upcoming)!.hostEmail;
      const event = makeEvent();
      event.data.clinicianEmail = 'stranger@elsewhere.example';
      deliver(t, event);
      expect(sessionRepo.byId(t.db, SESSIONS.upcoming)!.hostEmail).toBe(before);
    });

    it('honours a reassignment to a real clinician', () => {
      const event = makeEvent();
      event.data.clinicianEmail = USERS.whitfield.email;
      deliver(t, event);
      expect(sessionRepo.byId(t.db, SESSIONS.upcoming)!.hostEmail).toBe(USERS.whitfield.email);
    });
  });

  describe('cancellation cannot destroy a clinical record', () => {
    it('blocks cancelling a session whose note is finalized', () => {
      // appt_10007 belongs to a session with a finalized note.
      const event = makeEvent({ eventType: 'appointment.cancelled' });
      event.data.externalApptId = 'appt_10007';
      event.data.status = 'cancelled';

      expect(deliver(t, event).outcome).toBe('cancel_blocked');

      const session = sessionRepo.byId(t.db, SESSIONS.okaforFinalized)!;
      expect(session.status).toBe('cancellation_blocked');
      expect(session.status).not.toBe('cancelled');

      // The note itself is untouched.
      expect(noteRepo.bySessionId(t.db, SESSIONS.okaforFinalized)!.status).toBe('finalized');

      // And it surfaces for a human rather than disappearing.
      const link = appointmentRepo.byExternalApptId(t.db, 'appt_10007');
      expect(link?.state).toBe('cancel_blocked');
    });

    it('cancels normally when the note is still a draft', () => {
      const event = makeEvent({ eventType: 'appointment.cancelled' });
      event.data.externalApptId = 'appt_10017'; // draft note
      event.data.status = 'cancelled';

      expect(deliver(t, event).outcome).toBe('cancelled');
      expect(sessionRepo.byId(t.db, SESSIONS.okaforDraft)!.status).toBe('cancelled');
    });

    it('cancels a session that has no note at all', () => {
      const event = makeEvent({ eventType: 'appointment.cancelled' });
      event.data.externalApptId = 'appt_10026';
      event.data.status = 'cancelled';
      expect(deliver(t, event).outcome).toBe('cancelled');
    });
  });

  describe('failure handling', () => {
    it('records a failure without losing the event, and allows a retry', () => {
      // Store a row whose payload cannot be parsed, simulating a poison event
      // that got past intake (e.g. a schema deployed later than the producer).
      const inserted = webhookRepo.insertIfNew(t.db, {
        eventId: 'evt_poison',
        eventType: 'appointment.updated',
        payload: { nonsense: true },
        signatureValid: true,
        occurredAt: new Date(),
      })!;

      expect(processEvent(t.db, inserted.id)).toBe('failed');

      const row = webhookRepo.byId(t.db, inserted.id)!;
      expect(row.processingStatus).toBe('failed');
      expect(row.lastError).toBeTruthy();
      expect(row.attempts).toBe(1);

      // Visible to an admin rather than silently swallowed.
      const amadi = userRepo.byId(t.db, USERS.amadi.id)!;
      expect(getInbox(t.db, amadi).failedEvents.map((e) => e.eventId)).toContain('evt_poison');
    });

    it('does not let a poison event block a later good one', () => {
      const poison = webhookRepo.insertIfNew(t.db, {
        eventId: 'evt_poison_2',
        eventType: 'appointment.updated',
        payload: { nonsense: true },
        signatureValid: true,
        occurredAt: new Date(),
      })!;
      processEvent(t.db, poison.id);

      expect(deliver(t, makeEvent()).outcome).toBe('matched');
    });
  });

  describe('reconciliation inbox', () => {
    it('lists unmatched appointments and blocked cancellations', () => {
      const amadi = userRepo.byId(t.db, USERS.amadi.id)!;

      const blocked = makeEvent({ eventType: 'appointment.cancelled' });
      blocked.data.externalApptId = 'appt_10007';
      blocked.data.status = 'cancelled';
      deliver(t, blocked);

      const inbox = getInbox(t.db, amadi);
      const states = inbox.items.map((i) => i.state);
      expect(states).toContain('unmatched'); // two seeded orphans
      expect(states).toContain('cancel_blocked');
    });

    it('links an unmatched appointment to a session and marks it resolved', () => {
      const amadi = userRepo.byId(t.db, USERS.amadi.id)!;
      const inbox = getInbox(t.db, amadi);
      const orphan = inbox.items.find((i) => i.state === 'unmatched')!;
      const target = inbox.candidateSessions[0]!;

      const link = linkToSession(t.db, orphan.id, target.id, amadi);
      expect(link?.state).toBe('matched');
      expect(link?.sessionId).toBe(target.id);
      expect(sessionRepo.byId(t.db, target.id)!.externalApptId).toBe(orphan.externalApptId);
    });

    it('refuses to link a session already bound to a different appointment', () => {
      const amadi = userRepo.byId(t.db, USERS.amadi.id)!;
      const orphan = getInbox(t.db, amadi).items.find((i) => i.state === 'unmatched')!;
      expect(() => linkToSession(t.db, orphan.id, SESSIONS.upcoming, amadi)).toThrow(
        /already linked/i,
      );
    });

    it('creates a session from an unmatched appointment', () => {
      const amadi = userRepo.byId(t.db, USERS.amadi.id)!;
      const orphan = getInbox(t.db, amadi).items.find(
        (i) => i.externalApptId === 'appt_88001',
      )!;

      const session = createSessionFrom(t.db, orphan.id, amadi);
      expect(session.externalApptId).toBe('appt_88001');
      expect(session.patientInitials).toBe('B.W.');
      expect(session.hostEmail).toBe(USERS.okafor.email);
    });

    it('leaves the host unassigned when the vendor names an unknown clinician', () => {
      const amadi = userRepo.byId(t.db, USERS.amadi.id)!;
      // appt_88002 carries unknown.clinician@…
      const orphan = getInbox(t.db, amadi).items.find(
        (i) => i.externalApptId === 'appt_88002',
      )!;

      const session = createSessionFrom(t.db, orphan.id, amadi);
      // Inventing a clinician would misattribute a clinical record.
      expect(session.hostEmail).toBeNull();
    });

    it('requires a reason to dismiss', () => {
      const amadi = userRepo.byId(t.db, USERS.amadi.id)!;
      const orphan = getInbox(t.db, amadi).items.find((i) => i.state === 'unmatched')!;

      expect(() => dismiss(t.db, orphan.id, '  ', amadi)).toThrow(/requires a reason/i);

      const link = dismiss(t.db, orphan.id, 'Duplicate booking, cancelled by front desk.', amadi);
      expect(link?.state).toBe('dismissed');
      expect(link?.resolutionNote).toMatch(/duplicate booking/i);
      expect(link?.resolvedBy).toBe(amadi.id);
    });

    it('removes resolved items from the inbox', () => {
      const amadi = userRepo.byId(t.db, USERS.amadi.id)!;
      const before = getInbox(t.db, amadi).items.length;
      const orphan = getInbox(t.db, amadi).items.find((i) => i.state === 'unmatched')!;
      dismiss(t.db, orphan.id, 'Not a real appointment.', amadi);
      expect(getInbox(t.db, amadi).items.length).toBe(before - 1);
    });

    it('keeps a dismissed appointment visible and attributed, not deleted', () => {
      const amadi = userRepo.byId(t.db, USERS.amadi.id)!;
      const orphan = getInbox(t.db, amadi).items.find((i) => i.state === 'unmatched')!;

      dismiss(t.db, orphan.id, 'Cancelled by the front desk, never took place.', amadi);

      // Dismissing is a judgement someone made. It must not become a way to
      // make an inconvenient event disappear without trace.
      const resolved = getInbox(t.db, amadi).resolved.find((r) => r.id === orphan.id);
      expect(resolved).toBeDefined();
      expect(resolved?.state).toBe('dismissed');
      expect(resolved?.resolvedByName).toBe(amadi.name);
      expect(resolved?.resolutionNote).toMatch(/front desk/i);
      expect(resolved?.resolvedAt).toBeTruthy();
      expect(resolved?.externalApptId).toBe(orphan.externalApptId);
    });

    it('shows a manually linked appointment as resolved too', () => {
      const amadi = userRepo.byId(t.db, USERS.amadi.id)!;
      const inbox = getInbox(t.db, amadi);
      const orphan = inbox.items.find((i) => i.state === 'unmatched')!;
      const target = inbox.candidateSessions[0]!;

      linkToSession(t.db, orphan.id, target.id, amadi);

      const resolved = getInbox(t.db, amadi).resolved.find((r) => r.id === orphan.id);
      expect(resolved?.state).toBe('matched');
      expect(resolved?.resolvedByName).toBe(amadi.name);
    });
  });
});
