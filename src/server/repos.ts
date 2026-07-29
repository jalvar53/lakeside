import { and, asc, desc, eq, gte, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import type { Db } from '@/db/client';
import {
  appointmentLinks,
  auditEvents,
  authSessions,
  noteAddenda,
  noteRevisions,
  notes,
  therapySessions,
  users,
  webhookEvents,
  type LinkState,
  type NoteStatus,
  type ProcessingStatus,
  type Role,
  type SessionStatus,
} from '@/db/schema';
import { decrypt, encrypt, newId } from '@/lib/crypto';

/**
 * Repository layer. The ONLY place that touches Drizzle, and the ONLY place
 * that encrypts or decrypts (ARD D9a). Nothing above this file sees an
 * envelope; nothing below it sees plaintext.
 *
 * There is deliberately no update or delete path for audit_events or
 * note_addenda — the append-only guarantee is structural, not conventional.
 */

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

export interface UserRow {
  id: string;
  name: string;
  email: string;
  role: Role;
}

export const userRepo = {
  byEmail(db: Db, email: string) {
    return db.select().from(users).where(eq(users.email, email)).get();
  },
  byId(db: Db, id: string): UserRow | undefined {
    const row = db.select().from(users).where(eq(users.id, id)).get();
    return row ? { id: row.id, name: row.name, email: row.email, role: row.role } : undefined;
  },
  all(db: Db): UserRow[] {
    return db
      .select({ id: users.id, name: users.name, email: users.email, role: users.role })
      .from(users)
      .orderBy(asc(users.name))
      .all();
  },
  clinicians(db: Db): UserRow[] {
    return this.all(db).filter((u) => u.role === 'clinician');
  },
};

// ---------------------------------------------------------------------------
// Auth sessions
// ---------------------------------------------------------------------------

export const authSessionRepo = {
  create(
    db: Db,
    input: { userId: string; tokenHash: string; expiresAt: Date; ip?: string; userAgent?: string },
  ) {
    const now = new Date();
    const row = {
      id: newId(),
      userId: input.userId,
      tokenHash: input.tokenHash,
      createdAt: now,
      expiresAt: input.expiresAt,
      lastSeenAt: now,
      revokedAt: null,
      ip: input.ip ?? null,
      userAgent: input.userAgent ?? null,
    };
    db.insert(authSessions).values(row).run();
    return row;
  },
  byTokenHash(db: Db, tokenHash: string) {
    return db.select().from(authSessions).where(eq(authSessions.tokenHash, tokenHash)).get();
  },
  touch(db: Db, id: string) {
    db.update(authSessions).set({ lastSeenAt: new Date() }).where(eq(authSessions.id, id)).run();
  },
  revoke(db: Db, id: string) {
    db.update(authSessions).set({ revokedAt: new Date() }).where(eq(authSessions.id, id)).run();
  },
};

// ---------------------------------------------------------------------------
// Therapy sessions
// ---------------------------------------------------------------------------

export interface SessionListItem {
  id: string;
  hostEmail: string | null;
  hostName: string | null;
  scheduledAt: Date;
  durationMinutes: number;
  patientInitials: string;
  serviceType: string;
  externalApptId: string | null;
  status: SessionStatus;
  noteId: string | null;
  noteStatus: NoteStatus | null;
  noteUpdatedAt: Date | null;
}

export interface SessionFilter {
  hostEmail?: string;
  noteStatus?: NoteStatus;
  from?: Date;
  to?: Date;
  unassignedOnly?: boolean;
}

export const sessionRepo = {
  /**
   * Minimum necessary (ARD §10 build item 2, §164.502(b)): the board projection
   * deliberately does NOT select note content. A list view needs a status chip,
   * not the clinical narrative, and selecting it "because the ORM made it easy"
   * would ship PHI to every board render. Asserted by test.
   */
  list(db: Db, filter: SessionFilter): SessionListItem[] {
    const conditions = [];
    if (filter.hostEmail) conditions.push(eq(therapySessions.hostEmail, filter.hostEmail));
    if (filter.unassignedOnly) conditions.push(isNull(therapySessions.hostEmail));
    if (filter.noteStatus) conditions.push(eq(notes.status, filter.noteStatus));
    if (filter.from) conditions.push(gte(therapySessions.scheduledAt, filter.from));
    if (filter.to) conditions.push(lte(therapySessions.scheduledAt, filter.to));

    return db
      .select({
        id: therapySessions.id,
        hostEmail: therapySessions.hostEmail,
        hostName: users.name,
        scheduledAt: therapySessions.scheduledAt,
        durationMinutes: therapySessions.durationMinutes,
        patientInitials: therapySessions.patientInitials,
        serviceType: therapySessions.serviceType,
        externalApptId: therapySessions.externalApptId,
        status: therapySessions.status,
        noteId: notes.id,
        noteStatus: notes.status,
        noteUpdatedAt: notes.updatedAt,
      })
      .from(therapySessions)
      .leftJoin(notes, eq(notes.sessionId, therapySessions.id))
      .leftJoin(users, eq(users.email, therapySessions.hostEmail))
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(therapySessions.scheduledAt))
      .all() as SessionListItem[];
  },

  byId(db: Db, id: string) {
    return db.select().from(therapySessions).where(eq(therapySessions.id, id)).get();
  },

  byExternalApptId(db: Db, externalApptId: string) {
    return db
      .select()
      .from(therapySessions)
      .where(eq(therapySessions.externalApptId, externalApptId))
      .get();
  },

  setExternalApptId(db: Db, id: string, externalApptId: string) {
    db.update(therapySessions)
      .set({ externalApptId, updatedAt: new Date() })
      .where(eq(therapySessions.id, id))
      .run();
  },

  assignHost(db: Db, id: string, hostEmail: string | null) {
    db.update(therapySessions)
      .set({ hostEmail, updatedAt: new Date() })
      .where(eq(therapySessions.id, id))
      .run();
  },

  applyAppointment(
    db: Db,
    id: string,
    patch: { scheduledAt?: Date; durationMinutes?: number; hostEmail?: string | null; status?: SessionStatus },
  ) {
    db.update(therapySessions)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(therapySessions.id, id))
      .run();
  },

  create(
    db: Db,
    input: {
      hostEmail: string | null;
      scheduledAt: Date;
      durationMinutes: number;
      patientInitials: string;
      serviceType: string;
      externalApptId: string | null;
    },
  ) {
    const now = new Date();
    const row = { id: newId(), ...input, status: 'scheduled' as const, createdAt: now, updatedAt: now };
    db.insert(therapySessions).values(row).run();
    return row;
  },
};

