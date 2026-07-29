# NOTES

Lakeside Behavioral Health — session review console.

**Time spent: ~1h30m wall clock.** **Coding assistant: Claude Code (Opus 5)**, used for implementation throughout under my direction (see *Disclosure*). I planned the system against the eight-hour box first — scope, cut-list, and hour-by-hour budget are in [`docs/ARD.md`](docs/ARD.md), written before any code. The budget did not bind, so the prioritisation this test probes shows up in that plan rather than in a race against the clock.

---

## 1. Architecture decisions

**Next.js 15 App Router, single process, TypeScript strict.** Route handlers → service layer → repository layer, Zod at every boundary. A separate API server would have cost ~45–60 minutes of setup, CORS and cross-port cookie work — taken straight out of features. Backend competence shows in layering and failure handling, not process count. Nothing above the repository touches Drizzle; nothing above the service layer decides authorization.

**Server Components call services directly and never `fetch()` this app's own API.** Self-fetching adds an HTTP hop inside the same process, forces cookie forwarding to re-authenticate an already-authenticated request, and serialises data only to parse it back. Client components use TanStack Query over REST for mutations, retry and refetch, seeded with `initialData` so first paint costs no round trip.

### Storage — SQLite, and I reversed this decision

I first chose Postgres in Docker, reasoning that the brief says to build it like production. Postgres would have bought `jsonb`, real enums, concurrent writers, row-level security, and a production plan that runs straight into RDS. Three things overturned it:

1. **The brief grades a clean one-command run.** SQLite has zero external dependency — no daemon, no healthcheck, no "is Docker running". A reviewer whose quickstart fails is the worst outcome available, and this removes that failure mode rather than mitigating it.
2. **Application-level encryption changed the calculus.** With the clinical narrative AES-256-GCM encrypted *above* the driver, the storage engine is the second at-rest layer, not the only one — which answers the main objection to SQLite for PHI.
3. **Test isolation gets cheaper**, and tests are graded too: a database file per suite, not a rollback wrapper.

Costs, honestly: single writer; no row-level security, so all authorization is application-layer; JSON filtering in application code; and **the production plan now contains a real database migration rather than a redeploy**. I did not ship an unused `docker-compose.yml` — a compose file nobody ran is worse than none.

### Access model — admins are operational, not clinical

| | clinician | supervisor | admin |
|---|:---:|:---:|:---:|
| See sessions | own only | all | all |
| Edit note content | own | all | **✗** |
| Move through workflow | own | all | **✗** |
| Add addendum | own | all | **✗** |
| Appointment reconciliation | — | — | ✓ |
| Audit log | own notes' history | ✓ | ✓ |

The load-bearing rule: **administrators get full visibility and zero clinical write access.** Practice administrators are not licensed clinicians, and letting one sign a clinical record is what fails an audit. Every read is logged.

Authorization lives in the service layer — the UI hides what a role cannot do, the server independently rejects it. **Cross-clinician denial returns 404, not 403**, because a 403 confirms the record exists and lets someone enumerate valid ids.

### State management

TanStack Query for server state (retry with backoff, stale-while-revalidate, deduplication); React local state for UI; no Redux. The note editor's save state is a discriminated union — `idle | dirty | saving | saved | failed | conflict` — because those six cases need six behaviours and a pair of booleans would collapse them.

---

## 2. Assumptions

1. **Finalization authority.** Clinicians finalize their own notes; supervisors may countersign any. The brief never says who signs. A pre-licensure practice requiring supervisor countersignature is equally defensible — that is a flag in `src/domain/notes.ts`, not a redesign.
2. **Admins hold no clinical write access** (above).
3. **One note per session** — implied by `notes.sessionId`, enforced with a unique constraint.
4. **`hostEmail` is the clinician link.** Contractual so preserved, but a smell worth naming: emails change, and a rename would silently orphan sessions. Production would use a stable `host_user_id`.
5. **Sessions may exist with no appointment, and appointments with no session.** Neither is an error.
6. **Patient identity is initials only.** This is *minimization, not de-identification* — initials plus date plus provider is still PHI under §164.514, and I claim otherwise nowhere.
7. **A cancellation cannot destroy a clinical record.** Cancelling an appointment whose note is finalized flags for review instead of applying.
8. **Session times are the practice's timezone**, not the viewer's. A supervisor working from another state must see the hour the session actually happened.
9. **The signing secret and encryption key are committed development values**, clearly labelled, so the quickstart is one command. Production derives the key from KMS and stores the secret in Secrets Manager.

---

## 3. Not done / what would break

