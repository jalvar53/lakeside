import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

/**
 * Schema notes (ARD D2, §3):
 * - Timestamps are integer epoch-ms (`timestamp_ms`), never text. Sorts correctly,
 *   no timezone ambiguity.
 * - JSON columns are text with `mode: 'json'`.
 * - Enum columns carry BOTH a Drizzle enum (compile time) and a CHECK constraint
 *   (runtime). A TypeScript union is not a constraint.
 * - Encrypted columns store a JSON envelope {ciphertext, iv, authTag, keyVersion}
 *   produced at the repository boundary. See src/lib/crypto.ts.
 */

export const ROLES = ['clinician', 'supervisor', 'admin'] as const;
export const NOTE_STATUSES = ['draft', 'ready', 'finalized'] as const;
export const SESSION_STATUSES = [
  'scheduled',
  'completed',
  'cancelled',
  'cancellation_blocked',
] as const;
/**
 * `needs_review` (a proposed-but-unconfirmed link) is deliberately absent:
 * fuzzy candidate matching was cut at plan time (ARD §11 cut-list item 1), so
 * the state would be unreachable. Exact match or nothing.
 */
export const LINK_STATES = ['matched', 'unmatched', 'dismissed', 'cancel_blocked'] as const;
export const PROCESSING_STATUSES = [
  'pending',
  'processed',
  'failed',
  'duplicate',
  'discarded',
] as const;

export type Role = (typeof ROLES)[number];
export type NoteStatus = (typeof NOTE_STATUSES)[number];
export type SessionStatus = (typeof SESSION_STATUSES)[number];
export type LinkState = (typeof LINK_STATES)[number];
export type ProcessingStatus = (typeof PROCESSING_STATUSES)[number];

/** Renders a CHECK ... IN (...) clause. Returns a string: the DDL below is a
 *  plain template literal, and a Drizzle SQL object would stringify to
 *  "[object Object]". */
const checkIn = (column: string, values: readonly string[]): string =>
  `${column} IN (${values.map((v) => `'${v}'`).join(', ')})`;

// ---------------------------------------------------------------------------
// Imported from fixtures/ — field names are contractual.
// ---------------------------------------------------------------------------

export const users = sqliteTable(
  'users',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    // COLLATE NOCASE replaces the case-insensitive uniqueness Postgres citext
    // would have given us (ARD D2).
    email: text('email').notNull(),
    role: text('role', { enum: ROLES }).notNull(),
    passwordHash: text('password_hash').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [uniqueIndex('users_email_unique').on(t.email)],
);

export const therapySessions = sqliteTable(
  'therapy_sessions',
  {
    id: text('id').primaryKey(),
    hostEmail: text('host_email'),
    scheduledAt: integer('scheduled_at', { mode: 'timestamp_ms' }).notNull(),
    durationMinutes: integer('duration_minutes').notNull(),
    patientInitials: text('patient_initials').notNull(),
    serviceType: text('service_type').notNull(),
    externalApptId: text('external_appt_id'),
    status: text('status', { enum: SESSION_STATUSES }).notNull().default('scheduled'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [
    uniqueIndex('therapy_sessions_external_appt_id_unique').on(t.externalApptId),
    index('therapy_sessions_host_email_idx').on(t.hostEmail),
    index('therapy_sessions_scheduled_at_idx').on(t.scheduledAt),
  ],
);

export const notes = sqliteTable(
  'notes',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => therapySessions.id),
    status: text('status', { enum: NOTE_STATUSES }).notNull(),
    // ENCRYPTED (ARD D9a).
    content: text('content').notNull(),
    version: integer('version').notNull().default(1),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
    finalizedAt: integer('finalized_at', { mode: 'timestamp_ms' }),
    finalizedBy: text('finalized_by').references(() => users.id),
  },
  // One note per session (ARD §12 assumption 3).
  (t) => [uniqueIndex('notes_session_id_unique').on(t.sessionId)],
);

// ---------------------------------------------------------------------------
// Additive.
// ---------------------------------------------------------------------------

export const authSessions = sqliteTable(
  'auth_sessions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    // The raw token never touches the database.
    tokenHash: text('token_hash').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    lastSeenAt: integer('last_seen_at', { mode: 'timestamp_ms' }).notNull(),
    revokedAt: integer('revoked_at', { mode: 'timestamp_ms' }),
    ip: text('ip'),
    userAgent: text('user_agent'),
  },
  (t) => [uniqueIndex('auth_sessions_token_hash_unique').on(t.tokenHash)],
);

