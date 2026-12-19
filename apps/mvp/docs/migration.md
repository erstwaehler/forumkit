# MVP → service architecture migration path

Status: **proposed.** Nothing here is decided. The MVP schema and DTOs are
not an API contract for the Rust services and must not be adopted without
review by the Core/Identity/Solver owners.

## Current seams

The MVP is a modular monolith with four layers. Each lower layer can be
replaced without touching the ones above it:

| Layer                  | MVP implementation                                  | Future replacement                                               |
| ---------------------- | --------------------------------------------------- | ---------------------------------------------------------------- |
| UI                     | `src/routes`, `src/components`                      | Unchanged; move primitives into `@forumkit/ui`                   |
| BFF / server functions | `src/functions/*.functions.ts`                      | Same files, calling gRPC adapters instead of in-process services |
| Domain services        | Effect `Context.Service`s in `src/server/services`  | Adapter layers implementing the same interfaces over gRPC        |
| Persistence            | `effect/sql` + `@effect/sql-pg`, `migrations/*.sql` | Core (Rust/SQLx) and Identity databases                          |

Server functions depend only on service interfaces (`MembershipService`,
`EventService`, `RosterService`, `AccessService`, `PreferenceService`, `AllocationService`,
`AdmissionService`). Replacing a service means providing a different
`Layer` in `runtime.server.ts`, e.g. `AllocationService.grpcLayer` built on
`@forumkit/sdk`.

## Incremental steps

1. **Shared UI and domain behavior.** Move `src/components/ui.tsx` into
   `@forumkit/ui` (with its CSS tokens) and the pure modules (`domain/allocation`,
   `metrics`, `csv`, `codes`, `phases`) into a reviewed shared package if both
   `apps/web` and the MVP need them. They have no I/O, so this is a move, not a rewrite.
2. **Identity first.** Organizer accounts already use Better Auth. Point the
   MVP at the Identity service's session check (HTTP) instead of the local
   `auth` schema; keep participant/scanner invitation sessions until school
   OIDC exists. Migrate users by re-invitation rather than copying password hashes.
3. **Allocation adapter.** `AllocationService.loadInput` already produces a
   pseudonymous input (opaque UUIDs, ranked topic ids, slot intervals,
   capacities, blocked slots, assignment count, seed). Map it to
   `forumkit.solver.v1` once the solver contract covers these fields; today's
   minimal Protobuf messages do **not** (no slot intervals, blocked slots,
   per-session capacity or diagnostics), so new fields need a reviewed,
   additive proto change. Keep `validateAllocation` on the BFF side as an
   independent check of solver output.
4. **Core adapter per aggregate.** Event structure, roster, preferences,
   allocation runs and admission become Core RPCs one aggregate at a time.
   Suggested order: structure (read-mostly), preferences, allocation runs,
   admission (needs the most careful concurrency semantics:
   idempotent entry, re-entry grants).
5. **Data migration.** Only if any MVP data must survive (it is synthetic,
   so normally: none). Otherwise export via the existing CSV exports and
   re-import. If needed, a one-off script maps `mvp.*` rows to Core tables by
   natural keys (event slug + codes/refs), never by copying UUIDs blindly.

## Equivalence testing

- Run `tests/integration/workflow.test.ts` against both the in-process layer
  and the gRPC adapter layer (the tests only use service interfaces).
- For the solver: feed identical seeded inputs (`domain/fixtures.ts`, the
  1,200 benchmark) to both implementations; require zero `validateAllocation`
  violations and compare metrics. Do not require identical assignments: the
  Rust solver is expected to be better, not equal.
- Keep the Playwright demo flow as the end-to-end acceptance test for each step.

## Mapping notes

| MVP concept                                      | Probable service owner                                  |
| ------------------------------------------------ | ------------------------------------------------------- |
| event, school, room, time_slot, topic, session   | Core                                                    |
| participant (ref + synthetic label)              | Core (pseudonymous); names/contact stay in Identity     |
| invitation, access_session (participant/scanner) | Identity (or Core admission credentials, to be decided) |
| preference_submission/choice                     | Core                                                    |
| allocation_run/assignment                        | Core (persistence) + Solver (computation)               |
| ticket, admission, reentry_grant                 | Core admission                                          |
| organizer user/session                           | Identity                                                |
| organization, org_membership, staff_membership   | Identity (authorization) or Core (to be decided)        |
| Info Point access (invitation kind `infopoint`)  | same owner as scanner credentials                       |

## Sign-in (proposed, not built)

- **Organizers**: SSO via OIDC against the organization's identity provider,
  brokered by the Identity service; Better Auth email/password stays only for
  local demos. Provider choice is open.
- **Participants**: school OIDC where a school offers it, mapped to the
  pseudonymous participant reference; invitation links (current MVP) remain
  the fallback for schools without OIDC.
- **Scanner and Info Point**: device links as today, later possibly
  short-lived credentials issued by an organizer session.