**Cut at plan time, and still cut on merit.** *Fuzzy appointment matching* — exact match plus a working inbox already satisfies "someone should be able to deal with the ones that don't"; a wrong auto-proposed link accepted on autopilot misfiles a clinical record. *A real queue* — the webhook persists then processes inline, so under sustained vendor load the web tier does the processing and bursts surface as request latency. *Pagination* — the board loads all matching sessions. Fine at 35, wrong at 35,000.

**`localStorage` drafts put clinical narrative on the device.** Failed-save recovery writes note text locally so a clinician never loses work. Bounded four ways (`src/lib/drafts.ts`): keyed by user *and* note; cleared on every successful save; cleared on sign-out including idle timeout; age-capped at 12 hours with a purge on load. A server-side draft was considered and rejected — it cannot help when the network is down, which is the case this exists for. **Residual: the text is written to disk unencrypted, and between a hard power-off and the next app load it persists.**

**Other specific gaps.** Rate limiting is in-process, so it resets on restart and does not span instances. SQLite serialises writes — fine for one practice, wrong for a bulk import during clinic hours. Nothing rotates the encryption key; the envelope carries a `keyVersion` and the decrypt path is the seam, but re-keying today means bespoke code. The audit log has no retention or archival and is queried with `LIMIT 200`. No MFA, no break-glass procedure (§164.312(a)(2)(ii)), no automated log review (§164.308(a)(1)(ii)(D)), no backup or restore testing (§164.308(a)(7)). One timezone constant, so a multi-site practice would need per-location zones.

**What breaks first.** (1) *A vendor replaying months of events after an outage* — idempotency and out-of-order handling hold, but inline processing turns a large replay into a slow-request storm. (2) *A machine crashed rather than signed out of* — drafts survive until the next app load runs the age purge. (3) *A schema change against an existing database* — `db:reset` drops and rebuilds; there is no incremental migration path, so a real deployment would lose data.

---

## 4. Production plan

**AWS.** ECS Fargate behind an ALB, private subnets, two AZs; CloudFront for TLS and static assets. RDS Postgres Multi-AZ, KMS-encrypted, PITR backups, never publicly accessible. Because local storage is SQLite, promoting this is a **database migration, not a redeploy**. The encryption envelope crosses unchanged — which is why it sits above the driver. Secrets in Secrets Manager with rotation. The webhook splits off: API Gateway → Lambda verifies the signature and enqueues → SQS with a dead-letter queue → an ECS consumer, so vendor bursts and poison events never reach the web tier.

**Infrastructure as code.** All Terraform, nothing by hand — the argument is compliance, not convenience: console changes cannot be evidenced, whereas infra-as-PR gives change control with reviewers and timestamps. Remote state in S3, KMS-encrypted and DynamoDB-locked; state holds credentials and is as sensitive as what it describes. `tfsec` in CI failing the build on an unencrypted volume or an open security group.

**HIPAA.** BAAs with AWS, the scheduling vendor, and — from the scenario — the upstream system drafting notes, which processes PHI like any subprocessor. TLS 1.2+ everywhere including inside the VPC; KMS at rest. CloudTrail, VPC Flow Logs and audit events to a separate write-once account, six-year retention. Least-privilege IAM, no long-lived keys, MFA on human access, break-glass alarmed. Automatic logoff — built. PHI excluded from logs, metrics, traces and error reports, enforced in CI (hence no error-reporting SaaS: it needs a BAA). Tested restores. Risk analysis, training, incident response with 60-day breach notification.

Encryption at rest is **addressable**, not required (§164.312(a)(2)(iv)). The stronger argument is the **breach-notification safe harbour**: PHI encrypted to NIST SP 800-111 is not a reportable breach (§164.402).

---

## Disclosure

**Claude Code (Opus 5)**, used for implementation throughout, under my direction. I set the architecture, made every product and access-control decision, and reviewed the output. `docs/ARD.md` was agreed before implementation began and the build followed it, including a mid-build correction that Server Components must call the service layer rather than fetch their own API.

I state the elapsed time plainly because the brief asks for it and because implying eight hours is the kind of thing this test exists to surface.

Verification was deliberately not left to the test suite. Driving the running application and auditing it back against the brief found five defects the type checker, the build and a green suite all missed — most instructively, **every webhook returned 500 on a fresh clone while all tests passed**, because Next loads `.env` and knows nothing about `.env.example`, and the webhook route reads config before it touches the database. Page routes did not, so nothing caught it. That is why there is now an E2E case asserting every route returns 200 and renders.

**Tests: 121 Vitest (`npm test`), 24 Playwright across mobile and desktop (`npm run test:e2e`).** Almost every Vitest case is a failure path — cross-clinician denial, illegal transitions, edits after finalization, concurrent saves and concurrent finalization, forged and stale webhook signatures, replays, out-of-order delivery, poison events, and the assertion that the session board payload never contains note content.
