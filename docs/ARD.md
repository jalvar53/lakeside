# Architecture & Requirements Document

**Project:** Lakeside Behavioral Health — Session Review Console
**Context:** MMHC work test, Senior Full-Stack Engineer. 6–8 hour time box.
**Status:** Approved, pre-implementation.

---

## 1. What is being graded

The brief states outright that it contains more work than fits in the time box, and that *"what you prioritize is part of the test."* Four sentences carry most of the scoring weight:

| Brief says | Implication for this build |
|---|---|
| "What you prioritize is part of the test." | The cut-list and `NOTES.md` are graded artifacts, not afterthoughts. |
| "Access, traceability, and how the system handles data everywhere it flows… a large part of what we are evaluating." | RBAC + append-only audit + PHI minimization are the core deliverable. The CRUD is table stakes. |
| "Treat this the way you would treat a production webhook from a third-party scheduling vendor." | Signature verification, idempotency, out-of-order tolerance, fast-ACK, dead-letter, manual retry. |
| "Someone at the practice should be able to deal with the ones that don't [match]." | A reconciliation UI is explicitly required, not optional polish. |
| "A clinician on a phone… a slow connection, a failed save." | The save path will be attacked. Autosave, local recovery, and 409 conflict handling are required. |

**Thesis:** the median submission is a competent CRUD board. Differentiation comes from traceability, webhook failure modes, and honest scoping.

---

## 2. Decisions

### D1 — Next.js 15 App Router monolith, single process
**Decision.** TypeScript strict throughout. Route handlers under `/api` → **service layer** → **repository layer**. Zod validation at every boundary. Node runtime (not Edge) for all handlers.

**Why.** The brief permits Next.js explicitly. A two-process split costs ~45–60 min of setup, CORS, and cross-port cookie work — roughly 12% of the time box, taken directly from features. Backend competence is demonstrated by layering, validation, and failure handling, not by process count.

**Consequence.** Because there is no visibly separate API server, the layering must be strict and the REST surface must be documented (§7). No business logic in route handlers; no DB access outside repositories.

### D2 — SQLite (`better-sqlite3`) + Drizzle ORM, single dialect, no Docker
**Decision.** A local SQLite file at `./data/lakeside.db`, Drizzle for schema and migrations. No container, no external service. `DATABASE_FILE` is overridable; tests get their own throwaway database per suite.

This decision was reversed once during planning. The full reasoning is recorded below because the *shape* of the argument matters more than the outcome, and `NOTES.md` should carry it.

**What Postgres would have bought.** Native `jsonb` for webhook payloads and audit metadata, real enum types, true concurrent writers, row-level security as a second authorization layer, and a production plan that runs straight into RDS with no migration step. The "build it as if it were real" instinct points here, and it is a legitimate reading of the brief.

**What decided it for SQLite.**

1. **The brief grades a clean one-command run.** "Runs entirely locally. No cloud account, no paid service, no external API." SQLite has *zero* external dependency — no daemon, no healthcheck wait, no port conflict, no "is Docker running." The single most damaging outcome in this test is a reviewer whose quickstart fails, and this removes that failure mode entirely rather than mitigating it.
2. **Application-level encryption changes the calculus (D9a).** Once the clinical narrative is AES-256-GCM encrypted *above* the driver, the storage engine's at-rest story is the second layer, not the only one. The strongest objection to SQLite for PHI — "it's just an unprotected file" — is substantially answered by the column encryption we are building regardless of engine. That is what makes this defensible rather than merely convenient.
3. **Test isolation gets cheaper, and tests are also graded.** A fresh in-memory database per suite is trivial and fast; the Postgres equivalent means transactional rollback wrappers or schema-per-worker. Cheaper tests means more tests, and the brief explicitly says happy-path-only is insufficient.
4. **It recovers ~15 minutes** against a budget that §11 shows is already over.

**Honest costs, for `NOTES.md`.**

- **Single writer.** SQLite serializes writes. Correct for one practice's console; would not survive real multi-tenant concurrency. WAL mode plus a busy timeout makes concurrent *readers* fine.
- **The production plan now contains a migration.** Postgres would have gone straight to RDS. SQLite → RDS Postgres is a real step with real risk, and the production plan must say so instead of glossing it.
- **No row-level security, no database-level roles.** All authorization is application-layer. That was already true in this design, but Postgres would have offered defense in depth we are now declining.
- **JSON columns are stored text.** Webhook payload filtering happens in application code, not in the query planner. Fine at fixture scale, wrong at real scale.
- **The database file itself is unencrypted.** Columns outside D9a — `patient_initials`, `host_email`, webhook payloads — sit in plaintext on disk. Locally this is a wash (a Docker Postgres volume is equally unencrypted); the difference is only in the production story. **SQLCipher / `better-sqlite3-multiple-ciphers` was considered and rejected**: it reintroduces a native build step, which is precisely the install friction SQLite was chosen to avoid.

