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
rounds, 10 topics (each offered once by default), no discussions planned yet – they are planned after voting – and the phase “Wünsche geöffnet”.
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
   Version berechnen”: the planner decides topic → room → round and
   participant → discussion together. Review feasibility, 1st choices against
   their upper bound, topic coverage, market groups per round and per-person
   explanations; optionally change/add/remove a discussion (everyone is
   re-planned and re-validated); “Veröffentlichen”; **Einlass** → “Einlass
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
| `/orga/$event/zeitplan`                      | organizer   | Time slots, room capacity per round, optional fixed offerings           |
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
- **Planner objective/policy**: completeness first, then lexicographic
  1st/2nd/… choices (default) or weighted ranks (default weights 10/6/3/2/1/1);
  set per event in Einstellungen. Final policy and weights are open.
- **Topic repeats**: default 1 (each topic once per event); organizers raise
  it per topic. A 1,200-person forum needs repeats (see benchmark case C).
- **Market capacity**: optional per-round limit, reported (soft), not enforced.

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

### Joint planning after voting (`domain/planner.ts`, `joint-plan-v1`)

Before voting organizers only enter schools, topics (with an optional repeat
limit), rooms (capacity, rounds in which they are unavailable) and rounds.
No discussions are built by hand. After voting the planner decides **which
topic runs in which room and round** and **which participant joins which
discussion**, in one run. Optional _fixed offerings_ (Zeitplan → “Feste
Vorgaben”) are kept as given.

- **Hard constraints** (checked independently by `validatePlan` and
  `validateAllocation` after planning, after every manual edit and before
  publication): a room hosts at most one discussion per round and only in
  rounds where it is available; a discussion never exceeds its room; a topic
  is offered at most `max_offerings` times (default 1) and never twice in the
  same round; fixed offerings are present; participants: capacity, no two
  discussions at the same time, never the same topic twice, at most
  `assignmentCount` discussions.
- **Political market**: whoever has no discussion in a round visits the
  market in that round, so market groups are mixed across schools by
  construction (no school is bound to a market slot). The review shows group
  size, number of schools and the largest school's share per round. An
  optional per-round market limit is a _soft_ target: it steers the plan and
  is reported, not enforced.
- **Objective** (configurable, pending sign-off): first maximize complete
  participation, then lexicographically 1st choices, 2nd, … (`lexicographic`,
  default) or a weighted rank sum (`weighted`). Scores are compared on the
  _real_ assignment, not on an estimate.
- **Method** (bounded heuristic, deterministic; same input + seed = same
  plan): (1) estimate seat demand per topic and co-preference conflicts from
  the ranked wishes; (2) greedy plan: popular topics into fitting rooms,
  co-demanded topics into different rounds, seats balanced over rounds;
  (3) deterministic local search (move/swap/re-topic) on that proxy cost;
  (4) assign participants with the tested `allocate` routine; two demand views
  (steep and moderate) are tried and the better one under the policy kept;
  (5) up to 8 refinement rounds for under-served 1st choices (bigger room,
  room swap, other round, extra repeat), accepted only if the real score
  improves.
- **What is claimed**: no optimality in general. Reported upper bound on 1st
  choices (each topic serves at most its 1st-choice demand and at most its
  best possible seats); when the result reaches the bound – as in the
  benchmark – the 1st-choice count is provably maximal, nothing more.
  **Provably infeasible** (necessary conditions fail: too few rounds/topics,
  too few seats in all rooms and rounds, or too few seats given the repeat
  limits) is distinguished from **incomplete** (the heuristic found no complete
  plan; one may still exist).
- **Explanations**: per person and wish: met, or why not (topic not offered,
  all offerings full, round already taken by a better wish, enough better
  wishes met). Per topic: offerings/limit, seats, 1st choices served/demanded.
- **Organizer edits** in a draft: change room/round/topic of a discussion, add
  or remove one; the plan is validated, then everyone is re-planned
  deterministically (individual moves in that draft are replaced). Single
  moves of one person remain available.
- **Compatibility**: `AllocationService.loadPlanInput` is pseudonymous solver
  input (opaque ids only). The Rust solver can replace `plan()` behind the
  same service; the validators stay on the BFF side (see `docs/migration.md`).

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
| `topic.max_offerings`, `room_unavailability` | repeat limit per topic (default 1); rounds in which a room cannot be used                                                        |
| `session`                                    | optional organizer-fixed offerings (topic + room + round) the planner must keep                                                  |
| `run_session`                                | the plan of one allocation run: topic + room + round + seats, source solver/fixed/manual                                         |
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

