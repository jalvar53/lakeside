import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import { encrypt, hashPassword, newId } from '../lib/crypto';
import { databaseFile, loadEnv, openDatabase } from './client';
import {
  appointmentLinks,
  auditEvents,
  DDL,
  noteRevisions,
  notes,
  therapySessions,
  TRIGGER_NAMES,
  TRIGGERS,
  users,
  type NoteStatus,
  type Role,
} from './schema';

/**
 * Seeds from fixtures/ (ARD §3). Field names in the fixture files are
 * contractual; everything this script adds is additive.
 *
 * Destructive by design: it drops the store and rebuilds, so a reviewer can run
 * it repeatedly and get an identical starting state.
 */

interface UserFixture {
  id: string;
  name: string;
  email: string;
  role: Role;
}
interface SessionFixture {
  id: string;
  hostEmail: string | null;
  scheduledAt: string;
  durationMinutes: number;
  patientInitials: string;
  serviceType: string;
  externalApptId: string | null;
}
interface NoteFixture {
  id: string;
  sessionId: string;
  status: NoteStatus;
  content: string;
  updatedAt: string;
}

/**
 * Documented password map (the brief permits this explicitly). Every seeded
 * user shares one password — this is a demo credential scheme, not an identity
 * provider, and README says so.
 */
export const SEED_PASSWORD = 'lakeside2026';

/**
 * Stands in for the initial import from the scheduling vendor: the point at
 * which the console last heard about every seeded appointment. Deliberately in
 * the past so that any subsequent event — from the demo script or from a test —
 * is newer and therefore applies.
 */
const INITIAL_SYNC_AT = new Date('2026-07-01T00:00:00.000Z');

function readFixture<T>(name: string): T[] {
  const path = resolve(process.cwd(), 'fixtures', name);
  return JSON.parse(readFileSync(path, 'utf8')) as T[];
}