**Rejected: SQLite plus a `docker-compose.yml` "ready for production."** A compose file that was never executed is worse than none. If a reviewer runs it and it fails, that is a genuine defect; if they can tell it was never run, it reads as theater. The Postgres migration path is documented in prose in `NOTES.md`, which is honest, and costs nothing to be wrong about.

**Rejected: supporting both dialects.** Drizzle schemas are dialect-specific (`pgTable` vs `sqliteTable`) — two schema files, two migration sets, and friction on every schema change for the rest of the build. First thing to refuse inside a time box.

**Implementation details that are easy to get wrong and will be gotten right:**

- `PRAGMA foreign_keys = ON` — **off by default in SQLite.** Without it, every FK in §3 is decorative.
- `PRAGMA journal_mode = WAL` + `PRAGMA busy_timeout = 5000` — concurrent readers, no spurious `SQLITE_BUSY`.
- Timestamps as `integer` (`mode: 'timestamp_ms'`), not text. Sorts correctly, no timezone ambiguity.
- Email column declared `COLLATE NOCASE` — the case-insensitive uniqueness Postgres `citext` would have given.
- Enums as `text` with a `CHECK` constraint in the migration, not merely a TypeScript union. Types that only exist at compile time are not constraints.

### D3 — Opaque session token in DB + httpOnly cookie
**Decision.** Login checks a documented password map (hashed at seed time with `argon2`). Success issues a random 256-bit token; the **hash** is stored in `auth_sessions`; the raw token goes to an `httpOnly`, `SameSite=Lax`, `Secure`-in-prod cookie.

**Why.** Not a JWT. In clinical software you must be able to *revoke* a session immediately — on logout, on idle timeout, on suspected compromise. A stateless JWT cannot do that without a denylist, which is a session table wearing a disguise.

**Naming.** Table is `auth_sessions` to avoid collision with therapy sessions. Therapy sessions are `therapy_sessions` in the DB, exposed as `sessions` in the API.

### D4 — Access model: admins are operational, not clinical
**Decision.** See the matrix in §5. The load-bearing rule: **admins get full visibility and zero clinical write access.**

**Why.** Separation of duties. Practice administrators are not licensed clinicians; letting them author or finalize a clinical record is the kind of thing that fails an audit. Full read access is retained because they need it operationally — and every read is logged.

**Assumption (documented in NOTES.md).** The brief says clinicians "move notes through the workflow" but does not say who finalizes. We assume a **licensed-clinician-signs-own-note** practice: clinicians finalize their own notes, supervisors may countersign any note. The alternative model — pre-licensure practice where a supervisor countersignature is *required* before finalization — is equally defensible and would be a config flag, not a redesign. We chose the simpler model because of the time box and noted it rather than silently picking.

### D5 — Finalized notes are immutable; corrections are addenda
**Decision.** No `UPDATE` path to a finalized note's content. Corrections are appended via `note_addenda`, timestamped and attributed.

**Why.** This is how clinical records actually work. Overwriting a signed note destroys the record the practice stands behind. This is the highest-signal-per-minute feature in the build.

### D6 — Append-only audit, including reads
**Decision.** `audit_events` is append-only — the repository layer exposes no update or delete. It records PHI **reads** as well as writes.

**Why.** HIPAA §164.312(b) requires access logging, not just change logging. Recording only mutations is the common half-measure. Audit rows never contain note content — only actor, action, resource identity, and non-PHI metadata.

### D7 — RSC calls services directly; TanStack Query owns mutations
**Decision.** Two clearly separated paths, and the boundary between them is a rule:

- **Server Components** perform auth gating and fetch initial data by **calling the service layer directly, in process**. They must never `fetch()` this application's own REST API.
- **Client Components** use **TanStack Query over REST** for everything interactive: mutations, refetch, retry, optimistic updates. Initial data is handed down from the RSC as `initialData`, so the first paint costs no round trip.
- React local state for UI only. No Redux/Zustand.

**Why the RSC rule matters.** A Server Component that fetches its own API pays an entire extra HTTP hop inside the same process, forces manual cookie/header forwarding to re-authenticate a request that is already authenticated, and serialises data to JSON only to immediately parse it back. It also splits authorization across two places. Calling `getBoard(db, user)` directly is one function call, keeps the audit write on the same transaction path, and keeps authorization in the service layer where §5 says it lives.

**Why TanStack Query for the interactive half.** Retry with backoff, stale-while-revalidate, deduplication, and optimistic updates with automatic rollback are exactly the "slow connection / failed save" behaviours the brief asks for. Hand-rolling them costs hours and gets the edge cases wrong.

**Consequence.** Services are called from two contexts — RSC and route handler — so they take `(db, user, ...)` explicitly rather than reaching for request-scoped globals. That is also what makes them directly testable without an HTTP layer, which is why the suites in §9 exercise services rather than routes.

### D8 — Tailwind v4 + a minimal shadcn/ui subset
**Decision.** Tailwind v4; copy in ~6 shadcn primitives (button, input, textarea, select, dialog, badge) plus `sonner` for toasts.