// ---------------------------------------------------------------------------
// Notes — the encryption boundary
// ---------------------------------------------------------------------------

export interface NoteRecord {
  id: string;
  sessionId: string;
  status: NoteStatus;
  content: string; // plaintext above this layer
  version: number;
  updatedAt: Date;
  finalizedAt: Date | null;
  finalizedBy: string | null;
}

export const noteRepo = {
  byId(db: Db, id: string): NoteRecord | undefined {
    const row = db.select().from(notes).where(eq(notes.id, id)).get();
    return row ? { ...row, content: decrypt(row.content) } : undefined;
  },

  bySessionId(db: Db, sessionId: string): NoteRecord | undefined {
    const row = db.select().from(notes).where(eq(notes.sessionId, sessionId)).get();
    return row ? { ...row, content: decrypt(row.content) } : undefined;
  },

  /**
   * Optimistic concurrency (ARD §8.4). The UPDATE carries the expected version
   * in its WHERE clause, so a concurrent writer loses atomically at the database
   * rather than in a read-then-write race the application could lose.
   * Returns false when the version did not match.
   */
  updateContent(
    db: Db,
    id: string,
    input: { content: string; expectedVersion: number; authorId: string },
  ): boolean {
    const now = new Date();
    const result = db
      .update(notes)
      .set({ content: encrypt(input.content), version: input.expectedVersion + 1, updatedAt: now })
      .where(and(eq(notes.id, id), eq(notes.version, input.expectedVersion)))
      .run();

    if (result.changes === 0) return false;

    db.insert(noteRevisions)
      .values({
        id: newId(),
        noteId: id,
        version: input.expectedVersion + 1,
        content: encrypt(input.content),
        authorId: input.authorId,
        createdAt: now,
      })
      .run();
    return true;
  },

  /**
   * Conditional on the status the caller believed the note was in.
   *
   * A read-then-write would let two supervisors both observe `ready` and both
   * finalize, with the second silently overwriting `finalized_by` — the record
   * would then name the wrong clinician as having signed it. Putting the
   * expected status in the WHERE clause makes the database pick a winner.
   * Returns false when someone else moved it first.
   */
  setStatus(
    db: Db,
    id: string,
    from: NoteStatus,
    to: NoteStatus,
    finalizedBy: string | null,
  ): boolean {
    const now = new Date();
    const result = db
      .update(notes)
      .set({
        status: to,
        updatedAt: now,
        finalizedAt: to === 'finalized' ? now : null,
        finalizedBy: to === 'finalized' ? finalizedBy : null,
      })
      .where(and(eq(notes.id, id), eq(notes.status, from)))
      .run();
    return result.changes > 0;
  },

  create(db: Db, sessionId: string, content: string) {
    const now = new Date();
    const row = {
      id: newId(),
      sessionId,
      status: 'draft' as const,
      content: encrypt(content),
      version: 1,
      updatedAt: now,
      finalizedAt: null,
      finalizedBy: null,
    };
    db.insert(notes).values(row).run();
    return { ...row, content };
  },

  revisions(db: Db, noteId: string) {
    return db
      .select()
      .from(noteRevisions)
      .where(eq(noteRevisions.noteId, noteId))
      .orderBy(desc(noteRevisions.version))
      .all()
      .map((r) => ({ ...r, content: decrypt(r.content) }));
  },

  addAddendum(db: Db, noteId: string, content: string, authorId: string) {
    const row = {
      id: newId(),
      noteId,
      content: encrypt(content),
      authorId,
      createdAt: new Date(),
    };
    db.insert(noteAddenda).values(row).run();
    return { ...row, content };
  },

  addenda(db: Db, noteId: string) {
    return db
      .select()
      .from(noteAddenda)
      .where(eq(noteAddenda.noteId, noteId))
      .orderBy(asc(noteAddenda.createdAt))
      .all()
      .map((r) => ({ ...r, content: decrypt(r.content) }));
  },
};