export function seed(file: string, { quiet = false } = {}): void {
  const { db, raw } = openDatabase(file);
  const now = new Date();

  const userRows = readFixture<UserFixture>('users.json');
  const sessionRows = readFixture<SessionFixture>('sessions.json');
  const noteRows = readFixture<NoteFixture>('notes.json');

  /*
   * Rebuild in place rather than deleting the database file.
   *
   * On Windows a running dev server holds an open handle, and unlinking the
   * file fails with EPERM — so `npm run db:reset` while the app is up would
   * die with a confusing filesystem error. Dropping and recreating the tables
   * works through the existing handle, and also means a schema change is
   * actually applied (CREATE TABLE IF NOT EXISTS alone would silently keep the
   * old shape).
   *
   * Dropping a table drops its triggers, so the append-only guards come off
   * and go back on around the rebuild — they protect the running application,
   * not the seeding of it.
   */
  raw.exec(TRIGGER_NAMES.map((t) => `DROP TRIGGER IF EXISTS ${t};`).join('\n'));
  raw.exec(`
    PRAGMA foreign_keys = OFF;
    DROP TABLE IF EXISTS note_addenda;
    DROP TABLE IF EXISTS note_revisions;
    DROP TABLE IF EXISTS audit_events;
    DROP TABLE IF EXISTS appointment_links;
    DROP TABLE IF EXISTS webhook_events;
    DROP TABLE IF EXISTS auth_sessions;
    DROP TABLE IF EXISTS notes;
    DROP TABLE IF EXISTS therapy_sessions;
    DROP TABLE IF EXISTS users;
    PRAGMA foreign_keys = ON;
  `);
  raw.exec(DDL);

  const passwordHash = hashPassword(SEED_PASSWORD);

  db.insert(users)
    .values(
      userRows.map((u) => ({
        id: u.id,
        name: u.name,
        email: u.email,
        role: u.role,
        passwordHash,
        createdAt: now,
      })),
    )
    .run();

  db.insert(therapySessions)
    .values(
      sessionRows.map((s) => {
        const scheduledAt = new Date(s.scheduledAt);
        return {
          id: s.id,
          hostEmail: s.hostEmail,
          scheduledAt,
          durationMinutes: s.durationMinutes,
          patientInitials: s.patientInitials,
          serviceType: s.serviceType,
          externalApptId: s.externalApptId,
          status: (scheduledAt.getTime() < now.getTime() ? 'completed' : 'scheduled') as
            | 'completed'
            | 'scheduled',
          createdAt: now,
          updatedAt: now,
        };
      }),
    )
    .run();

  const finalizer = userRows.find((u) => u.role === 'supervisor') ?? userRows[0];

  db.insert(notes)
    .values(
      noteRows.map((n) => {
        const updatedAt = new Date(n.updatedAt);
        return {
          id: n.id,
          sessionId: n.sessionId,
          status: n.status,
          // Encrypted at the boundary (ARD D9a) — the fixture holds plaintext,
          // the store never does.
          content: encrypt(n.content),
          version: 1,
          updatedAt,
          finalizedAt: n.status === 'finalized' ? updatedAt : null,
          finalizedBy: n.status === 'finalized' ? (finalizer?.id ?? null) : null,
        };
      }),
    )
    .run();

  // Sessions that arrived with a scheduling-system id are already reconciled.
  //
  // lastEventOccurredAt is when we last HEARD about the appointment, not when
  // the appointment happens. Seeding it from scheduledAt conflates the two and
  // makes every future-dated session reject incoming events as stale.
  const matched = sessionRows.filter((s) => s.externalApptId !== null);
  db.insert(appointmentLinks)
    .values(
      matched.map((s) => ({
        id: newId(),
        externalApptId: s.externalApptId as string,
        sessionId: s.id,
        state: 'matched' as const,
        lastEventOccurredAt: INITIAL_SYNC_AT,
        snapshot: null,
        createdAt: now,
        updatedAt: now,
      })),
    )
    .run();

  // Two appointments the vendor sent that correspond to no session in the
  // console. This is the state the admin inbox exists to resolve, and seeding
  // it means the reconciliation workflow is demonstrable before the webhook
  // demo script is ever run.
  const orphans = [
    {
      externalApptId: 'appt_88001',
      startsAt: '2026-07-30T15:00:00.000Z',
      durationMinutes: 50,
      patientInitials: 'B.W.',
      serviceType: 'individual_therapy',
      clinicianEmail: 'r.okafor@lakesidebh.example',
    },
    {
      externalApptId: 'appt_88002',
      startsAt: '2026-08-03T16:00:00.000Z',
      durationMinutes: 60,
      patientInitials: 'H.C.',
      serviceType: 'intake_assessment',
      clinicianEmail: 'unknown.clinician@lakesidebh.example',
    },
  ];

  db.insert(appointmentLinks)
    .values(
      orphans.map((o) => ({
        id: newId(),
        externalApptId: o.externalApptId,
        sessionId: null,
        state: 'unmatched' as const,
        lastEventOccurredAt: INITIAL_SYNC_AT,
        snapshot: o as unknown as Record<string, unknown>,
        createdAt: now,
        updatedAt: now,
      })),
    )
    .run();

  /*
   * Backfill a plausible history for every note.
   *
   * Without this, a finalized note shows "No changes recorded yet", which
   * undercuts the whole traceability story: the brief asks that a clinician can
   * see how a note reached its current state, and a signed record that appears
   * to have materialised from nowhere is exactly what that requirement is
   * about. These are the events the console would itself have written had the
   * seeded notes been authored in the app.
   */
  const usersByEmail = new Map(userRows.map((u) => [u.email, u]));
  const sessionsById = new Map(sessionRows.map((s) => [s.id, s]));
  const supervisors = userRows.filter((u) => u.role === 'supervisor');
  const minutes = (n: number) => n * 60 * 1000;

  const history: (typeof auditEvents.$inferInsert)[] = [];
  const revisions: (typeof noteRevisions.$inferInsert)[] = [];
  /** noteId -> the version the note is at once its backfilled edits are applied. */
  const finalVersions = new Map<string, number>();

  noteRows.forEach((note, index) => {
    const session = sessionsById.get(note.sessionId);
    const author = session?.hostEmail ? usersByEmail.get(session.hostEmail) : undefined;
    // An unassigned session's note was written by whoever covered; attribute it
    // to a supervisor rather than inventing a clinician.
    const actor = author ?? supervisors[index % Math.max(supervisors.length, 1)];
    if (!actor) return;

    const finishedAt = new Date(note.updatedAt).getTime();
    const record = (
      offsetMinutes: number,
      action: string,
      who: UserFixture,
      metadata: Record<string, unknown>,
    ) => {
      history.push({
        id: newId(),
        actorId: who.id,
        actorRole: who.role,
        action,
        resourceType: 'note',
        resourceId: note.id,
        metadata,
        ip: null,
        userAgent: null,
        occurredAt: new Date(finishedAt - minutes(offsetMinutes)),
      });
    };

    // Drafting always happens: an edit or two shortly after the session.
    record(90, 'note.updated', actor, {
      fromVersion: 1,
      toVersion: 2,
      length: Math.round(note.content.length * 0.6),
    });
    revisions.push({
      id: newId(),
      noteId: note.id,
      version: 2,
      content: encrypt(note.content.slice(0, Math.ceil(note.content.length * 0.6))),
      authorId: actor.id,
      createdAt: new Date(finishedAt - minutes(90)),
    });

    record(60, 'note.updated', actor, {
      fromVersion: 2,
      toVersion: 3,
      length: note.content.length,
    });
    revisions.push({
      id: newId(),
      noteId: note.id,
      version: 3,
      content: encrypt(note.content),
      authorId: actor.id,
      createdAt: new Date(finishedAt - minutes(60)),
    });

    if (note.status === 'ready' || note.status === 'finalized') {
      record(45, 'note.submit', actor, { from: 'draft', to: 'ready' });
    }

    let version = 3;

    if (note.status === 'finalized') {
      // Every third finalized note went back for revision once, so the return
      // path is visible in the seeded data rather than only reachable by
      // performing it.
      if (index % 3 === 0 && supervisors[0]) {
        record(35, 'note.return', supervisors[0], {
          from: 'ready',
          to: 'draft',
          reason: 'Please document the risk assessment explicitly.',
        });
        version = 4;
        record(20, 'note.updated', actor, { fromVersion: 3, toVersion: 4, length: note.content.length });
        revisions.push({
          id: newId(),
          noteId: note.id,
          version: 4,
          content: encrypt(note.content),
          authorId: actor.id,
          createdAt: new Date(finishedAt - minutes(20)),
        });
        record(10, 'note.submit', actor, { from: 'draft', to: 'ready' });
      }
      record(5, 'note.finalize', actor, { from: 'ready', to: 'finalized' });
    }

    finalVersions.set(note.id, version);
  });

  db.insert(auditEvents).values(history).run();
  db.insert(noteRevisions).values(revisions).run();

  // Bring each note's version up to match the history just written. A note
  // claiming version 1 while its own revision log shows three edits is data
  // that contradicts itself, and the next optimistic-concurrency check would
  // be comparing against a number that was never true.
  for (const [noteId, version] of finalVersions) {
    db.update(notes).set({ version }).where(eq(notes.id, noteId)).run();
  }

  /*
   * A handful of denied and failed events, so the audit log's "Denied only"
   * view has something to show. An access-control screen that is always empty
   * teaches a reviewer nothing about whether it works.
   */
  const admin = userRows.find((u) => u.role === 'admin');
  const clinicianA = userRows.find((u) => u.role === 'clinician');
  const clinicianB = userRows.filter((u) => u.role === 'clinician')[1];
  const deniedNote = noteRows.find((n) => n.status === 'finalized');
  const otherNote = noteRows.find((n) => n.status === 'draft');

  const denials: (typeof auditEvents.$inferInsert)[] = [];
  const ago = (mins: number) => new Date(now.getTime() - minutes(mins));

  if (admin && deniedNote) {
    denials.push({
      id: newId(),
      actorId: admin.id,
      actorRole: admin.role,
      action: 'access.denied',
      resourceType: 'note',
      resourceId: deniedNote.id,
      metadata: { attempted: 'note.update' },
      ip: null,
      userAgent: null,
      occurredAt: ago(240),
    });
  }
  if (clinicianB && otherNote) {
    denials.push({
      id: newId(),
      actorId: clinicianB.id,
      actorRole: clinicianB.role,
      action: 'access.denied',
      resourceType: 'note',
      resourceId: otherNote.id,
      metadata: { attempted: 'note.read' },
      ip: null,
      userAgent: null,
      occurredAt: ago(180),
    });
  }
  if (clinicianA) {
    denials.push({
      id: newId(),
      actorId: clinicianA.id,
      actorRole: clinicianA.role,
      action: 'auth.login_failed',
      resourceType: 'auth',
      resourceId: null,
      metadata: { reason: 'bad_password' },
      ip: null,
      userAgent: null,
      occurredAt: ago(300),
    });
  }
  denials.push({
    id: newId(),
    actorId: null,
    actorRole: null,
    action: 'webhook.rejected',
    resourceType: 'webhook_event',
    resourceId: null,
    metadata: { reason: 'mismatch' },
    ip: null,
    userAgent: null,
    occurredAt: ago(120),
  });

  db.insert(auditEvents).values(denials).run();

  db.insert(auditEvents)
    .values({
      id: newId(),
      actorId: null,
      actorRole: null,
      action: 'system.seed',
      resourceType: 'system',
      resourceId: null,
      metadata: {
        users: userRows.length,
        sessions: sessionRows.length,
        notes: noteRows.length,
        historyEvents: history.length,
      },
      ip: null,
      userAgent: null,
      occurredAt: now,
    })
    .run();

  raw.exec(TRIGGERS);
  raw.close();

  if (!quiet) {
    const counts = `${userRows.length} users, ${sessionRows.length} sessions, ${noteRows.length} notes`;
    console.log(`Seeded ${counts}`);
    console.log(`  2 unmatched appointments awaiting reconciliation`);
    console.log(`  database: ${file}`);
    console.log(`  password for every seeded user: ${SEED_PASSWORD}`);
  }
}

// Compare resolved filesystem paths rather than URLs: import.meta.url is
// percent-encoded, so a path containing a space never matches argv on Windows.
const entry = process.argv[1];
const isDirectRun = entry !== undefined && resolve(entry) === import.meta.filename;

if (isDirectRun) {
  loadEnv();
  // Safe to run with the dev server up: seed() rebuilds the tables through the
  // existing file rather than unlinking it.
  seed(databaseFile());
}
