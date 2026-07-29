# Lakeside Behavioral Health — Session Review Console

A review console for a therapy practice: clinicians find their sessions, edit and finalize progress notes, supervisors and administrators oversee the board, and a scheduling vendor pushes appointment events over a signed webhook.

Built as a work test. See [`NOTES.md`](NOTES.md) for architecture decisions, assumptions, what is not done, and the production plan; [`docs/ARD.md`](docs/ARD.md) is the full decision record written before implementation.

---

## Quickstart

Requires **Node 20.11+** (developed on 24). No database server, no Docker, no cloud account.

**One command to install, seed, and run:**

```bash
npm run quickstart
```

Then open **http://localhost:3000**. It installs dependencies, creates `.env` from `.env.example`, seeds the database from `fixtures/`, and starts the app.

**One command to test:**

```bash
npm test
```

If you prefer the steps separately, `npm run setup` installs and seeds, and `npm run dev` starts the app.

To re-seed at any point — safe to run while the app is running:

```bash
npm run db:reset
```

## Seeded credentials

Password for **every** seeded user:

```
lakeside2026
```

| Email | Role | What they see |
|---|---|---|
| `r.okafor@lakesidebh.example` | clinician | Own sessions only. 3 drafts, 1 ready, several finalized. |
| `d.whitfield@lakesidebh.example` | clinician | Own sessions only. Useful for testing cross-clinician denial. |
| `p.raman@lakesidebh.example` | clinician | Own sessions only. |
| `m.bellamy@lakesidebh.example` | clinician | Own sessions only. |
| `s.nardelli@lakesidebh.example` | clinician | Own sessions only. |
| `h.vasquez@lakesidebh.example` | supervisor | Whole practice, plus the audit log. Can countersign any note. |
| `t.lindqvist@lakesidebh.example` | supervisor | Whole practice. |
| `g.amadi@lakesidebh.example` | admin | Whole practice, appointment inbox, audit log. **No clinical write access.** |

This is a documented password map, as the brief permits — not an identity provider. Passwords are hashed with scrypt at seed time; the plaintext exists only in this README and `src/db/seed.ts`.

## The webhook demo

With the app running, in a second terminal:

```bash
npm run webhook:demo
```

This posts a scripted scenario to `POST /api/webhooks/scheduling` covering every branch of the receiver, printing the expected and actual outcome for each:

1. **Reschedule a known appointment** → `202 matched`
2. **Replay the identical event** → `200 duplicate`, zero side effects
3. **Deliver an older event late** → `202 discarded_stale` — ordering is by event time, not arrival time
4. **Appointment matching no session** → `202 unmatched`, lands in the admin inbox
5. **Cancel a session whose note is finalized** → `202 cancel_blocked` — the vendor cannot retract a signed clinical record
6. **Cancel a session whose note is a draft** → `202 cancelled`
7. **Malformed payload** → `400`, so a well-behaved vendor does not retry forever
8. **Forged signature** → `401`

Afterwards, sign in as `g.amadi@lakesidebh.example` and open **Appointments** to resolve what the script left for a human.

## Screenshots

Committed in [`screenshots/`](screenshots/): session board and note view at desktop and mobile widths, plus the appointment inbox and audit log.

Regenerate them with:

```bash
npm run screenshots
```

## What to look at

If you have ten minutes, these are the parts that carry the design:

| | |
|---|---|
| [`src/domain/notes.ts`](src/domain/notes.ts) | The access model in one file. Admins are operational, not clinical. |
| [`src/server/services/webhooks.ts`](src/server/services/webhooks.ts) | Signature, idempotency, ordering, and the cancel-vs-finalized-note guard. |
| [`src/server/repos.ts`](src/server/repos.ts) | The single encryption boundary, and the board projection that deliberately omits note content. |
| [`src/db/schema.ts`](src/db/schema.ts) | CHECK constraints and the triggers that make append-only structural. |
| [`src/components/NoteView.tsx`](src/components/NoteView.tsx) | Autosave, local recovery, and the 409 conflict panel. |
| [`tests/`](tests/) | 121 tests, almost all of them failure paths. |

## Commands

| Command | Does |
|---|---|
| `npm run quickstart` | Install, seed, and run — the single command |
| `npm run setup` | Install dependencies and seed the database |
| `npm run dev` | Start the app on port 3000 |
| `npm test` | Vitest suites (121 tests) |
| `npm run test:e2e` | Playwright, mobile and desktop |
| `npm run screenshots` | Regenerate the committed screenshots |
| `npm run webhook:demo` | Post the scripted webhook scenario |
| `npm run audit:deliverables` | Check this submission against the brief's contractual requirements |
| `npm run db:reset` | Re-seed from `fixtures/` |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run build` | Production build — **stop `npm run dev` first** (see below) |

> `next build` and `next dev` share the `.next` directory. Running the build while the dev server is up overwrites the chunks it is serving, and the running app then fails with `Cannot find module './###.js'` and no client-side JavaScript. If that happens: stop the server, `rm -rf .next`, and start again.

## Configuration

`.env` is created from `.env.example` during setup. Both files carry **development-only** values, committed deliberately so the quickstart is a single command:

| Variable | Purpose |
|---|---|
| `DATABASE_FILE` | SQLite file. Default `./data/lakeside.db`. |
| `NOTE_ENCRYPTION_KEY` | AES-256-GCM key for clinical narrative at rest. 32 bytes, base64. |
| `WEBHOOK_SIGNING_SECRET` | Shared secret for the scheduling vendor's HMAC signature. |
| `APP_BASE_URL` | Target for the webhook demo script. |

In production the encryption key is derived from KMS and the webhook secret lives in Secrets Manager with rotation. `NOTES.md` says so plainly rather than implying otherwise.

## Fixtures

`fixtures/` holds the seed data as three JSON files with the contractual field names from the brief:

- `users.json` — 8 users covering all three roles
- `sessions.json` — 35 sessions across three weeks, including two with `hostEmail: null` (unassigned) and two with `externalApptId: null`
- `notes.json` — 25 notes covering all three statuses

Everything else the application stores is additive. All data is fictional.

**Note history is generated, not fixtured.** The seed backfills the audit events and revisions each note would have accumulated had it been written in the app — edits, submission, a supervisor return with its reason on some, finalization — so a finalized note does not appear to have materialised from nowhere. This is generated rather than held in a fourth JSON file because it is *derived* data: revision versions must match `notes.version`, a finalize event must exist exactly when the status is `finalized`, the actor must be the session's host, and every timestamp must precede `updatedAt`. A hand-maintained file can break all four silently the moment `notes.json` changes. See [`src/db/seed.ts`](src/db/seed.ts).