**Why.** Accessible Radix-backed dialogs and selects for ~20 minutes of setup, with no runtime dependency added.

### D9a — Application-level encryption of clinical narrative at rest
**Decision.** `notes.content`, `note_revisions.content`, and `note_addenda.content` are encrypted with **AES-256-GCM** at the repository boundary. *(All three — `note_revisions` holds full content snapshots and is exactly as sensitive as the live note. Encrypting the live row and leaving the history table in plaintext would be the obvious way to get this wrong.)* Applied — one encrypt point, one decrypt point, no layer above the repository handles ciphertext. Stored as `{ciphertext, iv, authTag, keyVersion}`. Key from env locally; KMS-derived in production. Node's built-in `crypto`, no new dependency.

**Why not just rely on volume encryption.** The layers defend against different things, and only one of them is the common answer:

| Layer | Defends against | Does not defend against |
|---|---|---|
| Volume / disk (EBS, RDS + KMS) | stolen disk, bad media disposal | compromised app, stolen DB credential, leaked backup, over-broad DBA access |
| Database TDE | as above | as above |
| **Application-level column encryption** | credential theft, backup leakage, DBA access, accidental `pg_dump` | a fully compromised application process |

"RDS is encrypted with KMS" covers only the first row and does nothing once someone holds the connection string. Encrypting the clinical narrative above the driver is the control that survives a credential leak.

**Regulatory framing.** Encryption at rest is **addressable**, not required, under §164.312(a)(2)(iv) — assess, implement if reasonable and appropriate, otherwise document why and substitute an equivalent safeguard. For a system like this, "not reasonable and appropriate" is indefensible in practice. The stronger argument is the **breach-notification safe harbor**: PHI encrypted to NIST SP 800-111 is "unusable, unreadable, or indecipherable" under §164.402, so its breach is not a reportable breach. Encrypted DB stolen → no notification. Unencrypted → every patient notified, HHS within 60 days, and media if 500+. (A January 2025 NPRM proposed making encryption *required* rather than addressable, alongside mandatory MFA and annual penetration testing — status to be verified before citing as settled.)

**`keyVersion` exists although we never rotate.** It is the seam rotation would use; its presence records that rotation was designed for rather than overlooked.

**Crypto-shredding.** Under envelope encryption, destroying a record's key *is* secure disposal. This resolves the tension between a deletion obligation and append-only integrity without ever issuing a `DELETE`.

**Deliberate exclusion: `patient_initials` stays plaintext.** The board sorts, filters, and displays it. Encrypting it costs the entire list view and buys little — it is the weakest identifier we hold. Tiering by sensitivity and stating the reasoning is the defensible position; encrypting reflexively is not.

**Also plaintext, consistently: `webhook_events.payload`.** The stored vendor payload contains `patientInitials` and `clinicianEmail`. It stays readable because the admin reconciliation inbox must display it to be usable, and because encrypting it while leaving `patient_initials` plaintext elsewhere would be incoherent. Noted rather than overlooked.

**Precision point for NOTES.md.** Storing only initials is **minimization, not de-identification**. Initials + session date + provider identity remains PHI under §164.514. We must not claim otherwise; overclaiming de-identification is a common and costly error.

### D9 — No PHI in URLs, page titles, logs, or error reports
**Decision.** Opaque UUIDs only in paths. Patient initials never appear in a query string, `document.title`, server log line, or thrown error message. Search-by-initials submits via request body, not query params.

**Why.** URLs leak into browser history, proxy logs, referrer headers, and crash reporters. Initials are low-severity PHI, but the discipline is the point and it costs nothing to get right from the start.

---

## 3. Data model

Fixture field names and types are **contractual** and are preserved verbatim on import. All other tables are strictly additive.

```
-- Imported from fixtures/ (contractual)
users                id · name · email (unique) · role[clinician|supervisor|admin]
                     + password_hash · created_at

therapy_sessions     id · host_email (null) · scheduled_at · duration_minutes
                     · patient_initials · service_type · external_appt_id (null, unique)
                     + status[scheduled|completed|cancelled|cancellation_blocked]
                     + created_at · updated_at

notes                id · session_id (unique fk) · status[draft|ready|finalized]
                     · content · updated_at
                     + version (int, default 1) · finalized_at · finalized_by

-- Additive
auth_sessions        id · user_id · token_hash · created_at · expires_at
                     · last_seen_at · revoked_at · ip · user_agent

note_revisions       id · note_id · version · content · author_id · created_at

note_addenda         id · note_id · content · author_id · created_at        [append-only]

audit_events         id · actor_id · actor_role · action · resource_type
                     · resource_id · metadata(json text) · ip · user_agent
                     · occurred_at                                          [append-only]

webhook_events       id · event_id (unique) · event_type · payload(json text)
                     · signature_valid · received_at · occurred_at
                     · processing_status[pending|processed|failed|duplicate|discarded]
                     · attempts · last_error · processed_at

appointment_links    id · external_appt_id (unique) · session_id (null)
                     · state[matched|needs_review|unmatched|dismissed|cancel_blocked]
                     · proposed_session_id (null) · last_event_occurred_at
                     · resolved_by · resolved_at · resolution_note
```

