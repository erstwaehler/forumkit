# ForumKit product MVP (`apps/mvp`)

Status: **demo only, synthetic data only.** Not production-ready, not a GDPR
compliance certification. See [What must happen before real students use it](#before-real-students).

A complete, single-process demo of the Erstwählerforum workflow for several
events and organizations: organizers configure an event and roster, send
personal invitation links, participants rank discussion topics on their phone,
organizers review real aggregate statistics, generate and publish a
deterministic allocation, participants see their schedule and QR pass, a
scanner admits each participant once and an Info Point answers “where do I
have to go?”. It runs on one machine with PostgreSQL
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

- `apps/mvp/.local/demo-access.txt`: two organizer logins in two fictional
  organizations (`orga@demo.invalid` for the demo event, `orga-sued@demo.invalid`
  for a second, isolated event) with generated passwords, plus a scanner link,
  an Info Point link and six participant links without submitted preferences.
- `apps/mvp/.local/codes-<event>.csv`: all participant invitation links.

If an organizer already exists, the password is not regenerated; use
`bun run db:seed -- --reset-password`.

### Local resources

| Resource                      | Value                                                                           |
| ----------------------------- | ------------------------------------------------------------------------------- |
| Web (dev and `bun run start`) | `127.0.0.1:3410` (e2e: `3411`)                                                  |
| PostgreSQL                    | `127.0.0.1:55439`, no Unix socket, data in `apps/mvp/.local/postgres`           |
| Databases / role              | `forumkit_mvp`, `forumkit_mvp_test` / `forumkit_mvp_app` (owner, non-superuser) |
| Generated config              | `apps/mvp/.env.local` (0600, gitignored)                                        |

Port 55439 avoids the native dev runner's shared PostgreSQL (55432). Override
with `MVP_PG_PORT` / `MVP_PORT`. Nothing binds to non-loopback interfaces.

## Demo walkthrough (about 10 minutes)

The seed creates “Erstwählerforum Demo 2027” (organization “Demo-Netzwerk
Erstwählerforen (fiktiv)”): 5 fictional schools of uneven size, 140
participants (about 85% with deliberately uneven synthetic preferences,
3 per school left open), 7 rooms (classrooms 24–32, a canteen for 60), 3
rounds, 10 topics, 12 manually planned discussions, phase “Wünsche geöffnet”.
A second organization owns “Regionalforum Süd (Demo)”. Names are **not**
collected (participants are identified by references such as `ATHE-0007`).

1. **Organizer** (`/orga/anmelden`): lands on **/orga**, the list of all
   events they may access (grouped by organization; archive below). “Neue
   Veranstaltung” opens a dialog. Open the demo event: the overview shows
   participants, responses, capacity, allocation and status, responses per
   school and topic demand. `Ctrl/Cmd+K` opens the command palette (pages,
   allowed actions, event switch).
2. **Teilnehmende**: download the template, paste rows (`schule,referenz`),
   preview with row errors, import. Per person: “Neuer Link” (shown once) or
   “Sperren”. “Einladungslinks” exports fresh links as CSV (for people without
   a usable link, or for everyone, which replaces all old links).
3. **Participant** (phone or private window): open a link from
   `demo-access.txt`. The token is removed from the address bar, the browser
   gets a session cookie and lands on the topic choice. Rank 3 distinct topics.
4. **Organizer**: overview → “Wunschabgabe schließen”; **Zuteilung** → “Neue
   Version berechnen”, review, “Veröffentlichen”; **Einlass** → “Einlass
   öffnen”; **Zugänge** → create a scanner link and an Info Point link.
5. **Participant**: **Zeitplan** shows two discussions and the political
   market in the free round; **Pass** shows the QR code.
6. **Scanner** (`/scan` via its link): camera or typed pass code →
   “Eingelassen”; again → “Bereits eingelassen”.
7. **Info Point** (`/info` via its link): look up a person by reference or
   school; see schedule, rooms and pass/admission status – never preferences.
8. **Isolation**: sign in as `orga-sued@demo.invalid`: only the Süd event is
   visible; the demo event's URL answers “Seite nicht gefunden”.

Camera access needs a secure context: works on `127.0.0.1`/`localhost`; from a
phone on the LAN it would need HTTPS, which this milestone deliberately does
not configure. On a phone, use manual code entry or a desktop webcam.

## Routes

| Route                                        | Role        | Purpose                                                                 |
| -------------------------------------------- | ----------- | ----------------------------------------------------------------------- |
| `/`                                          | public      | Role router: one active role → its view; several → choice; none → help  |
| `/einladung#<token>`                         | public      | Invitation link target (participant, scanner, Info Point)               |
| `/orga/anmelden`                             | public      | Organizer sign-in (Better Auth; no signup)                              |
| `/orga`                                      | organizer   | Event list per organization, create (dialog), archive, restore, delete  |
| `/orga/$event`                               | organizer   | Overview: metrics, next step, responses per school, topic demand        |
| `/orga/$event/einstellungen`                 | organizer   | Event data, preference window, market, name collection                  |
| `/orga/$event/schulen`, `/themen`, `/raeume` | organizer   | Structure CRUD in dialogs                                               |
| `/orga/$event/zeitplan`                      | organizer   | Time slots and discussions (topic + room + slot)                        |
| `/orga/$event/teilnehmende`                  | organizer   | Roster, CSV import, personal links (new / block / bulk CSV)             |
| `/orga/$event/zuteilung`                     | organizer   | Generate/review/move/publish versions, CSV exports                      |
| `/orga/$event/einlass`                       | organizer   | Admission stats, manual admission, re-entry, block pass                 |
| `/orga/$event/zugaenge`                      | organizer   | Scanner and Info Point links                                            |
| `/orga/$event/team`                          | organizer   | Who has access; owners add/remove existing accounts                     |
| `/teilnahme`                                 | public      | Typed code fallback (also accepts a pasted link)                        |
| `/teilnahme/themen`, `/zeitplan`, `/pass`    | participant | Ranking, schedule, QR pass                                              |
| `/scan`                                      | scanner     | Camera scan, manual entry                                               |
| `/info`                                      | Info Point  | Look up schedule, room, slot and pass status by reference/school(/name) |
| `/api/auth/*`                                | Better Auth | Sign-in/out, session                                                    |

## Roles and access

| Role                         | How they get in            | Can                                                                  | Cannot                                   |
| ---------------------------- | -------------------------- | -------------------------------------------------------------------- | ---------------------------------------- |
| Organization owner (Leitung) | Better Auth account        | all events of the organization, create/archive/delete, manage team   | other organizations' events              |
| Organizer (Orga-Team)        | account + event membership | the events they are a member of, create events in their organization | delete events, change the team           |
| Participant                  | personal invitation link   | own preferences, schedule, pass                                      | anything about other people              |
| Scanner                      | scanner link               | admit by pass code; sees status, reference/name, school, first room  | preferences, lists, lookups              |
| Info Point (Lotsen)          | Info Point link            | look up one person's schedule, rooms, pass/admission status          | preferences, admission, any admin action |

Every server function resolves the actor from server-side state and re-checks
access to the named event; archived events are read-only. Unknown and
inaccessible events look identical (“nicht gefunden”). This is **multi-event
access control within one installation, not multi-tenant isolation** (shared
database and operator, no per-tenant keys or quotas).

Invitation links: `/einladung#<token>`, 100-bit tokens stored only as SHA-256
digests, scoped to one event and one role, expiring at the event end,
revocable per person (ends sessions), exchanged for an HttpOnly session
cookie at most 3× (phone + laptop; pending decision). The token is in the URL
fragment, which browsers never send to the server (no access logs, no
Referer), and the page removes it from the address bar and history before
redeeming it. Links are distributed manually (CSV export); no email.

Planned, not built: school OIDC for participants where available and SSO for
organizers (marked as proposed in `docs/migration.md`); no custom password
flows were added beyond the existing Better Auth sign-in.

## Open decisions (pending Jack's sign-off)

- **Name collection**: off by default; per event in Einstellungen. Turning it
  off deletes stored names. Whether names are needed at all is open.
- **Link redemptions**: a participant link can start 3 sessions (scanner/Info
  Point: 5). Single-use would be stricter but breaks “open on phone, then laptop”.
- **SSO/OIDC providers** for organizers and schools: not chosen.
- **Re-entry** stays an organizer action (Einlass page), not an Info Point one.

## Architecture

```
src/
  domain/      pure TypeScript: allocation, metrics, CSV, codes, phases, time, input schemas, fixtures
  server/      Effect services + layers (.server.ts, never bundled for the browser)
    services/  MembershipService, EventService, RosterService, AccessService,
               PreferenceService, AllocationService, AdmissionService
    context.server.ts  actor resolution (Better Auth session / hashed access cookie), rate limits
    runtime.server.ts  ManagedRuntime + typed error → result envelope
  functions/   TanStack Start server functions (thin: authenticate, decode, call service)
  routes/      TanStack Router file routes (UI)
  components/  shadcn/ui-style components (Radix + cmdk), entity editor, command palette
migrations/    versioned SQL (0001 Better Auth, 0002 domain, 0003 organizations/roles)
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
- **UI components**: shadcn/ui-style components copied into the app
  (`components/ui.tsx`, `components/overlay.tsx`) on Radix primitives (Dialog,
  Popover, Select) and cmdk (command palette, combobox), Tailwind tokens shared
  with `apps/web`, `lucide-react` icons. Deliberately plain: the final visual
  design is left to the maintainer. Promoting them to `@forumkit/ui` is a
  follow-up (not done to avoid silently changing the shared package).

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
  sessions in time-overlapping slots; no topic twice; at most `assignmentCount`
  sessions. The political market is visited in the remaining free round(s),
  in mixed school groups (schools are not bound to a market slot).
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
  preferences are filled into free seats. Cohort rules (e.g. school-specific
  topic restrictions) are not modelled.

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
FK-MVP-002 adds `@radix-ui/react-dialog` 1.3.1, `react-popover` 1.3.1,
`react-select` 2.4.1, `react-slot` 1.5.0 (one consistent Radix release from
2026-10-12; newer December releases were avoided on purpose), `cmdk` 1.1.1,
`lucide-react` 1.78.0, `clsx` 2.1.1 and `tailwind-merge` 3.7.0.
Reused at existing repository versions: TanStack Start/Router, React, Effect,
Better Auth 1.7.29, `pg`, Tailwind, Vite, Playwright.

## Data model

Schemas `auth` (Better Auth: `user`, `session`, `account`, `verification`) and
`mvp`:

| Table                                        | Notes                                                                                                                            |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `event`                                      | organization, name, venue, time zone, dates, phase, preference window, counts, market, `collect_names`, `archived_at`, `version` |
| `organization`, `org_membership`             | owner of events; membership role `owner` / `member`                                                                              |
| `staff_membership`                           | Better Auth user ↔ event, role `organizer`                                                                                       |
| `school`                                     | name, short code generated from the name (editable)                                                                              |
| `room`, `time_slot`, `topic`                 | event-scoped, unique codes                                                                                                       |
| `session`                                    | topic + room + slot + capacity; `UNIQUE(room_id, slot_id)` plus overlap check in service                                         |
| `participant`                                | opaque `ref`, school, optional name (`display_label`, only if the event collects names). **No contact data.**                    |
| `invitation`                                 | kind participant/scanner/infopoint, SHA-256 `code_hash`, 4-char hint, expiry, revocation, redemption limit                       |
| `access_session`                             | participant/scanner/Info Point sessions, SHA-256 token hash, expiry, revocation                                                  |
| `preference_submission`, `preference_choice` | revision counter; ranked distinct topics                                                                                         |
| `allocation_run`                             | version, status draft/published/superseded, algorithm, seed, input fingerprint, revision, diagnostics                            |
| `assignment`                                 | run, participant, session, slot, topic, preference rank, source preference/fill/manual                                           |
| `ticket`                                     | HMAC-derived code digest, revocation; one active per participant                                                                 |
| `admission`, `reentry_grant`                 | entry/reentry, method qr/manual                                                                                                  |
| `audit_log`                                  | action names and counts only, no participant data                                                                                |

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

| Command                    | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Result (2026-12-18, this machine) |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `bun run test`             | 29 unit/property tests: allocation (300 generated instances), metrics, CSV, codes, phases, time zones, config guard                                                                                                                                                                                                                                                                                                                                                                 | 29 pass                           |
| `bun run test:integration` | 25 DB tests on `forumkit_mvp_test`: organizations/events/team access, archive and delete, Info Point and scanner role separation, link scope and revocation, school codes, name deletion, event isolation, invitations, preference validation/idempotency/concurrency, CSV atomicity, phase transitions, stale & concurrent moves, publication guards, schedule/pass, concurrent duplicate scans, re-entry, revoked/invalid/wrong-event tickets, persistence across runtime restart | 25 pass                           |
| `bun run e2e`              | Playwright (Chromium): full demo flow with separate organizer/participant/scanner/Info Point sessions via invitation links incl. real camera QR decoding via fake video, organization isolation, command palette, event create/archive/restore, mobile (390×844) and desktop (1280×900) checks on all pages, signup/cross-origin rejection                                                                                                                                          | 14 pass                           |
| `bun run bench`            | 1,200-participant benchmark                                                                                                                                                                                                                                                                                                                                                                                                                                                         | see below                         |
| `bun run typecheck`        | Vite build + `tsc --noEmit`                                                                                                                                                                                                                                                                                                                                                                                                                                                         | pass                              |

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
