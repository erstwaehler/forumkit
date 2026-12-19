# ForumKit product MVP (`apps/mvp`)

Status: **demo only, synthetic data only.** Not production-ready, not a GDPR
compliance certification. See [What must happen before real students use it](#before-real-students).

A complete, single-process demo of the Erstwählerforum workflow: organizers
configure an event and roster, participants rank discussion topics on their
phone, organizers review real aggregate statistics, generate and publish a
deterministic allocation, participants see their schedule and QR pass, and a
scanner admits each participant once. It runs on one machine with PostgreSQL
and one Bun process; no cloud, Docker, real credentials or paid services.

This is the parallel product track to the Rust/gRPC foundation. It is a
modular monolith inside this repository (not a second product or brand); see
[`docs/migration.md`](docs/migration.md) for how it maps onto the planned services.

## Quick start

Prerequisites: Bun 1.4.4 (repo pin). PostgreSQL 15+ is optional: if no
`pg_ctl` is on `PATH`, the optional `@embedded-postgres/linux-x64` package
installed by `bun install` provides native PostgreSQL 17 binaries (Linux x64).
Other platforms: install PostgreSQL and put `pg_ctl` on `PATH`, or set
`MVP_PG_BIN_DIR`.

```sh
bun install                      # from the repository root
cd apps/mvp
bun run db:setup                 # init + start a loopback-only cluster, create role/DBs, write .env.local
bun run db:migrate               # versioned SQL migrations (demo and test DB)
bun run db:seed                  # organizer account + synthetic demo event (add -- --large for 1,200)
bun run dev                      # http://127.0.0.1:3410
```

Later sessions: `bun run demo` (= `db:start`, `db:migrate`, `db:seed`
(idempotent), `dev`). Stop the database with `bun run db:stop`.

Reset **only** the synthetic demo database (asks you to type its name):

```sh
bun run db:reset && bun run db:seed -- --reset-password
```

### Where are the logins?

`db:seed` never prints secrets. It writes owner-only (0600) files:

- `apps/mvp/.local/demo-access.txt`: organizer login (`orga@demo.invalid` + generated
  password), the scanner code and six participant codes without submitted preferences.
- `apps/mvp/.local/codes-<event>.csv`: all participant invitation codes.

If the organizer already exists, the password is not regenerated; use
`bun run db:seed -- --reset-password`.

### Local resources

| Resource | Value |
| --- | --- |
| Web (dev and `bun run start`) | `127.0.0.1:3410` (e2e: `3411`) |
| PostgreSQL | `127.0.0.1:55439`, no Unix socket, data in `apps/mvp/.local/postgres` |
| Databases / role | `forumkit_mvp`, `forumkit_mvp_test` / `forumkit_mvp_app` (owner, non-superuser) |
| Generated config | `apps/mvp/.env.local` (0600, gitignored) |

Port 55439 avoids the native dev runner's shared PostgreSQL (55432). Override
with `MVP_PG_PORT` / `MVP_PORT`. Nothing binds to non-loopback interfaces.

## Demo walkthrough (about 10 minutes)

The seeded event “Erstwählerforum Demo 2027” has 4 fictional schools, 4 rooms,
3 time slots, 6 topics, 12 sessions, 96 participants (about 85% with synthetic
preferences, 3 per school left open), the political market as a per-school
slot, and the phase “Wünsche geöffnet”.

1. **Organizer** (`/orga/anmelden`, credentials from `.local/demo-access.txt`).
   Dashboard shows the checklist, response rate by school and topic demand.
   Optionally edit schools/rooms/topics/slots/sessions (room collisions and
   capacity > room are rejected), or on **Teilnehmende** download the CSV
   template, paste rows, preview (row errors), import, and “Codes für alle ohne
   Einladung erzeugen” (codes shown once, CSV download).
2. **Participant** (second browser/private window or phone, `/teilnahme`):
   enter a code from `demo-access.txt`, rank 3 distinct topics, save, edit.
3. **Organizer**: the dashboard numbers update from the database. Click
   “Wunschabgabe schließen”.
4. **Zuteilung**: “Neue Version berechnen”, review fulfillment metrics (with
   denominators), session fill, diagnostics; optionally move a person (enter a
   reference such as `NORD-0007`); “Veröffentlichen”. Export room lists/summary CSV.
5. **Participant**: **Zeitplan** shows two sessions plus the market slot;
   **Pass** shows the QR code and a typeable fallback code.
6. **Organizer → Einlass**: “Einlass öffnen”, “Scanner-Code erzeugen”.
7. **Scanner** (third browser or phone, `/scan`): enter the scanner code, start
   the camera and show the pass, or type the pass code: “Eingelassen”. Scan again:
   “Bereits eingelassen”. Re-entry: Organizer → Einlass → Person nachschlagen →
   “Wiedereinlass freigeben”, then scan once more.

Camera access needs a secure context: works on `127.0.0.1`/`localhost`; from a
phone on the LAN it would need HTTPS, which this milestone deliberately does
not configure. On a phone, use manual code entry or a desktop webcam.

## Routes

| Route | Role | Purpose |
| --- | --- | --- |
| `/orga/anmelden` | public | Organizer sign-in (Better Auth; no signup) |
| `/orga` | organizer | Phase control, checklist, response and topic demand |
| `/orga/veranstaltung` | organizer | Event data, preference window, counts, market label, new event |
| `/orga/schulen`, `/orga/raeume`, `/orga/themen` | organizer | Structure CRUD |
| `/orga/zeitplan` | organizer | Slots, seats per slot, sessions (topic + room + slot + capacity) |
| `/orga/teilnehmer` | organizer | Roster, search, CSV import, synthetic generation, invitations |
| `/orga/zuteilung` | organizer | Generate/review/move/publish/copy/delete versions, CSV exports |
| `/orga/einlass` | organizer | Admission stats, scanner codes, lookup, re-entry, ticket revoke, manual admit |
| `/teilnahme` | public | Invitation code entry |
| `/teilnahme/themen`, `/zeitplan`, `/pass` | participant | Ranking, schedule, QR pass |
| `/scan` | scanner | Scanner code entry, camera scan, manual entry |
| `/api/auth/*` | Better Auth | Sign-in/out, session |

## Architecture

```
src/
  domain/      pure TypeScript: allocation, metrics, CSV, codes, phases, time, input schemas, fixtures
  server/      Effect services + layers (.server.ts, never bundled for the browser)
    services/  EventService, RosterService, AccessService, PreferenceService,
               AllocationService, AdmissionService
    context.server.ts  actor resolution (Better Auth session / hashed access cookie), rate limits
    runtime.server.ts  ManagedRuntime + typed error → result envelope
  functions/   TanStack Start server functions (thin: authenticate, decode, call service)
  routes/      TanStack Router file routes (UI)
  components/  copied-in shadcn-style primitives, entity editor, phase controls
migrations/    versioned SQL (0001 Better Auth tables, 0002 domain)
scripts/       local-postgres, migrate, seed, reset, bench, e2e-setup
```

Decisions:

- **TanStack Start + React 19, Bun, TypeScript strict**, versions pinned to
  `apps/web`. Effect **4.2.0** (the repository pin): `Context.Service` + `Layer`
  services, `Data.TaggedError` domain errors, Effect Schema for every
  server-function input, `ManagedRuntime` bridging to Start handlers.
- **PostgreSQL integration: Effect SQL (`effect/sql`) with `@effect/sql-pg`
  4.2.0.** Chosen over Drizzle because it is the Effect-native client
  matching the pinned Effect version, gives typed `SqlError`s and
  `withTransaction` inside the same Effect programs, and avoids a second
  query/schema DSL. Schema is plain versioned SQL run by `effect/sql/Migrator`
  (table `mvp_schema_migrations`); queries are tagged templates with bound
  parameters. Better Auth uses its own `pg` pool (its supported adapter) on
  the `auth` schema of the same database.
- **Event isolation in the schema**: every table carries `event_id`, and
  composite foreign keys `(event_id, id)` make cross-event references
  impossible; every service query is additionally scoped by `event_id`.
- **Concurrency**: phase changes lock the event row (`FOR UPDATE`),
  preference submissions take `FOR SHARE` (no submission can slip past
  closing); optimistic `version`/`revision` counters reject stale edits;
  the partial unique index `admission_one_entry` makes duplicate concurrent
  scans idempotent; one published run per event (partial unique index).
- **Shared UI**: `@forumkit/ui` currently only offers a button whose styling
  lives in `apps/web`'s CSS, so primitives were copied in shadcn-style
  (`src/components/ui.tsx`) using the same design tokens as `apps/web`, with no
  Radix dependency. Promoting them to `@forumkit/ui` is a follow-up (not done
  to avoid silently changing the shared package).

### Event phases

`draft → preferences_open ⇄ preferences_closed → allocation_draft →
allocation_published ⇄ admission`; `allocation_published → allocation_draft`
(withdraw publication), `allocation_draft → preferences_open` (reopen; drafts
become stale). Generating a run moves `preferences_closed → allocation_draft`;
publishing moves to `allocation_published`. Rooms, slots, topics, sessions
and the roster are locked after publication, so published assignments can
never be silently invalidated; the explicit safe action is “Veröffentlichung
zurückziehen”. Each draft run stores a fingerprint of its inputs; publishing
a run whose inputs changed is rejected (“neu berechnen”).

### Allocation (`domain/allocation.ts`, `greedy-serpentine-v1`)

Sessions are scheduled manually; automated joint room/topic scheduling is
deferred to the Rust solver.

- **Hard constraints** (checked again by an independent `validateAllocation`
  on generation, every manual move, and publication): session capacity; no two
  sessions in time-overlapping slots; no topic twice; no session overlapping the
  participant's school market slot; at most `assignmentCount` sessions.
- **Soft objective**: better-ranked topics, after feasibility.
- **Procedure**: participants are ordered by a seeded hash (`cyrb53(seed:id)`,
  ties by id), so equal seed + equal data gives identical results regardless
  of input order. (1) Serpentine rounds: each round every participant takes
  their best still-available preferred topic; order reverses every round.
  (2) Same-topic relocation: if a preferred session is full, move an occupant
  to another session of the same topic they can attend (no one loses rank).
  (3) Fill: remaining places with any distinct topic in a usable slot
  (emptiest session first), relocating an occupant within the same slot if
  that makes room. (4) Free upgrades: move a participant to a better-ranked
  open session if that harms nobody.
- **Infeasibility** is reported, never hidden: incomplete participants with a
  reason (`not_enough_available_slots`, `not_enough_distinct_topics`,
  `no_capacity_in_available_slots`, `capacity_exhausted`) plus diagnostics
  (total/slot capacity shortfall, oversubscribed topics, participants without preferences).
- **Limitations**: greedy with local repairs, no optimality proof; no
  multi-step swap chains, so a feasible complete assignment can in rare tight
  cases be missed (it is then reported as incomplete). Participants without
  preferences are filled into free seats. Cohort rules beyond the market slot
  (e.g. school-specific topic restrictions) are not modelled.

Metrics (`domain/metrics.ts`) are computed from stored assignments and current
preferences with explicit denominators: response rate (of all participants),
first choice (of those who submitted), second choice (of those with 2+
choices), any choice, all-from-preferences, complete/partial/none, seat
utilization, assignments per rank, and hard-constraint conflicts.

### Admission and re-entry semantics

A participant is admitted once (`entry`). Further scans report
“Bereits eingelassen” with the first admission time. An organizer may grant
**one** re-entry per grant at the info desk; the next scan consumes it
(`reentry`). Concurrent duplicate scans produce exactly one admission. The
scanner sees status, synthetic display label, school code and first room
only. No identity verification beyond the ticket, no photos, no movement
tracking. There is **no offline mode**: without network, use the documented
manual fallback (Organisation → Einlass → Person nachschlagen → “Manuell einlassen”).

QR passes encode `FKT1:` + a 125-bit code derived as
HMAC-SHA-256(`MVP_TICKET_SECRET`, ticket id); only its SHA-256 digest is
stored. Revoking a ticket issues a new code on the next pass view. Camera
decoding uses the native `BarcodeDetector` when present and otherwise the
`barcode-detector` ponyfill with the ZXing WASM served from this origin (no CDN).

### Dependencies added (lockfile changes)

Only `apps/mvp/package.json` and `bun.lock` changed at the root level; the
existing `apps/*` workspace glob picks the app up. New direct packages:
`@effect/sql-pg` 4.2.0 (PostgreSQL client for Effect SQL), `qrcode` 1.5.4
(QR SVG generation; brings its legacy CLI dependencies such as `yargs` 15 and
`pngjs` transitively), `barcode-detector` 3.2.6 + `zxing-wasm` 3.1.9 (camera
decoding, WASM served locally), `@types/qrcode`, and the optional
`@embedded-postgres/linux-x64` 17.12 (native PostgreSQL binaries; its
postinstall is not trusted, `db:setup` links the libraries under `.local/`).
Reused at existing repository versions: TanStack Start/Router, React, Effect,
Better Auth 1.7.29, `pg`, Tailwind, Vite, Playwright.

## Data model

Schemas `auth` (Better Auth: `user`, `session`, `account`, `verification`) and
`mvp`:

| Table | Notes |
| --- | --- |
| `event` | name, venue, time zone, dates, phase, preference window, preference/assignment counts, market label, `version` |
| `staff_membership` | Better Auth user ↔ event, role `organizer` |
| `school` | code, name, `market_slot_id` (per-cohort market visit) |
| `room`, `time_slot`, `topic` | event-scoped, unique codes |
| `session` | topic + room + slot + capacity; `UNIQUE(room_id, slot_id)` plus overlap check in service |
| `participant` | opaque `ref`, synthetic `display_label`, school. **No contact or political data.** |
| `invitation` | kind participant/scanner, SHA-256 `code_hash`, 4-char hint, expiry, revocation, redemption limit |
| `access_session` | participant/scanner server-side sessions, SHA-256 token hash, expiry, revocation |
| `preference_submission`, `preference_choice` | revision counter; ranked distinct topics |
| `allocation_run` | version, status draft/published/superseded, algorithm, seed, input fingerprint, revision, diagnostics |
| `assignment` | run, participant, session, slot, topic, preference rank, source preference/fill/manual |
| `ticket` | HMAC-derived code digest, revocation; one active per participant |
| `admission`, `reentry_grant` | entry/reentry, method qr/manual |
| `audit_log` | action names and counts only, no participant data |

## Security and privacy

Implemented:

- Config guard: refuses `APP_ENV=production`, requires `MVP_DEMO_MODE=true`,
  loopback database host and origin, a database named `forumkit_mvp*`, no
  `postgres` superuser, and 32+ character secrets. `db:setup` generates a
  dedicated non-superuser role with a random password and SCRAM auth.
- Organizers: Better Auth email/password with `disableSignUp`, 12+ character
  passwords, HttpOnly SameSite=Lax cookies (Secure on HTTPS), built-in rate
  limit (8 sign-ins/min). The bootstrap only accepts `.invalid` addresses.
- Participants/scanners: 100-bit invitation codes (hashed), redemption limits,
  expiry, revocation that ends sessions, generic error for every invalid case,
  separate HttpOnly cookies per role; actor identity always from the server-side
  session, never from input.
- Authorization in every server function (not route guards), membership
  re-checked per event id; scanners have no access to preferences, rosters or
  allocations; participants only to their own data.
- CSRF: TanStack Start `createCsrfMiddleware` for server functions plus a
  same-origin check for every other non-GET request; CSP, `frame-ancestors
  'none'`, `nosniff`, `no-referrer`, `no-store`.
- Input: Effect Schema on every input; CSV ≤ 512 KB / 5,000 rows, formula
  prefixes and control characters rejected on import, escaped on export.
- No tracking scripts, analytics, external fonts or CDNs; logs contain event
  names only, never codes, tokens or participant data.

Known limitations (demo):

- Rate limiting is in-memory per process and keys anonymous requests on one
  shared “local” bucket (no trusted proxy). Fine for a loopback demo, not for
  a deployment.
- Invitation codes are distributed manually (CSV); no email delivery.
- Organizer accounts have no 2FA, no password reset flow, no admin UI.
- Audit log is minimal; no retention or deletion jobs.
- CSP allows `'unsafe-inline'` scripts (TanStack Start SSR hydration).
- The local cluster lives in the worktree; deleting `apps/mvp/.local` deletes it.

## Tests and results

| Command | What | Result (2026-12-18, this machine) |
| --- | --- | --- |
| `bun run test` | 27 unit/property tests: allocation (300 generated instances), metrics, CSV, codes, phases, time zones, config guard | 27 pass |
| `bun run test:integration` | 14 DB tests on `forumkit_mvp_test`: event isolation, invitations, preference validation/idempotency/concurrency, CSV atomicity, phase transitions, stale & concurrent moves, publication guards, schedule/pass, concurrent duplicate scans, re-entry, revoked/invalid/wrong-event tickets, persistence across runtime restart | 14 pass |
| `bun run e2e` | Playwright (Chromium): full demo flow with separate organizer/participant/scanner sessions incl. real camera QR decoding via fake video, mobile (390×844) and desktop (1280×900) checks on all pages, signup/cross-origin rejection | 10 pass |
| `bun run bench` | 1,200-participant benchmark | see below |
| `bun run typecheck` | Vite build + `tsc --noEmit` | pass |

Benchmark (`bun run bench`, Bun 1.4.4, local PostgreSQL 17, 1,200
participants in 12 schools, 30 sessions in 3 slots, 2 rounds each, 92% with
preferences):

- Algorithm only, 10 runs: median 31 ms (25–41 ms), heap delta 1.9 MiB, RSS 84 MiB;
  0 violations, 1,200/1,200 complete; first choice 100% (1,121/1,121 who
  submitted), second choice 60.3%, at least one choice 100%, seats 90.9%.
- Database-backed `generate` (load, allocate, validate, persist 2,400 rows in
  one transaction): 330 ms; review detail with metrics: 70 ms; seeding 1,200
  participants with invitations and preferences: 1.6 s.
- Limitations: synthetic preferences with mild popularity skew; single run on a
  developer laptop; no concurrent-user load test (do not run load tests against
  shared or public systems).

## Before real students use it

Out of scope here and required first: real enrollment and school consent /
legal basis (GDPR Art. 6/8, school law), DPIA, school SSO/OIDC instead of
invitation codes, real email delivery through the reviewed Mailer, HTTPS and
reviewed hosting, independent privacy, security and accessibility review,
backup/restore, retention and deletion, monitoring, load tests on authorized
infrastructure, an offline admission protocol if needed, and the optimized Rust
solver. A demo is not production-ready.