**SQLite typing conventions (D2).** Timestamps are `integer` epoch-milliseconds via Drizzle `mode: 'timestamp_ms'`. JSON columns are `text` with `mode: 'json'`. Enum-typed columns are `text` with both a Drizzle enum (compile-time) and a `CHECK` constraint (runtime) — the TypeScript union alone is not a constraint. `users.email` is `COLLATE NOCASE`. Encrypted columns (D9a) store a JSON envelope `{ciphertext, iv, authTag, keyVersion}` as text.

**Note on `host_email` as a join key.** The fixture links sessions to clinicians by email rather than by user id. We preserve that because the field is contractual, and resolve to a user at query time. This is a design smell worth naming: emails change, and a rename would silently orphan sessions. In production this would be a `host_user_id` FK with email as a display attribute. Recorded in `NOTES.md`.

**Null handling.** `host_email` may be null → session is **Unassigned**, visible to supervisors and admins only, with an "Assign clinician" action. `external_appt_id` may be null → session exists without a scheduling-system counterpart, which is a legitimate state (walk-in, manually created) and must not be treated as an error.

---

## 4. Note state machine

```
        ┌──────────────── return for revision (reason required) ───────┐
        ↓                                                              │
     draft ──── submit ────→ ready ──── finalize ────→ finalized ──────┘ ✗
                                                           │
                                                           └─→ addendum (append-only, unlimited)
```

- `draft → finalized` directly is **rejected**. Every note passes through `ready`.
- `finalized → *` is **rejected**. Terminal state.
- `ready → draft` requires a non-empty reason, stored in the audit event.
- Every transition writes an `audit_event`; every content save writes a `note_revision`.

---

## 5. Access control matrix

| Capability | clinician | supervisor | admin |
|---|:---:|:---:|:---:|
| See sessions | own only | all | all |
| See unassigned sessions | — | ✓ | ✓ |
| Assign clinician to session | — | ✓ | ✓ |
| Read note content | own | all | all |
| Edit note content (non-finalized) | own | all | **✗** |
| `draft → ready` | own | all | **✗** |
| `ready → finalized` | own | all | **✗** |
| `ready → draft` (w/ reason) | own | all | **✗** |
| Add addendum to finalized | own | all | **✗** |
| Note history panel | own notes | all | all |
| Appointment reconciliation inbox | — | — | ✓ |
| Retry failed webhook event | — | — | ✓ |
| Global audit log viewer | — | ✓ | ✓ |

**Enforcement rules.**
- Authorization lives in the **service layer**, not in route handlers and never in the client. The UI hides what a role cannot do; the server independently rejects it.
- Cross-tenant denial returns **404, not 403** — a 403 confirms the record exists, which is itself an information leak.
- Every denied attempt writes an `audit_event` with action `access.denied`.

---

## 6. Webhook contract

### Endpoint
`POST /api/webhooks/scheduling`

### Headers
```
X-Lakeside-Event-Id:   evt_01J8...            idempotency key
X-Lakeside-Timestamp:  1753718400             unix seconds
X-Lakeside-Signature:  v1=<hex hmac_sha256(secret, `${timestamp}.${rawBody}`)>
```
Signature computed over the **raw body** before JSON parsing. Timestamp tolerance ±5 minutes → replay protection. Comparison is constant-time.

### Payload
```jsonc
{
  "eventId":   "evt_01J8XYZ",
  "eventType": "appointment.created" | "appointment.updated" | "appointment.cancelled",
  "occurredAt": "2026-07-28T14:03:00.000Z",
  "version":   "1",
  "data": {
    "externalApptId":  "appt_9182",
    "status":          "scheduled" | "rescheduled" | "cancelled",
    "startsAt":        "2026-07-29T15:00:00.000Z",
    "durationMinutes": 50,
    "clinicianEmail":  "r.okafor@lakesidebh.example",
    "patientInitials": "J.D.",
    "serviceType":     "individual_therapy",
    "locationType":    "telehealth" | "in_person"
  }
}
```

### Processing pipeline
1. **Verify signature and timestamp.** Fail → `401`, no persistence beyond a rejected-delivery audit event.
2. **Validate schema (Zod).** Fail → `400` with a machine-readable error. A 400 tells the vendor *do not retry* — the payload will never become valid.
3. **Persist raw event** to `webhook_events`. Unique constraint on `event_id`.
   - Conflict → `200 {"status":"duplicate"}`, **zero side effects**. Vendors retry aggressively; a duplicate is normal traffic, not an error.
