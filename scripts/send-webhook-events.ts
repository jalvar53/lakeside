import { createHmac } from 'node:crypto';
import { resolve } from 'node:path';

/**
 * Scheduling-vendor webhook demonstration (ARD §6).
 *
 * Posts a scripted scenario that exercises every branch of the receiver in
 * order: happy path, replay, out-of-order delivery, an appointment that matches
 * nothing, a cancellation that would destroy a clinical record, a malformed
 * payload, and a forged signature.
 *
 *   npm run webhook:demo
 *
 * Each step prints the expected outcome alongside the actual one, so a
 * mismatch is obvious without reading the code.
 */

try {
  process.loadEnvFile(resolve(process.cwd(), '.env'));
} catch {
  /* fall back to real environment */
}

const BASE = process.env.APP_BASE_URL ?? 'http://localhost:3000';
const SECRET = process.env.WEBHOOK_SIGNING_SECRET ?? 'dev-only-webhook-secret-do-not-use-in-production';
const URL = `${BASE}/api/webhooks/scheduling`;

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const green = (s: string) => `\x1b[32m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;

interface Step {
  title: string;
  why: string;
  expect: { status: number; outcome?: string };
  body: unknown;
  /** Deliberately corrupt the signature to prove verification is real. */
  forgeSignature?: boolean;
}

function event(
  eventId: string,
  eventType: string,
  occurredAt: string,
  data: Record<string, unknown>,
) {
  return {
    eventId,
    eventType,
    occurredAt,
    version: '1',
    data: {
      status: 'scheduled',
      durationMinutes: 50,
      clinicianEmail: 'r.okafor@lakesidebh.example',
      patientInitials: 'J.D.',
      serviceType: 'individual_therapy',
      locationType: 'telehealth',
      ...data,
    },
  };
}

const replayed = event('evt_demo_replay', 'appointment.updated', '2026-07-28T10:00:00.000Z', {
  externalApptId: 'appt_10026',
  status: 'rescheduled',
  startsAt: '2026-07-29T17:00:00.000Z',
});

const steps: Step[] = [
  {
    title: 'Reschedule a known appointment',
    why: 'Exact match on externalApptId — the session moves.',
    expect: { status: 202, outcome: 'matched' },
    body: replayed,
  },
  {
    title: 'Replay the exact same event',
    why: 'Vendors retry aggressively. Idempotent on eventId: stored once, applied once, and answered 200 so the vendor stops rather than retrying forever.',
    expect: { status: 200 },
    body: replayed,
  },
  {
    title: 'Deliver an older event late',
    why: 'Ordering is by event time, not arrival time. This one happened BEFORE the reschedule above, so it must not overwrite it.',
    expect: { status: 202, outcome: 'discarded_stale' },
    body: event('evt_demo_stale', 'appointment.updated', '2026-07-28T08:00:00.000Z', {
      externalApptId: 'appt_10026',
      status: 'rescheduled',
      startsAt: '2026-08-15T13:00:00.000Z',
    }),
  },
  {
    title: 'Appointment that matches no session',
    why: 'Exact match or nothing. It lands in the admin inbox for a human instead of being guessed at.',
    expect: { status: 202, outcome: 'unmatched' },
    body: event('evt_demo_unmatched', 'appointment.created', '2026-07-28T11:00:00.000Z', {
      externalApptId: 'appt_77001',
      startsAt: '2026-08-06T15:00:00.000Z',
      patientInitials: 'Q.E.',
    }),
  },
  {
    title: 'Cancel a session whose note is FINALIZED',
    why: 'The scheduling vendor does not get to retract the practice\'s signed clinical record. Flagged for review instead of cancelled.',
    expect: { status: 202, outcome: 'cancel_blocked' },
    body: event('evt_demo_cancel_blocked', 'appointment.cancelled', '2026-07-28T12:00:00.000Z', {
      externalApptId: 'appt_10007',
      status: 'cancelled',
      startsAt: '2026-07-13T13:00:00.000Z',
    }),
  },
  {
    title: 'Cancel a session whose note is still a draft',
    why: 'No finalized record to protect, so the cancellation applies normally.',
    expect: { status: 202, outcome: 'cancelled' },
    body: event('evt_demo_cancel_ok', 'appointment.cancelled', '2026-07-28T12:05:00.000Z', {
      externalApptId: 'appt_10018',
      status: 'cancelled',
      startsAt: '2026-07-23T14:00:00.000Z',
    }),
  },
  {
    title: 'Malformed payload',
    why: '400, not 500. A schema violation will never become valid, so telling the vendor to retry would be an infinite loop.',
    expect: { status: 400 },
    body: { eventId: 'evt_demo_malformed', eventType: 'appointment.exploded', version: '9' },
  },
  {
    title: 'Forged signature',
    why: 'HMAC over the raw body with a shared secret. Rejected before the payload is read at all.',
    expect: { status: 401 },
    body: event('evt_demo_forged', 'appointment.updated', '2026-07-28T13:00:00.000Z', {
      externalApptId: 'appt_10026',
      status: 'rescheduled',
      startsAt: '2026-09-01T13:00:00.000Z',
    }),
    forgeSignature: true,
  },
];

async function run() {
  console.log(bold(`\nScheduling webhook demo → ${URL}\n`));

  let passed = 0;
  let failed = 0;

  for (const [i, step] of steps.entries()) {
    const raw = JSON.stringify(step.body);
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = step.forgeSignature
      ? 'v1=' + '0'.repeat(64)
      : `v1=${createHmac('sha256', SECRET).update(`${timestamp}.${raw}`).digest('hex')}`;

    console.log(`${bold(`${i + 1}. ${step.title}`)}`);
    console.log(dim(`   ${step.why}`));

    let status = 0;
    let payload: Record<string, unknown> = {};
    try {
      const response = await fetch(URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-lakeside-event-id': String((step.body as { eventId?: string }).eventId ?? ''),
          'x-lakeside-timestamp': String(timestamp),
          'x-lakeside-signature': signature,
        },
        body: raw,
      });
      status = response.status;
      payload = (await response.json()) as Record<string, unknown>;
    } catch (error) {
      console.log(red(`   Could not reach ${URL} — is the app running? (npm run dev)`));
      process.exit(1);
    }

    const outcomeOk =
      step.expect.outcome === undefined || payload.outcome === step.expect.outcome;
    const ok = status === step.expect.status && outcomeOk;

    const detail = payload.outcome ? ` outcome=${String(payload.outcome)}` : '';
    const expected = `${step.expect.status}${step.expect.outcome ? ` outcome=${step.expect.outcome}` : ''}`;

    if (ok) {
      passed += 1;
      console.log(green(`   ✓ ${status}${detail}`));
    } else {
      failed += 1;
      console.log(red(`   ✗ got ${status}${detail} — expected ${expected}`));
    }
    console.log();
  }

  console.log(bold(`${passed} passed, ${failed} failed\n`));
  if (failed === 0) {
    console.log('Two appointments now need a human:');
    console.log('  · appt_77001  unmatched        — no session carries this id');
    console.log('  · appt_10007  cancel blocked   — its note is finalized');
    console.log(dim('\nSign in as g.amadi@lakesidebh.example and open Appointments.\n'));
  }
  process.exit(failed === 0 ? 0 : 1);
}

void run();
