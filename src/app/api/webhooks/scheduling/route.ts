import { NextResponse } from 'next/server';
import { getDb, loadEnv } from '@/db/client';
import { log } from '@/server/logger';
import { auditRepo } from '@/server/repos';
import { eventSchema, intake, processEvent, verifySignature } from '@/server/services/webhooks';

/**
 * Scheduling vendor webhook (ARD §6).
 *
 * Status codes are chosen for the VENDOR's retry logic, not for our own
 * convenience:
 *   202  accepted and queued        -> stop
 *   200  duplicate, already seen    -> stop
 *   400  malformed / schema failure -> do NOT retry; it will never be valid
 *   401  bad or stale signature     -> do NOT retry
 *   5xx  genuine infrastructure     -> retry with backoff
 *
 * Answering 500 to a malformed payload would earn an infinite retry loop from
 * a well-behaved vendor.
 */
export async function POST(request: Request) {
  // This route reads config before it touches the database, so it cannot rely
  // on getDb() having populated the environment first.
  loadEnv();

  // Raw text, not request.json(): the signature covers the exact bytes sent,
  // and re-serialising a parsed object changes key order and whitespace.
  const rawBody = await request.text();

  const secret = process.env.WEBHOOK_SIGNING_SECRET;
  if (!secret) {
    log.error('webhook rejected: WEBHOOK_SIGNING_SECRET is not configured');
    return NextResponse.json(
      { error: 'Webhook receiver is not configured.' },
      { status: 500 },
    );
  }

  const signature = verifySignature(
    rawBody,
    {
      signature: request.headers.get('x-lakeside-signature'),
      timestamp: request.headers.get('x-lakeside-timestamp'),
    },
    secret,
  );

  if (!signature.ok) {
    const db = getDb();
    // An unsigned or replayed delivery is a security event, so it is recorded
    // even though nothing is stored from the body itself.
    auditRepo.record(db, {
      actorId: null,
      actorRole: null,
      action: 'webhook.rejected',
      resourceType: 'webhook_event',
      resourceId: null,
      metadata: { reason: signature.reason },
    });
    log.warn('webhook signature rejected', { reason: signature.reason });
    return NextResponse.json(
      { error: 'Invalid signature.', reason: signature.reason },
      { status: 401 },
    );
  }

  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: 'Body must be valid JSON.' }, { status: 400 });
  }

  const parsed = eventSchema.safeParse(body);
  if (!parsed.success) {
    log.warn('webhook payload failed validation', { issues: parsed.error.issues.length });
    return NextResponse.json(
      { error: 'Payload does not match the documented schema.', issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const db = getDb();
  const result = intake(db, parsed.data);

  if (result.outcome === 'duplicate') {
    return NextResponse.json(
      { status: 'duplicate', eventId: parsed.data.eventId },
      { status: 200 },
    );
  }

  /*
   * Processing runs after the event is durably stored. In this single-process
   * build it runs inline before the response; in production the boundary drawn
   * here is where SQS sits — API Gateway + Lambda verify and enqueue, a
   * consumer runs `processEvent`, and a DLQ catches poison events. Failures are
   * already recoverable: the row is persisted with its error and an admin can
   * retry it from the inbox.
   */
  const outcome = processEvent(db, result.webhookEventId);

  return NextResponse.json(
    { status: 'accepted', eventId: parsed.data.eventId, outcome },
    { status: 202 },
  );
}