4. **ACK `202` immediately.** Processing happens asynchronously off the request path.
5. **Process:**
   - **Ordering.** Compare `occurredAt` against `appointment_links.last_event_occurred_at`. Older → mark `discarded`, apply nothing. Last-write-wins by *event time*, never arrival time.
   - **Match** `externalApptId` → `therapy_sessions.external_appt_id`. Hit → apply changes, state `matched`.
   - **Fuzzy match** on miss: same clinician email + `startsAt` within ±30 min + identical `patientInitials` → state `needs_review` with `proposed_session_id`. Proposed, never auto-applied.
   - **No candidate** → state `unmatched`, surfaced in the admin inbox.
   - **Cancellation guard.** `appointment.cancelled` on a session whose note is **finalized** does *not* cancel it. State → `cancel_blocked`, flagged for human review. You cannot erase a session that already produced a clinical record.
   - **Failure** → `processing_status = failed`, error recorded, attempt counter incremented. Poison events never block the queue; admin can retry manually.

### Status code semantics
| Code | Meaning | Vendor should |
|---|---|---|
| `202` | Accepted, queued | stop |
| `200` | Duplicate, already seen | stop |
| `400` | Malformed / schema violation | **not** retry |
| `401` | Bad or stale signature | **not** retry |
| `5xx` | Genuine infrastructure failure | retry with backoff |

### Demonstration script
`npm run webhook:demo` posts a scripted scenario that exercises **every branch above in order**: create → update (reschedule) → exact replay → out-of-order stale update → unmatched appointment → fuzzy-match candidate → cancel-with-finalized-note → malformed payload → bad signature. Each step prints the response and the resulting console state. The script is a deliverable in its own right.

### Production note
The in-process async queue is a deliberate stand-in. In production this is API Gateway → Lambda (verify + enqueue) → SQS with a dead-letter queue → consumer. Documented as such in `NOTES.md`; the code boundary is drawn so the swap is a repository change, not a rewrite.

---

## 7. API surface

```
POST   /api/auth/login                      { email, password }
POST   /api/auth/logout
GET    /api/auth/me

GET    /api/sessions                        ?status&from&to&clinician   (role-scoped)
POST   /api/sessions/search                 { q }        body, not query — PHI stays out of URLs
GET    /api/sessions/:id
PATCH  /api/sessions/:id                    { hostEmail }               supervisor/admin

GET    /api/notes/:id
PUT    /api/notes/:id                       { content, version } → 409 on version mismatch
POST   /api/notes/:id/transition            { to, reason? }
POST   /api/notes/:id/addenda               { content }                 finalized only
GET    /api/notes/:id/history

GET    /api/admin/appointments              ?state
POST   /api/admin/appointments/:id/link     { sessionId }
POST   /api/admin/appointments/:id/create-session
POST   /api/admin/appointments/:id/dismiss  { reason }
POST   /api/admin/webhook-events/:id/retry

GET    /api/audit                           ?actor&action&from&to       supervisor/admin

POST   /api/webhooks/scheduling
```

---

## 8. Frontend

### Information architecture
| Route | Purpose | Roles |
|---|---|---|
| `/login` | Credential entry | all |
| `/sessions` | Session board — role-aware | all |
| `/sessions/:id` | Note view — editor, status, history, addenda | all |
| `/admin/appointments` | Appointment reconciliation inbox | admin |
| `/audit` | Audit log viewer | supervisor, admin |

**Session board by role.**
- **Clinician** — own sessions, default filter *needs attention* (`draft` + `ready`), grouped by date. Mobile-first card list.
- **Supervisor** — all sessions, filter by clinician, plus an *Awaiting review* queue (`status = ready`).
- **Admin** — all sessions, plus Unassigned bucket and entry points to the appointment inbox and audit log.

### Non-negotiable UX behaviors
These map one-to-one onto the brief's "real use" sentence.

1. **Autosave**, debounced ~1.5s, plus explicit Save. Live status in an `aria-live` region: `Saving… / Saved 14:02 / Failed — Retry`.
2. **A failed save never loses typing.** Draft content is persisted locally per `noteId + userId`; on return, a recovery banner offers restore or discard. Retry uses exponential backoff. This is the single most likely thing a reviewer will test.
3. **Optimistic concurrency.** Every `PUT` carries the note's `version`. Mismatch → `409` → conflict UI naming who changed it and when, with keep-mine / take-theirs.
4. **Slow connection.** Skeletons sized to prevent layout shift; buttons disable with an inline spinner; TanStack Query retry with backoff.
5. **Mobile.** Sticky bottom action bar on the note view; ≥44px tap targets; editor sized so the on-screen keyboard doesn't cover the action bar.
6. **Idle auto-logout at 15 minutes**, with a 60-second warning modal. Revokes the `auth_session` server-side, not just client-side.
7. **Accessibility.** Labelled controls, managed focus on dialog open/close, visible focus rings, status changes announced.

---

## 9. Test plan

**Vitest, integration-first** — highest signal per minute. Tests run against a real Postgres schema in a disposable database, seeded per suite. One Playwright E2E at mobile viewport.

Priority order (this is also the order they get written):