// ---------------------------------------------------------------------------
// Audit — append only (ARD D6)
// ---------------------------------------------------------------------------

export interface AuditInput {
  actorId: string | null;
  actorRole: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  metadata?: Record<string, unknown>;
  ip?: string | null;
  userAgent?: string | null;
}

export const auditRepo = {
  /** Insert only. There is no update or delete, by design. */
  record(db: Db, input: AuditInput) {
    db.insert(auditEvents)
      .values({
        id: newId(),
        actorId: input.actorId,
        actorRole: input.actorRole,
        action: input.action,
        resourceType: input.resourceType,
        resourceId: input.resourceId,
        // Never note content — enforced by convention here and by the redaction
        // denylist wherever this metadata is later logged.
        metadata: input.metadata ?? null,
        ip: input.ip ?? null,
        userAgent: input.userAgent ?? null,
        occurredAt: new Date(),
      })
      .run();
  },

  forResource(db: Db, resourceType: string, resourceId: string) {
    return db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.resourceType, resourceType), eq(auditEvents.resourceId, resourceId)))
      .orderBy(desc(auditEvents.occurredAt))
      .all();
  },

  search(
    db: Db,
    filter: { actorId?: string; action?: string; from?: Date; to?: Date; limit?: number },
  ) {
    const conditions = [];
    if (filter.actorId) conditions.push(eq(auditEvents.actorId, filter.actorId));
    if (filter.action) conditions.push(eq(auditEvents.action, filter.action));
    if (filter.from) conditions.push(gte(auditEvents.occurredAt, filter.from));
    if (filter.to) conditions.push(lte(auditEvents.occurredAt, filter.to));

    return db
      .select({
        id: auditEvents.id,
        actorId: auditEvents.actorId,
        actorRole: auditEvents.actorRole,
        actorName: users.name,
        action: auditEvents.action,
        resourceType: auditEvents.resourceType,
        resourceId: auditEvents.resourceId,
        metadata: auditEvents.metadata,
        occurredAt: auditEvents.occurredAt,
      })
      .from(auditEvents)
      .leftJoin(users, eq(users.id, auditEvents.actorId))
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(auditEvents.occurredAt))
      .limit(filter.limit ?? 200)
      .all();
  },
};

// ---------------------------------------------------------------------------
// Webhook events and appointment links
// ---------------------------------------------------------------------------