/** Full content snapshots. Exactly as sensitive as the live note — ENCRYPTED. */
export const noteRevisions = sqliteTable(
  'note_revisions',
  {
    id: text('id').primaryKey(),
    noteId: text('note_id')
      .notNull()
      .references(() => notes.id),
    version: integer('version').notNull(),
    content: text('content').notNull(),
    authorId: text('author_id')
      .notNull()
      .references(() => users.id),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [index('note_revisions_note_id_idx').on(t.noteId)],
);

/** Append-only corrections to immutable finalized notes (ARD D5). ENCRYPTED. */
export const noteAddenda = sqliteTable(
  'note_addenda',
  {
    id: text('id').primaryKey(),
    noteId: text('note_id')
      .notNull()
      .references(() => notes.id),
    content: text('content').notNull(),
    authorId: text('author_id')
      .notNull()
      .references(() => users.id),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [index('note_addenda_note_id_idx').on(t.noteId)],
);

/**
 * Append-only (ARD D6). Records PHI *reads* as well as writes.
 * `metadata` must never contain note content.
 */
export const auditEvents = sqliteTable(
  'audit_events',
  {
    id: text('id').primaryKey(),
    actorId: text('actor_id'),
    actorRole: text('actor_role'),
    action: text('action').notNull(),
    resourceType: text('resource_type').notNull(),
    resourceId: text('resource_id'),
    metadata: text('metadata', { mode: 'json' }).$type<Record<string, unknown>>(),
    ip: text('ip'),
    userAgent: text('user_agent'),
    occurredAt: integer('occurred_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [
    index('audit_events_resource_idx').on(t.resourceType, t.resourceId),
    index('audit_events_occurred_at_idx').on(t.occurredAt),
    index('audit_events_actor_idx').on(t.actorId),
  ],
);

export const webhookEvents = sqliteTable(
  'webhook_events',
  {
    id: text('id').primaryKey(),
    // Idempotency key from the vendor.
    eventId: text('event_id').notNull(),
    eventType: text('event_type').notNull(),
    payload: text('payload', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    signatureValid: integer('signature_valid', { mode: 'boolean' }).notNull(),
    receivedAt: integer('received_at', { mode: 'timestamp_ms' }).notNull(),
    occurredAt: integer('occurred_at', { mode: 'timestamp_ms' }).notNull(),
    processingStatus: text('processing_status', { enum: PROCESSING_STATUSES })
      .notNull()
      .default('pending'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    processedAt: integer('processed_at', { mode: 'timestamp_ms' }),
  },
  (t) => [
    uniqueIndex('webhook_events_event_id_unique').on(t.eventId),
    index('webhook_events_status_idx').on(t.processingStatus),
  ],
);

export const appointmentLinks = sqliteTable(
  'appointment_links',
  {
    id: text('id').primaryKey(),
    externalApptId: text('external_appt_id').notNull(),
    sessionId: text('session_id').references(() => therapySessions.id),
    state: text('state', { enum: LINK_STATES }).notNull(),
    // Ordering is by event time, never arrival time (ARD §6).
    lastEventOccurredAt: integer('last_event_occurred_at', { mode: 'timestamp_ms' }).notNull(),
    snapshot: text('snapshot', { mode: 'json' }).$type<Record<string, unknown>>(),
    resolvedBy: text('resolved_by').references(() => users.id),
    resolvedAt: integer('resolved_at', { mode: 'timestamp_ms' }),
    resolutionNote: text('resolution_note'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [
    uniqueIndex('appointment_links_external_appt_id_unique').on(t.externalApptId),
    index('appointment_links_state_idx').on(t.state),
  ],
);

/**
 * Raw DDL. Drizzle's SQLite builder has no CHECK-constraint API, and enums that
 * exist only in TypeScript are not constraints (ARD D2). This is the schema of
 * record; `src/db/client.ts` applies it.
 */
export const DDL = `
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  email         TEXT NOT NULL COLLATE NOCASE,
  role          TEXT NOT NULL CHECK (${checkIn('role', ROLES)}),
  password_hash TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique ON users (email COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS therapy_sessions (
  id               TEXT PRIMARY KEY,
  host_email       TEXT COLLATE NOCASE,
  scheduled_at     INTEGER NOT NULL,
  duration_minutes INTEGER NOT NULL CHECK (duration_minutes > 0),
  patient_initials TEXT NOT NULL,
  service_type     TEXT NOT NULL,
  external_appt_id TEXT,
  status           TEXT NOT NULL DEFAULT 'scheduled' CHECK (${checkIn('status', SESSION_STATUSES)}),
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS therapy_sessions_external_appt_id_unique
  ON therapy_sessions (external_appt_id) WHERE external_appt_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS therapy_sessions_host_email_idx ON therapy_sessions (host_email);
CREATE INDEX IF NOT EXISTS therapy_sessions_scheduled_at_idx ON therapy_sessions (scheduled_at);

CREATE TABLE IF NOT EXISTS notes (
  id           TEXT PRIMARY KEY,
  session_id   TEXT NOT NULL REFERENCES therapy_sessions(id),
  status       TEXT NOT NULL CHECK (${checkIn('status', NOTE_STATUSES)}),
  content      TEXT NOT NULL,
  version      INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at   INTEGER NOT NULL,
  finalized_at INTEGER,
  finalized_by TEXT REFERENCES users(id),
  CHECK ((status = 'finalized') = (finalized_at IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS notes_session_id_unique ON notes (session_id);

CREATE TABLE IF NOT EXISTS auth_sessions (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id),
  token_hash   TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  revoked_at   INTEGER,
  ip           TEXT,
  user_agent   TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS auth_sessions_token_hash_unique ON auth_sessions (token_hash);

CREATE TABLE IF NOT EXISTS note_revisions (
  id         TEXT PRIMARY KEY,
  note_id    TEXT NOT NULL REFERENCES notes(id),
  version    INTEGER NOT NULL,
  content    TEXT NOT NULL,
  author_id  TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS note_revisions_note_id_idx ON note_revisions (note_id);

CREATE TABLE IF NOT EXISTS note_addenda (
  id         TEXT PRIMARY KEY,
  note_id    TEXT NOT NULL REFERENCES notes(id),
  content    TEXT NOT NULL,
  author_id  TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS note_addenda_note_id_idx ON note_addenda (note_id);

CREATE TABLE IF NOT EXISTS audit_events (
  id            TEXT PRIMARY KEY,
  actor_id      TEXT,
  actor_role    TEXT,
  action        TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id   TEXT,
  metadata      TEXT,
  ip            TEXT,
  user_agent    TEXT,
  occurred_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_events_resource_idx ON audit_events (resource_type, resource_id);
CREATE INDEX IF NOT EXISTS audit_events_occurred_at_idx ON audit_events (occurred_at);
CREATE INDEX IF NOT EXISTS audit_events_actor_idx ON audit_events (actor_id);

CREATE TABLE IF NOT EXISTS webhook_events (
  id                TEXT PRIMARY KEY,
  event_id          TEXT NOT NULL,
  event_type        TEXT NOT NULL,
  payload           TEXT NOT NULL,
  signature_valid   INTEGER NOT NULL,
  received_at       INTEGER NOT NULL,
  occurred_at       INTEGER NOT NULL,
  processing_status TEXT NOT NULL DEFAULT 'pending'
                    CHECK (${checkIn('processing_status', PROCESSING_STATUSES)}),
  attempts          INTEGER NOT NULL DEFAULT 0,
  last_error        TEXT,
  processed_at      INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS webhook_events_event_id_unique ON webhook_events (event_id);
CREATE INDEX IF NOT EXISTS webhook_events_status_idx ON webhook_events (processing_status);

CREATE TABLE IF NOT EXISTS appointment_links (
  id                     TEXT PRIMARY KEY,
  external_appt_id       TEXT NOT NULL,
  session_id             TEXT REFERENCES therapy_sessions(id),
  state                  TEXT NOT NULL CHECK (${checkIn('state', LINK_STATES)}),
  last_event_occurred_at INTEGER NOT NULL,
  snapshot               TEXT,
  resolved_by            TEXT REFERENCES users(id),
  resolved_at            INTEGER,
  resolution_note        TEXT,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS appointment_links_external_appt_id_unique
  ON appointment_links (external_appt_id);
CREATE INDEX IF NOT EXISTS appointment_links_state_idx ON appointment_links (state);
`;

/**
 * Append-only and immutability enforcement (ARD D5, D6). Kept separate from the
 * table DDL because the seed script drops these to rebuild and then reinstates
 * them — the guards protect the running application, not the seeding of it.
 *
 * The repository layer already exposes no update/delete path for these tables.
 * These triggers make that structural rather than a convention the next person
 * can quietly break.
 */
export const TRIGGER_NAMES = [
  'audit_events_no_update',
  'audit_events_no_delete',
  'note_addenda_no_update',
  'note_addenda_no_delete',
  'notes_finalized_content_immutable',
] as const;

export const TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS audit_events_no_update
BEFORE UPDATE ON audit_events
BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;

CREATE TRIGGER IF NOT EXISTS audit_events_no_delete
BEFORE DELETE ON audit_events
BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;

CREATE TRIGGER IF NOT EXISTS note_addenda_no_update
BEFORE UPDATE ON note_addenda
BEGIN SELECT RAISE(ABORT, 'note_addenda is append-only'); END;

CREATE TRIGGER IF NOT EXISTS note_addenda_no_delete
BEFORE DELETE ON note_addenda
BEGIN SELECT RAISE(ABORT, 'note_addenda is append-only'); END;

-- A finalized note is the clinical record the practice stands behind (ARD D5).
-- Immutability is enforced in the service layer and again here.
CREATE TRIGGER IF NOT EXISTS notes_finalized_content_immutable
BEFORE UPDATE ON notes
WHEN old.status = 'finalized' AND (new.content <> old.content OR new.status <> old.status)
BEGIN SELECT RAISE(ABORT, 'finalized notes are immutable; use an addendum'); END;
`;