1. **RBAC matrix.** Clinician cannot read or edit another clinician's session or note → **404**, not 403. Admin edit attempt → 403. Supervisor finalize on another's note → 200. Denied attempts write `access.denied` audit rows.
2. **State machine.** `draft → finalized` rejected. Edit after finalize rejected. `ready → draft` without reason rejected. Addendum on non-finalized note rejected.
3. **Concurrency.** Two saves at the same version → the second gets `409` and the first write survives intact.
4. **Webhook.** Bad signature → 401. Stale timestamp → 401. Replayed `eventId` → exactly one side effect. Out-of-order update → older event discarded, newer state preserved. Unknown `externalApptId` → `unmatched` row created. Malformed payload → 400. Cancel against a finalized note → `cancel_blocked`, session **not** cancelled.
5. **Audit immutability.** No code path updates or deletes `audit_events`; finalization emits the expected event; audit rows contain no note content.
6. **Playwright, mobile viewport (390×844).** Login → open note → edit → autosave → finalize → verify immutability.

Explicitly **not** targeting a coverage percentage. The brief asks for tests protecting "the behavior you consider most important" and says happy paths alone are insufficient — every item above is a failure path except #6.

---

## 10. Data protection surface

The brief asks how the system handles data *"everywhere it flows."* This section is the enumeration. **Build** items are in the time budget; **Document** items go to `NOTES.md` § Not done — named specifically, never as "needs more work."

### Build

| # | Control | Basis | Est. |
|---|---|---|---|
| 1 | AES-256-GCM on note + addendum content (D9a) | §164.312(a)(2)(iv), safe harbor | 35m |
| 2 | **Minimum necessary** — session board payload excludes note content; asserted by test | §164.502(b) | 10m |
| 3 | `redact()` helper on the logging path + a test asserting no PHI field escapes to logs | §164.502(b) | 15m |
| 4 | localStorage drafts scoped by user id, purged on logout and on successful save | see risk below | 10m |
| 5 | No hard-delete endpoints anywhere in the API | retention, integrity | free |
| 6 | Login rate limiting (in-memory) | §164.308(a)(5)(ii)(C) | 15m |
| 7 | argon2id password hashing at seed | §164.312(d) | in D3 |
| 8 | Idle auto-logout, server-side revocation | §164.312(a)(2)(iii) | in D3 |
| 9 | Append-only audit incl. reads | §164.312(b) | in D6 |

**Minimum necessary is not only "who can access" — it is "how much."** The board query must not select note content merely because the ORM made it convenient. That is a cheap, testable assertion and exactly the kind of thing that separates a considered implementation from a generic one.

### Integrity framing (§164.312(c)(1))

PHI must not be improperly altered or destroyed. The `version` field, optimistic concurrency, `note_revisions`, and immutable finalized notes **are** that control. `NOTES.md` should present them as such rather than as generic application features.

### Self-inflicted risk — localStorage drafts

The failed-save recovery mechanism (§8.2) writes clinical narrative to `localStorage`: **unencrypted PHI at rest on a potentially shared clinic workstation, introduced by a feature we chose.** Mitigations shipped: key scoped to `noteId + userId`, purged on logout and on successful save, age-capped. The correct fix is a server-side draft endpoint, which does not fit the time box.

This gets its own entry in `NOTES.md`. A risk our own design introduces, found and named by us, is a stronger disclosure than any risk we merely inherited.

### Leak vectors — the full enumeration

URLs, query strings, browser history, referrer headers (→ D9) · server and request logs · stack traces and error messages · third-party error reporters (**none used — deliberate; Sentry would require a BAA**) · analytics and third-party scripts (**none — deliberate**) · database backups and `pg_dump` output · **non-production environments seeded from production data** — among the most common real-world breach causes, and the reason `fixtures/` is synthetic · client caches and service workers · print stylesheets, screenshots, clipboard · outbound email and notifications.

### Retention and disposal

HIPAA requires **6 years** for documentation (§164.316(b)(2)(i)) but sets **no** medical-record retention period — that is state law. New York, where the practice sits, requires approximately **6 years**, with a longer window for records of minors; the exact minor rule should be verified with counsel rather than asserted. Practical consequence: no hard-delete path exists, and disposal is handled by crypto-shredding (D9a).

Audit logs are themselves sensitive — they record which clinician accessed which patient. Append-only, no PHI content, 6-year retention, and in production shipped to a separate write-once account.

### Business Associate Agreements

Required with AWS, the scheduling vendor, and — from the scenario itself — **the upstream system that "drafts progress notes."** That vendor processes PHI and needs a BAA like any other. Any error-reporting or analytics SaaS would need one too, which is the concrete reason we ship none.

### Not built — documented honestly

No volume-level encryption of the SQLite file · key in env, not KMS; no rotation performed · no MFA · no break-glass / emergency access procedure (§164.312(a)(2)(ii)) · no automated log review (§164.308(a)(1)(ii)(D)) · no backup or restore testing (§164.308(a)(7)) · single shared webhook secret · no retention or disposal automation.

*(No app↔DB transport control is listed because SQLite is in-process — there is no hop. In the RDS target it becomes `sslmode=verify-full`.)*

---

## 11. Time budget and cut-list