export const webhookRepo = {
  /**
   * Returns null when the event id has already been seen. The unique index does
   * the deciding, not a prior SELECT — two concurrent deliveries of the same
   * event cannot both win.
   */
  insertIfNew(
    db: Db,
    input: {
      eventId: string;
      eventType: string;
      payload: Record<string, unknown>;
      signatureValid: boolean;
      occurredAt: Date;
    },
  ): { id: string } | null {
    try {
      const row = {
        id: newId(),
        eventId: input.eventId,
        eventType: input.eventType,
        payload: input.payload,
        signatureValid: input.signatureValid,
        receivedAt: new Date(),
        occurredAt: input.occurredAt,
        processingStatus: 'pending' as const,
        attempts: 0,
        lastError: null,
        processedAt: null,
      };
      db.insert(webhookEvents).values(row).run();
      return { id: row.id };
    } catch (e) {
      if (String(e).includes('UNIQUE constraint failed')) return null;
      throw e;
    }
  },

  byId(db: Db, id: string) {
    return db.select().from(webhookEvents).where(eq(webhookEvents.id, id)).get();
  },

  markProcessed(db: Db, id: string, status: ProcessingStatus, error?: string) {
    db.update(webhookEvents)
      .set({
        processingStatus: status,
        processedAt: new Date(),
        lastError: error ?? null,
        attempts: sql`${webhookEvents.attempts} + 1`,
      })
      .where(eq(webhookEvents.id, id))
      .run();
  },

  failed(db: Db) {
    return db
      .select()
      .from(webhookEvents)
      .where(eq(webhookEvents.processingStatus, 'failed'))
      .orderBy(desc(webhookEvents.receivedAt))
      .all();
  },

  recent(db: Db, limit = 50) {
    return db
      .select()
      .from(webhookEvents)
      .orderBy(desc(webhookEvents.receivedAt))
      .limit(limit)
      .all();
  },
};

export const appointmentRepo = {
  byExternalApptId(db: Db, externalApptId: string) {
    return db
      .select()
      .from(appointmentLinks)
      .where(eq(appointmentLinks.externalApptId, externalApptId))
      .get();
  },

  byId(db: Db, id: string) {
    return db.select().from(appointmentLinks).where(eq(appointmentLinks.id, id)).get();
  },

  upsert(
    db: Db,
    input: {
      externalApptId: string;
      sessionId: string | null;
      state: LinkState;
      lastEventOccurredAt: Date;
      snapshot: Record<string, unknown>;
    },
  ) {
    const now = new Date();
    const existing = this.byExternalApptId(db, input.externalApptId);
    if (!existing) {
      db.insert(appointmentLinks)
        .values({
          id: newId(),
          externalApptId: input.externalApptId,
          sessionId: input.sessionId,
          state: input.state,
          lastEventOccurredAt: input.lastEventOccurredAt,
          snapshot: input.snapshot,
          resolvedBy: null,
          resolvedAt: null,
          resolutionNote: null,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      return;
    }
    db.update(appointmentLinks)
      .set({
        sessionId: input.sessionId,
        state: input.state,
        lastEventOccurredAt: input.lastEventOccurredAt,
        snapshot: input.snapshot,
        updatedAt: now,
      })
      .where(eq(appointmentLinks.id, existing.id))
      .run();
  },

  resolve(
    db: Db,
    id: string,
    input: { sessionId: string | null; state: LinkState; resolvedBy: string; note?: string },
  ) {
    db.update(appointmentLinks)
      .set({
        sessionId: input.sessionId,
        state: input.state,
        resolvedBy: input.resolvedBy,
        resolvedAt: new Date(),
        resolutionNote: input.note ?? null,
        updatedAt: new Date(),
      })
      .where(eq(appointmentLinks.id, id))
      .run();
  },

  /** The admin inbox: everything a human still has to deal with. */
  needingAttention(db: Db) {
    return db
      .select()
      .from(appointmentLinks)
      .where(
        or(eq(appointmentLinks.state, 'unmatched'), eq(appointmentLinks.state, 'cancel_blocked')),
      )
      .orderBy(desc(appointmentLinks.lastEventOccurredAt))
      .all();
  },

  /**
   * Appointments a human has closed out — dismissed, or linked by hand.
   * A dismissal is a judgement call and stays visible and attributable.
   */
  resolvedRecently(db: Db, limit = 50) {
    return db
      .select()
      .from(appointmentLinks)
      .where(isNotNull(appointmentLinks.resolvedAt))
      .orderBy(desc(appointmentLinks.resolvedAt))
      .limit(limit)
      .all();
  },

  byState(db: Db, state: LinkState) {
    return db
      .select()
      .from(appointmentLinks)
      .where(eq(appointmentLinks.state, state))
      .orderBy(desc(appointmentLinks.lastEventOccurredAt))
      .all();
  },
};