| Command                    | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Result (2026-12-18, this machine) |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `bun run test`             | 36 unit/property tests: joint planner (200 random instances: zero violations, determinism, fixed offerings, bounds; infeasibility; policies; explanations),: allocation (300 generated instances), metrics, CSV, codes, phases, time zones, config guard                                                                                                                                                                                                                                                 | 36 pass                           |
| `bun run test:integration` | 25 DB tests on `forumkit_mvp_test`: organizations/events/team access, archive and delete, Info Point and scanner role separation, link scope and revocation, school codes, name deletion, event isolation, invitations, preference validation/idempotency/concurrency, CSV atomicity, phase transitions, stale & concurrent moves, publication guards, schedule/pass, concurrent duplicate scans, re-entry, revoked/invalid/wrong-event tickets, persistence across runtime restart                      | 25 pass                           |
| `bun run e2e`              | Playwright (Chromium): second isolated event created in the UI → schools/topics/rooms/rounds → CSV → link → voting → joint plan → plan edit → publish → pass → scanner → Info Point; full demo flow with separate organizer/participant/scanner/Info Point sessions via invitation links incl. real camera QR decoding via fake video, organization isolation, command palette, event create/archive/restore, mobile (390×844) and desktop (1280×900) checks on all pages, signup/cross-origin rejection | 18 pass                           |
| `bun run bench`            | 1,200-participant benchmark                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | see below                         |
| `bun run typecheck`        | Vite build + `tsc --noEmit`                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | pass                              |

Benchmark (`bun run bench`, Bun 1.4.4, one laptop, local PostgreSQL 17;
2026-12-21). Synthetic input: 1,200 participants in 6 fictional schools of
uneven size (140–260), 23 rooms (20 classrooms of 24–32, two rooms of 80, one
hall of 150; 2,610 seats per 3 rounds), 24 topics, 3 rounds, 2 discussions per
person, 90% with 3 ranked wishes, strongly uneven popularity.

| Case                                                  | Feasibility         | Complete    | 1st / 2nd / 3rd    | 1st-choice bound         | Unmet wish places* | Discussions | Seats used/offered | At market per round | Violations | Runtime (median of 5) |
| ----------------------------------------------------- | ------------------- | ----------- | ------------------ | ------------------------ | ------------------ | ----------- | ------------------ | ------------------- | ---------- | --------------------- |
| A repeats ≤ 3, lexicographic                          | complete            | 1,200/1,200 | 1,093 / 1,002 / 68 | 1,093 of 1,093 (reached) | 23                 | 66          | 2,400/2,528        | 419 / 377 / 404     | 0          | 1.24 s                |
| B repeats ≤ 3, weighted 10/6/3                        | complete            | 1,200/1,200 | 1,093 / 1,002 / 68 | 1,093 (reached)          | 23                 | 66          | 2,400/2,528        | 419 / 377 / 404     | 0          | 1.24 s                |
| C each topic once (default)                           | provably infeasible | 313/1,200   | 1,009 / 222 / 169  | 1,050                    | 786                | 24          | 1,404/1,404        | 732 each            | 0          | 1.98 s                |
| D hall + large rooms unavailable                      | provably infeasible | 587/1,200   | 951 / 422 / 301    | 969                      | 512                | 60          | 1,680/1,680        | 640 each            | 0          | 2.85 s                |
| E previous manual plan + allocate (no joint planning) | –                   | 1,200/1,200 | 1,080 / 582 / 306  | –                        | –                  | 69          | –                  | –                   | 0          | 29 ms                 |

\* places that could have come from the person's wishes but did not (max. 2 per person with wishes).

- Joint planning vs. the old manual plan (A vs. E): +13 1st choices, +420
  2nd choices, −238 3rd choices, at ~1.2 s instead of 29 ms.
- Policies: on this input both policies select the same plan; they differ on
  other inputs (the weighted policy may trade a few 1st choices for more 2nd
  choices).
- Database-backed `generate` (load, plan, validate, persist 64 discussions and
  2,400 assignments in one transaction): ~1.3 s, planner alone ~1.0 s; review
  detail ~0.09 s; seeding 1,200 participants with links and wishes ~1.3 s.
- These are **batch times of one planning run on one machine**, not a
  measure of concurrent request capacity; no load test was run. Infeasible
  inputs take longer (up to ~3 s) and skip the refinement step.

## Before real students use it

Out of scope here and required first: real enrollment and school consent /
legal basis (GDPR Art. 6/8, school law), DPIA, school SSO/OIDC instead of
invitation codes, real email delivery through the reviewed Mailer, HTTPS and
reviewed hosting, independent privacy, security and accessibility review,
backup/restore, retention and deletion, monitoring, load tests on authorized
infrastructure, an offline admission protocol if needed, and the optimized Rust
solver. A demo is not production-ready.