Eight hours, hard stop. Time is logged as we go and reported honestly at submission.

| Window | Work |
|---|---|
| Window | Work |
|---|---|
| 0:00 – 0:35 | Scaffold: Next 15, TS strict, Tailwind, SQLite + Drizzle schema/migrations/pragmas, **crypto module (D9a) at the repository boundary from the start**, author `fixtures/`, seed command |
| 0:35 – 1:20 | Auth: password map, argon2id at seed, `auth_sessions`, cookie, middleware, role guards, login page, idle logout, **login rate limiting** |
| 1:20 – 2:30 | Domain + API: role-scoped session list (**minimum-necessary payload**), note read/update with versioning, state machine, addenda, audit writer, revisions, **`redact()` on the log path** |
| 2:30 – 3:50 | Webhook: signature, idempotency, async processing, exact matching, cancel guard, unmatched queue, demo script |
| 3:50 – 5:20 | Frontend: session board (responsive) + note view (autosave, **scoped/purged local drafts**, conflict, history, addenda) |
| 5:20 – 6:00 | Admin: appointment inbox + audit log viewer |
| 6:00 – 7:05 | Tests: Vitest suites 1–5 + data-protection assertions (2, 3); Playwright if the checkpoint says go |
| 7:05 – 8:00 | `README.md`, `NOTES.md`, 4 screenshots, clean-run verification from a fresh clone |

**Budget arithmetic, stated honestly.** §10 added roughly 85 minutes to a plan that already summed to exactly 8:00. Resolution, in order applied: encryption is built into the repository boundary during the scaffold, where it costs ~35 min rather than the ~60 a retrofit would; **fuzzy appointment matching was cut at plan time** (−20 min) rather than pretended into the schedule; the SQLite decision (D2) removed Docker orchestration from the scaffold (−15 min); and **Playwright is a 6:00 checkpoint decision**. The plan now closes with roughly 10 minutes of slack — which is to say, none.

**Checkpoint at 6:00.** Explicit go/no-go, not a vibe. Ahead or on time → Playwright runs. Behind → Playwright is cut and the audit viewer drops to API-only. The final 55 minutes of documentation, screenshots, and clean-run verification is never the block that gets cut; a smaller system that runs beats a larger one whose quickstart fails.

---

### What actually happened

Recorded after the fact, because a decision record that only contains predictions is not much of a record.

**Actual elapsed: ~1h30m against an 8h budget.** The budget did not bind. Every committed item shipped, including all four stretch goals — the 6:00 checkpoint never had to make a call, and Playwright ran.

The plan was still worth making. It produced the cut-list, the access matrix, and the webhook contract before a line of code existed, and the build followed it closely enough that the deviations are countable:

1. **`needs_review` removed from the schema entirely.** With fuzzy matching cut, the state was unreachable, and a dead enum value is worse than an honest gap.
2. **`pool: 'forks'` for Vitest.** better-sqlite3 is a native addon; worker-*thread* teardown segfaulted after every test had already passed.
3. **D7 corrected mid-build** — Server Components call services directly rather than fetching this app's own API. The original wording did not say so, and the distinction matters.

Fuzzy matching stays cut on merit rather than being restored because time allowed; the reasoning is in `NOTES.md`. The remaining time went to verification rather than scope: driving the running application found four defects that the type checker, the build, and 90 passing tests all missed.

**Cut-list, in strict order.** Each item cut gets a specific, named entry in `NOTES.md` § "Not done / what would break" — never a vague one.

1. ~~Fuzzy appointment matching~~ — **cut at plan time.** Exact-match only; near-misses land in `unmatched` and the admin links them by hand. The reconciliation workflow is unaffected; only its convenience is.
2. Playwright mobile E2E — 6:00 checkpoint decision. Integration tests cover more failure modes per minute.
3. Audit log viewer UI — data still captured and queryable via `GET /api/audit`.
4. Addenda on finalized notes — last to go; highest clinical signal per minute in the build.

The final hour is **not** negotiable. A working system with excellent docs beats a larger system with a broken quickstart, and the brief says so directly.

---

## 12. Assumptions to carry into NOTES.md

Every one of these is a place the brief was silent and we chose:

1. **Finalization authority.** Clinicians finalize their own notes; supervisors may countersign any. The pre-licensure model (supervisor countersignature *required*) is equally defensible; chosen for time-box reasons and flagged rather than hidden.
2. **Admins hold no clinical write access.** Separation of duties. Full read retained, every read audited.
3. **One note per session.** The fixture implies it (`notes.sessionId`); enforced with a unique constraint.
4. **`hostEmail` is the clinician link.** Contractual, but a production system would use a stable `host_user_id`.
5. **Sessions may exist with no appointment**, and appointments may exist with no session. Neither is an error state.
6. **Patient identity is initials only.** No patient entity is invented — PHI minimization by design, not omission.
7. **Cancellation cannot destroy a clinical record.** Cancelling an appointment whose note is finalized flags for review instead of applying.
8. **No external service is assumed** — SQLite file, no Docker, no daemon (D2). The full Postgres-vs-SQLite argument, including what we gave up, is reproduced in `NOTES.md` rather than reduced to "we chose SQLite."
9. **The webhook secret and the D9a encryption key are documented development constants** in `.env.example`, committed deliberately so the quickstart stays a single command. Both are clearly labelled as development-only; production derives the encryption key from KMS and stores the webhook secret in Secrets Manager with rotation. Generating them at setup time would be more correct and would add a step to the quickstart the brief is grading — the trade is stated rather than hidden.

