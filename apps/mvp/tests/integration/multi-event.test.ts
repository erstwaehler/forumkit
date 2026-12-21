/**
 * FK-MVP-002: multiple events, organization roles, teams, Info Point and
 * invitation links. Runs against the isolated test database.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import { smallEvent } from '../../src/domain/fixtures';
import { type AppServices, toResult } from '../../src/server/runtime.server';
import { ensureOrganization, type SeedResult } from '../../src/server/seed.server';
import { AccessService, type StaffActor } from '../../src/server/services/access.server';
import { AdmissionService } from '../../src/server/services/admission.server';
import { MembershipService } from '../../src/server/services/membership.server';
import { PreferenceService } from '../../src/server/services/preferences.server';
import { EventService, type OrganizerActor } from '../../src/server/services/structure.server';
import {
  createUser,
  makeRuntime,
  resetDatabase,
  run,
  runExit,
  seed,
  type TestRuntime,
  testConfig,
  variant,
} from './harness';

let rt: TestRuntime;
let a: SeedResult; // organization of "owner-a"
let b: SeedResult; // organization of "owner-b"
let ownerA: OrganizerActor;

const code = async <A, E>(effect: Effect.Effect<A, E, AppServices>) => {
  const result = toResult(await runExit(rt, effect));
  return result.ok ? 'ok' : result.code;
};

const staff = async (seeded: SeedResult, kind: 'scanner' | 'infopoint'): Promise<StaffActor> => {
  const raw = kind === 'scanner' ? seeded.scannerCode : seeded.infopointCode;
  const { token } = await run(
    rt,
    AccessService.use((s) => s.redeem(raw ?? '')),
  );
  const actor = await run(
    rt,
    AccessService.use((s) => s.resolveStaff(kind, token)),
  );
  if (!actor) throw new Error('staff session not resolved');
  return actor;
};

const orgId = (slug: string) =>
  run(
    rt,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return (yield* sql<{ id: string }>`SELECT id FROM mvp.organization WHERE slug = ${slug}`)[0]
        ?.id;
    }),
  );

beforeAll(async () => {
  testConfig();
  rt = makeRuntime();
  await resetDatabase(rt);
  for (const id of ['owner-a', 'owner-b', 'member-x', 'stranger']) await createUser(rt, id);
  a = await seed(rt, variant(smallEvent, 'me-event-a', 6), 'owner-a');
  b = await seed(rt, variant(smallEvent, 'me-event-b', 4), 'owner-b');
  ownerA = { kind: 'organizer', userId: 'owner-a', eventId: a.eventId, role: 'owner' };
}, 60_000);

afterAll(async () => {
  await rt.dispose();
});

describe('events and organizations', () => {
  test('creating an event requires membership in the target organization', async () => {
    const orgB = (await orgId('org-owner-b')) ?? '';
    const input = {
      organizationId: orgB,
      name: 'Fremde Veranstaltung',
      slug: 'fremd',
      timeZone: 'Europe/Berlin',
      startsOn: '2027-06-01',
    };
    expect(await code(MembershipService.use((s) => s.createEvent('owner-a', input)))).toBe(
      'forbidden',
    );
    const created = await run(
      rt,
      MembershipService.use((s) => s.createEvent('owner-b', { ...input, slug: 'eigen' })),
    );
    expect(created.role).toBe('owner');
    expect(created.phase).toBe('draft');
    // Slugs are unique across the installation.
    expect(
      await code(
        MembershipService.use((s) => s.createEvent('owner-b', { ...input, slug: 'eigen' })),
      ),
    ).toBe('conflict');
  });

  test('members see only events they belong to; owners see all of their organization', async () => {
    const orgA = (await orgId('org-owner-a')) ?? '';
    await run(
      rt,
      ensureOrganization({ slug: 'org-owner-a', name: 'Org owner-a' }, 'member-x', 'member'),
    );
    expect(
      await run(
        rt,
        MembershipService.use((s) => s.events('member-x')),
      ),
    ).toEqual([]);
    const own = await run(
      rt,
      MembershipService.use((s) =>
        s.createEvent('member-x', {
          organizationId: orgA,
          name: 'Von Mitglied',
          slug: 'von-mitglied',
          timeZone: 'Europe/Berlin',
          startsOn: '2027-06-02',
        }),
      ),
    );
    expect(own.role).toBe('organizer');
    expect(
      (
        await run(
          rt,
          MembershipService.use((s) => s.events('member-x')),
        )
      ).map((e) => e.slug),
    ).toEqual(['von-mitglied']);
    // The organization owner sees the member's event too.
    expect(
      await run(
        rt,
        MembershipService.use((s) => s.access('owner-a', own.id)),
      ),
    ).toBe('owner');
    expect(
      await run(
        rt,
        MembershipService.use((s) => s.access('owner-b', own.id)),
      ),
    ).toBeNull();
    expect(
      await run(
        rt,
        MembershipService.use((s) => s.access('stranger', a.eventId)),
      ),
    ).toBeNull();
  });

  test('team: only owners manage members; members gain and lose access', async () => {
    const memberActor: OrganizerActor = { ...ownerA, userId: 'member-x', role: 'organizer' };
    expect(
      await code(MembershipService.use((s) => s.addMember(memberActor, 'stranger@test.invalid'))),
    ).toBe('forbidden');
    expect(
      await code(MembershipService.use((s) => s.addMember(ownerA, 'nobody@test.invalid'))),
    ).toBe('not_found');
    await run(
      rt,
      MembershipService.use((s) => s.addMember(ownerA, 'STRANGER@test.invalid')),
    );
    expect(
      await run(
        rt,
        MembershipService.use((s) => s.access('stranger', a.eventId)),
      ),
    ).toBe('organizer');
    const team = await run(
      rt,
      MembershipService.use((s) => s.team(a.eventId)),
    );
    expect(team.map((m) => [m.userId, m.role])).toContainEqual(['stranger', 'organizer']);
    expect(team.map((m) => [m.userId, m.role])).toContainEqual(['owner-a', 'owner']);
    expect(await code(MembershipService.use((s) => s.removeMember(ownerA, 'owner-a')))).toBe(
      'invalid_input',
    );
    await run(
      rt,
      MembershipService.use((s) => s.removeMember(ownerA, 'stranger')),
    );
    expect(
      await run(
        rt,
        MembershipService.use((s) => s.access('stranger', a.eventId)),
      ),
    ).toBeNull();
  });

  test('archive, restore and delete: owner only, archived first, typed confirmation', async () => {
    const orgB = (await orgId('org-owner-b')) ?? '';
    const ev = await run(
      rt,
      MembershipService.use((s) =>
        s.createEvent('owner-b', {
          organizationId: orgB,
          name: 'Zum Löschen',
          slug: 'zum-loeschen',
          timeZone: 'Europe/Berlin',
          startsOn: '2027-07-01',
        }),
      ),
    );
    const actor: OrganizerActor = {
      kind: 'organizer',
      userId: 'owner-b',
      eventId: ev.id,
      role: 'owner',
    };
    expect(await code(MembershipService.use((s) => s.deleteEvent(actor, 'zum-loeschen')))).toBe(
      'invalid_phase',
    );
    expect(
      await code(MembershipService.use((s) => s.setArchived(actor, ev.version + 5, true))),
    ).toBe('stale');
    await run(
      rt,
      MembershipService.use((s) => s.setArchived(actor, ev.version, true)),
    );
    const archived = (
      await run(
        rt,
        MembershipService.use((s) => s.events('owner-b')),
      )
    ).find((e) => e.id === ev.id);
    expect(archived?.archived).toBe(true);
    expect(
      await code(
        MembershipService.use((s) =>
          s.deleteEvent({ ...actor, role: 'organizer' }, 'zum-loeschen'),
        ),
      ),
    ).toBe('forbidden');
    expect(await code(MembershipService.use((s) => s.deleteEvent(actor, 'falsch')))).toBe(
      'invalid_input',
    );
    await run(
      rt,
      MembershipService.use((s) => s.deleteEvent(actor, 'zum-loeschen')),
    );
    expect(
      await run(
        rt,
        MembershipService.use((s) => s.access('owner-b', ev.id)),
      ),
    ).toBeNull();
  });

  test('deleting a fully populated event removes all of its data', async () => {
    await createUser(rt, 'owner-d');
    const d = await seed(rt, variant(smallEvent, 'me-event-d', 3), 'owner-d');
    const actor: OrganizerActor = {
      kind: 'organizer',
      userId: 'owner-d',
      eventId: d.eventId,
      role: 'owner',
    };
    const version = (
      await run(
        rt,
        EventService.use((s) => s.structure(d.eventId)),
      )
    ).event.version;
    await run(
      rt,
      MembershipService.use((s) => s.setArchived(actor, version, true)),
    );
    await run(
      rt,
      MembershipService.use((s) => s.deleteEvent(actor, 'me-event-d')),
    );
    const left = await run(
      rt,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return (yield* sql<{ n: number }>`SELECT
          (SELECT count(*) FROM mvp.participant WHERE event_id = ${d.eventId})
          + (SELECT count(*) FROM mvp.invitation WHERE event_id = ${d.eventId})
          + (SELECT count(*) FROM mvp.preference_choice WHERE event_id = ${d.eventId})
          + (SELECT count(*) FROM mvp.session WHERE event_id = ${d.eventId})
          + (SELECT count(*) FROM mvp.school WHERE event_id = ${d.eventId}) AS n`)[0]?.n;
      }),
    );
    expect(Number(left)).toBe(0);
  });
});

describe('schools and names', () => {
  test('school codes are generated from the name with collision suffixes', async () => {
    const save = (name: string, c = '') =>
      run(
        rt,
        EventService.use((s) =>
          s.saveSchool(ownerA, { eventId: a.eventId, id: null, code: c, name }),
        ),
      );
    await save('Gymnasium Athenaeum Süd');
    await save('Athenaeum Nord');
    const codes = (
      await run(
        rt,
        EventService.use((s) => s.structure(a.eventId)),
      )
    ).schools.map((s) => s.code);
    // ATHE exists from the fixture.
    expect(codes).toContain('ATHE2');
    expect(codes).toContain('ATHE3');
    expect(
      await code(
        EventService.use((s) =>
          s.saveSchool(ownerA, { eventId: a.eventId, id: null, code: 'ATHE', name: 'X' }),
        ),
      ),
    ).toBe('conflict');
  });

  test('turning name collection off deletes stored names', async () => {
    const st = await run(
      rt,
      EventService.use((s) => s.structure(b.eventId)),
    );
    const ownerB: OrganizerActor = {
      kind: 'organizer',
      userId: 'owner-b',
      eventId: b.eventId,
      role: 'owner',
    };
    const base = {
      eventId: b.eventId,
      name: st.event.name,
      venue: st.event.venue,
      timeZone: st.event.timeZone,
      startsOn: st.event.startsOn,
      endsOn: st.event.endsOn,
      preferencesOpenFrom: null,
      preferencesOpenUntil: null,
      preferenceCount: st.event.preferenceCount,
      assignmentCount: st.event.assignmentCount,
      marketName: st.event.marketName,
      marketLocation: st.event.marketLocation,
      marketCapacity: st.event.marketCapacity,
      solverPolicy: st.event.solverPolicy,
      rankWeights: st.event.rankWeights,
    };
    const on = await run(
      rt,
      EventService.use((s) =>
        s.updateEvent(ownerB, { ...base, version: st.event.version, collectNames: true }),
      ),
    );
    await run(
      rt,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE mvp.participant SET display_label = 'Synthetischer Name' WHERE event_id = ${b.eventId}`;
      }),
    );
    await run(
      rt,
      EventService.use((s) =>
        s.updateEvent(ownerB, { ...base, version: on.version, collectNames: false }),
      ),
    );
    const named = await run(
      rt,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return (yield* sql<{ n: number }>`SELECT count(*)::int AS n FROM mvp.participant
          WHERE event_id = ${b.eventId} AND display_label IS NOT NULL`)[0]?.n;
      }),
    );
    expect(named).toBe(0);
  });
});

describe('Info Point and scanner roles', () => {
  test('Info Point finds people by reference or school, never by name when names are off', async () => {
    const info = await staff(a, 'infopoint');
    const ref = a.participantCodes[0]?.ref ?? '';
    const byRef = await run(
      rt,
      AdmissionService.use((s) => s.infoSearch(info, 'ref', ref.toLowerCase())),
    );
    expect(byRef.hits.map((h) => h.ref)).toEqual([ref]);
    expect(byRef.hits[0]?.name).toBeNull();
    const bySchool = await run(
      rt,
      AdmissionService.use((s) => s.infoSearch(info, 'school', 'ATHE')),
    );
    expect(bySchool.hits.length).toBeGreaterThan(0);
    expect(bySchool.hits.every((h) => h.ref.startsWith('ATHE-'))).toBe(true);
    expect(await code(AdmissionService.use((s) => s.infoSearch(info, 'name', 'Name')))).toBe(
      'invalid_input',
    );
    // LIKE wildcards are literal.
    expect(
      (
        await run(
          rt,
          AdmissionService.use((s) => s.infoSearch(info, 'school', '%')),
        )
      ).hits,
    ).toEqual([]);
  });

  test('Info Point detail shows schedule and pass status, never preferences', async () => {
    const info = await staff(a, 'infopoint');
    const entry = a.participantCodes.find((c) => c.submitted);
    if (!entry?.participantId) throw new Error('fixture');
    const detail = await run(
      rt,
      AdmissionService.use((s) => s.infoDetail(info, entry.participantId ?? '')),
    );
    expect(detail.ref).toBe(entry.ref ?? '');
    expect(detail.pass).toBe('none');
    expect(detail.published).toBe(false);
    // The submitted topics must not appear anywhere in the Info Point payload.
    const { token } = await run(
      rt,
      AccessService.use((s) => s.redeem(entry.code)),
    );
    const p = await run(
      rt,
      AccessService.use((s) => s.resolveParticipant(token)),
    );
    if (!p) throw new Error('participant');
    const prefs = await run(
      rt,
      PreferenceService.use((s) => s.view(p)),
    );
    const json = JSON.stringify(detail);
    for (const id of prefs.current?.topicIds ?? []) expect(json).not.toContain(id);
    expect(json).not.toContain('topicIds');
    // Another event's participant is not found.
    const other = b.participantCodes[0]?.participantId ?? '';
    expect(await code(AdmissionService.use((s) => s.infoDetail(info, other)))).toBe('not_found');
  });

  test('roles are separate: scanner cannot look up, Info Point cannot admit', async () => {
    const info = await staff(a, 'infopoint');
    const scan = await staff(a, 'scanner');
    expect(await code(AdmissionService.use((s) => s.infoSearch(scan, 'ref', 'X')))).toBe(
      'forbidden',
    );
    expect(await code(AdmissionService.use((s) => s.scan(info, 'FKT1:AAAA', 'manual')))).toBe(
      'forbidden',
    );
    // A scanner link redeemed with an Info Point expectation is rejected generically.
    expect(await code(AccessService.use((s) => s.redeem(a.scannerCode ?? '', 'infopoint')))).toBe(
      'invalid_input',
    );
  });

  test('bulk links: "missing" skips people with a usable link; "all" replaces every link', async () => {
    const before = a.participantCodes.length;
    expect(before).toBeGreaterThan(0);
    const missing = await run(
      rt,
      AccessService.use((s) => s.issueParticipantInvites(ownerA, 'missing')),
    );
    // Earlier tests used up or revoked nobody here, so nobody is missing a link.
    expect(missing.length).toBe(0);
    const all = await run(
      rt,
      AccessService.use((s) => s.issueParticipantInvites(ownerA, 'all')),
    );
    expect(all.length).toBeGreaterThanOrEqual(before);
    // Old links stop working.
    expect(await code(AccessService.use((s) => s.redeem(a.participantCodes[1]?.code ?? '')))).toBe(
      'invalid_input',
    );
    expect(await code(AccessService.use((s) => s.redeem(all[1]?.code ?? '')))).toBe('ok');
  });
});