---

## 13. Production plan — seed material

For the ≤300-word `NOTES.md` § 4. Drafted here so the final write-up is compression, not invention.

**Word budget is the binding constraint.** This section is deliberately longer than the deliverable. At write-up time it compresses to roughly: deployment topology (~90 words), IaC (~35), HIPAA controls (~120), gaps (~40). Anything that cannot survive that cut stays here in the ARD and is referenced, not reproduced. The 300-word limit is itself a prioritization test — going over would be the same failure as going over eight hours.

**AWS.** Next.js on ECS Fargate behind an ALB in private subnets, ≥2 AZs. RDS Postgres Multi-AZ, encrypted at rest with a customer-managed KMS key, automated backups + PITR, no public accessibility. Secrets (DB creds, webhook signing secret, session key) in Secrets Manager with rotation. Webhook path split off: API Gateway → Lambda for signature verification and enqueue → SQS with a DLQ → ECS consumer, so vendor bursts and poison events never touch the web tier. CloudFront in front for TLS termination and static assets. Images built in CI, scanned, deployed via CodeDeploy blue/green.

**Infrastructure as code.** All of the above defined in **Terraform**, with nothing created by hand. The argument for it here is compliance, not convenience: console changes cannot be evidenced. An auditor asking who opened a security group, when, and who approved it gets a shrug from ClickOps and a pull request from IaC — which is most of the change-control and system-activity-review expectation under §164.308(a)(1)(ii)(D) satisfied as a side effect.

Specifics worth stating:

- **Remote state in S3, KMS-encrypted, with DynamoDB locking.** State files contain resource attributes including generated credentials — **Terraform state is itself sensitive** and gets the same access controls as the data it describes. This is the detail most commonly missed.
- **Separate state and separate AWS accounts per environment.** No shared workspace touching production.
- **Modules by concern** — network, data, compute, observability, identity — so the security-relevant surface is reviewable in isolation.
- **Policy-as-code in CI**: `tfsec` / `checkov` / AWS Config rules failing the build on an unencrypted volume, a public bucket, an open security group, or an RDS instance without backups. This is the piece that converts "we use Terraform" into a genuine HIPAA control — misconfiguration is caught before the resource exists rather than in an annual review.
- `plan` on every PR, `apply` on merge, with a required human approval gate for production.
- Scheduled **drift detection**, because IaC only tells the truth if nothing edits around it.

**Boundaries, stated honestly.** Terraform does not cover continuous compliance monitoring (AWS Config + Security Hub), and it does not cover the paper obligations at all — BAAs, workforce training, risk analysis, and the incident response runbook are process, not HCL.

**Not shipped in this repository, deliberately.** No Terraform is committed. HCL that has never been planned against a real account is unverifiable and would be indistinguishable from decoration — the same reason no `docker-compose.yml` ships (D2). The design above is described in `NOTES.md` instead, where being explicit about not having built it costs nothing and claims nothing false.

**HIPAA, once the data is real.** A signed BAA with AWS, and use restricted to HIPAA-eligible services. Encryption in transit (TLS 1.2+ everywhere, including inside the VPC) and at rest (KMS). CloudTrail + VPC Flow Logs + application audit events shipped to a separate, write-once account with ≥6-year retention per §164.316(b)(2). Least-privilege IAM, no long-lived keys, MFA on all human access, break-glass roles alarmed. Automatic session termination (§164.312(a)(2)(iii)) — already built. PHI excluded from all logs, metrics, traces, and error reports; log scrubbing enforced in CI, not by convention. Backup restore tested on a schedule. Formal risk analysis, workforce training, incident response runbook with 60-day breach notification, and BAAs with every downstream subprocessor including the scheduling vendor.

**The migration this plan contains.** Local storage is SQLite (D2), so production is not a redeploy — it is a database migration to RDS Postgres. Schema translation is mechanical (Drizzle dialect swap, `integer` timestamps → `timestamptz`, JSON text → `jsonb`, `CHECK` constraints → native enums), but it is real work with real risk and the plan says so rather than implying the local store is production-shaped. The application-level encryption envelope (D9a) crosses unchanged, which is the point of putting it above the driver.

**What is missing today, honestly.** No volume encryption of the SQLite file, key in env rather than KMS, no key rotation performed, no MFA, no break-glass procedure, no automated log review, no backup or restore testing, a single shared webhook secret, no retention or disposal automation, and no infrastructure code — the deployment above is a design, not something that has been stood up.
