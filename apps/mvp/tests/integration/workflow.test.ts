import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import { groupCode } from '../../src/domain/codes';
import { rosterTemplate } from '../../src/domain/csv';
import { smallEvent } from '../../src/domain/fixtures';
import type { Phase } from '../../src/domain/phases';
import { type AppServices, toResult } from '../../src/server/runtime.server';
import type { SeedResult } from '../../src/server/seed.server';
import {
  AccessService,
  MAX_REDEMPTIONS,
  type ParticipantActor,
  type StaffActor,
} from '../../src/server/services/access.server';
import { AdmissionService } from '../../src/server/services/admission.server';
import { AllocationService } from '../../src/server/services/allocation.server';
import { MembershipService } from '../../src/server/services/membership.server';
import { PreferenceService } from '../../src/server/services/preferences.server';
import { RosterService } from '../../src/server/services/roster.server';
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
let a: SeedResult; // event A, organizer "orga-a"
let b: SeedResult; // event B, organizer "orga-b"
let orgA: OrganizerActor;
let orgB: OrganizerActor;

const code = async <A, E>(effect: Effect.Effect<A, E, AppServices>) => {
  const result = toResult(await runExit(rt, effect));
  return result.ok ? 'ok' : result.code;
};

const participant = async (seeded: SeedResult, index: number): Promise<ParticipantActor> => {
  const entry = seeded.participantCodes[index];
  if (!entry) throw new Error('missing participant');
  const { token } = await run(
    rt,
    AccessService.use((s) => s.redeem(entry.code, 'participant')),
  );
  const actor = await run(
    rt,
    AccessService.use((s) => s.resolveParticipant(token)),
  );
  if (!actor) throw new Error('session not resolved');
  return actor;
};

const staff = async (seeded: SeedResult, kind: 'scanner' | 'infopoint'): Promise<StaffActor> => {
  const raw = kind === 'scanner' ? seeded.scannerCode : seeded.infopointCode;
  const { token } = await run(
    rt,
    AccessService.use((s) => s.redeem(groupCode(raw ?? ''), kind)),
  );
  const actor = await run(
    rt,
    AccessService.use((s) => s.resolveStaff(kind, token)),
  );
  if (!actor) throw new Error('staff session not resolved');
  return actor;
};
const scanner = (seeded: SeedResult) => staff(seeded, 'scanner');

const eventVersion = async (eventId: string) =>
  (
    await run(
      rt,
      EventService.use((s) => s.structure(eventId)),
    )
  ).event.version;

const setPhase = (actor: OrganizerActor, to: Phase) =>
  run(
    rt,
    EventService.use((s) =>
      Effect.flatMap(s.structure(actor.eventId), (st) =>
        s.setPhase(actor, { eventId: actor.eventId, version: st.event.version, to }),
      ),
    ),
  );

beforeAll(async () => {
  testConfig(); // fails fast if the test database is not configured
  rt = makeRuntime();
  await resetDatabase(rt);
  await createUser(rt, 'orga-a');
  await createUser(rt, 'orga-b');
  a = await seed(rt, variant(smallEvent, 'event-a', 12), 'orga-a');
  b = await seed(rt, variant(smallEvent, 'event-b', 6), 'orga-b');
  orgA = { kind: 'organizer', userId: 'orga-a', eventId: a.eventId, role: 'owner' };
  orgB = { kind: 'organizer', userId: 'orga-b', eventId: b.eventId, role: 'owner' };
}, 60_000);

afterAll(async () => {
  await rt.dispose();
});

describe('access and isolation', () => {
  test('organizer access is scoped to the own organization and events', async () => {
    expect(
      await run(
        rt,
        MembershipService.use((s) => s.access('orga-a', a.eventId)),
      ),
    ).toBe('owner');
    expect(
      await run(
        rt,
        MembershipService.use((s) => s.access('orga-a', b.eventId)),
      ),
    ).toBeNull();
    const listed = await run(
      rt,
      MembershipService.use((s) => s.events('orga-a')),
    );
    expect(listed.map((e) => e.id)).toEqual([a.eventId]);
    // By slug: another organization's event is "not found", same as a missing one.
    expect(await code(MembershipService.use((s) => s.eventBySlug('orga-a', 'event-b')))).toBe(
      'not_found',
    );
    expect(
      await code(MembershipService.use((s) => s.eventBySlug('orga-a', 'does-not-exist'))),
    ).toBe('not_found');
  });

  test('cross-event ids are rejected even with a valid organizer actor', async () => {
    const roomOfB = (
      await run(
        rt,
        EventService.use((s) => s.structure(b.eventId)),
      )
    ).rooms[0];
    if (!roomOfB) throw new Error('fixture');
    expect(
      await code(
        EventService.use((s) => s.saveRoom(orgA, { eventId: a.eventId, ...roomOfB, capacity: 1 })),
      ),
    ).toBe('not_found');
    const after = (
      await run(
        rt,
        EventService.use((s) => s.structure(b.eventId)),
      )
    ).rooms[0];
    expect(after?.capacity).toBe(roomOfB.capacity);
  });

  test('invitation links: wrong role, malformed, revoked and exhausted are rejected generically', async () => {
    const entry = a.participantCodes[5];
    if (!entry?.participantId) throw new Error('fixture');
    expect(await code(AccessService.use((s) => s.redeem(entry.code, 'scanner')))).toBe(
      'invalid_input',
    );
    expect(await code(AccessService.use((s) => s.redeem('NOT-A-CODE')))).toBe('invalid_input');
    const { token, kind } = await run(
      rt,
      AccessService.use((s) => s.redeem(entry.code.toLowerCase())),
    );
    expect(kind).toBe('participant');
    expect(
      await run(
        rt,
        AccessService.use((s) => s.resolveParticipant(token)),
      ),
    ).not.toBeNull();
    const [issued] = await run(
      rt,
      AccessService.use((s) => s.issueParticipantInvites(orgA, [entry.participantId ?? ''])),
    );
    // Re-issuing revokes the old code and ends its sessions.
    expect(
      await run(
        rt,
        AccessService.use((s) => s.resolveParticipant(token)),
      ),
    ).toBeNull();
    expect(await code(AccessService.use((s) => s.redeem(entry.code)))).toBe('invalid_input');
    if (!issued) throw new Error('not issued');
    for (let i = 0; i < MAX_REDEMPTIONS.participant; i++)
      await run(
        rt,
        AccessService.use((s) => s.redeem(issued.code)),
      );
    expect(await code(AccessService.use((s) => s.redeem(issued.code)))).toBe('invalid_input');
    // Revoking a person's link ends it and every session created from it.
    const [again] = await run(
      rt,
      AccessService.use((s) => s.issueParticipantInvites(orgA, [entry.participantId ?? ''])),
    );
    const fresh = await run(
      rt,
      AccessService.use((s) => s.redeem(again?.code ?? '')),
    );
    await run(
      rt,
      AccessService.use((s) => s.revokeParticipantInvites(orgA, entry.participantId ?? '')),
    );
    expect(
      await run(
        rt,
        AccessService.use((s) => s.resolveParticipant(fresh.token)),
      ),
    ).toBeNull();
    expect(await code(AccessService.use((s) => s.redeem(again?.code ?? '')))).toBe('invalid_input');
    expect(
      await code(
        AccessService.use((s) => s.revokeParticipantInvites(orgB, entry.participantId ?? '')),
      ),
    ).toBe('not_found');
    // Other organizers cannot issue for this participant.
    expect(
      await code(
        AccessService.use((s) => s.issueParticipantInvites(orgB, [entry.participantId ?? ''])),
      ),
    ).toBe('not_found');
  });

  test('a participant only ever sees their own label and choices', async () => {
    const p0 = await participant(a, 0);
    const p1 = await participant(a, 1);
    const v0 = await run(
      rt,
      PreferenceService.use((s) => s.view(p0)),
    );
    const v1 = await run(
      rt,
      PreferenceService.use((s) => s.view(p1)),
    );
    // Names are not collected by default: participants are shown by reference.
    expect(v0.participantLabel).toBe(a.participantCodes[0]?.ref ?? '');
    expect(v1.participantLabel).toBe(a.participantCodes[1]?.ref ?? '');
    expect(JSON.stringify(v0)).not.toContain(a.participantCodes[1]?.ref ?? '##');
  });
});

describe('preferences', () => {
  test('validates count, duplicates and event membership; atomic and idempotent', async () => {
    const p = await participant(a, 0); // kept open by the seed
    const view = await run(
      rt,
      PreferenceService.use((s) => s.view(p)),
    );
    expect(view.window).toBe('open');
    const ids = view.topics.map((t) => t.id);
    const topicOfB =
      (
        await run(
          rt,
          EventService.use((s) => s.structure(b.eventId)),
        )
      ).topics[0]?.id ?? '';
    const submit = (topicIds: string[], rev: number) =>
      PreferenceService.use((s) => s.submit(p, topicIds, rev));
    expect(await code(submit(ids.slice(0, 2), 0))).toBe('invalid_input');
    expect(await code(submit([ids[0] ?? '', ids[0] ?? '', ids[1] ?? ''], 0))).toBe('invalid_input');
    expect(await code(submit([ids[0] ?? '', ids[1] ?? '', topicOfB], 0))).toBe('invalid_input');
    const choice = ids.slice(0, 3);
    // Concurrent identical first submissions: one revision, both succeed.
    const results = await Promise.all([run(rt, submit(choice, 0)), run(rt, submit(choice, 0))]);
    expect(results.map((r) => r.revision).sort()).toEqual([1, 1]);
    expect(results.filter((r) => r.unchanged)).toHaveLength(1);
    // Edit with the right revision.
    const edited = await run(rt, submit([ids[2] ?? '', ids[1] ?? '', ids[0] ?? ''], 1));
    expect(edited.revision).toBe(2);
    // Stale edit with a different choice is rejected.
    expect(await code(submit([ids[3] ?? '', ids[1] ?? '', ids[0] ?? ''], 1))).toBe('stale');
    const stored = await run(
      rt,
      PreferenceService.use((s) => s.view(p)),
    );
    expect(stored.current?.topicIds).toEqual([ids[2] ?? '', ids[1] ?? '', ids[0] ?? '']);
  });

  test('stats are aggregates computed from stored submissions', async () => {
    const stats = await run(
      rt,
      PreferenceService.use((s) => s.stats(a.eventId)),
    );
    const submittedInDb = await run(
      rt,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return (yield* sql<{ n: number }>`SELECT count(*)::int AS n FROM mvp.preference_submission
          WHERE event_id = ${a.eventId} AND revision > 0`)[0]?.n;
      }),
    );
    expect(stats.submitted).toBe(submittedInDb ?? -1);
    expect(stats.participants).toBe(smallEvent.schools.length * 12);
    const firstChoices = stats.topics.reduce((sum, t) => sum + (t.byRank[0] ?? 0), 0);
    expect(firstChoices).toBe(stats.submitted);
  });
});

describe('roster import', () => {
  test('invalid rows abort the whole import; valid import commits atomically', async () => {
    const before = (
      await run(
        rt,
        RosterService.use((s) => s.list(a.eventId, '', 0)),
      )
    ).total;
    const bad = 'schule,referenz\nATHE,X-1\nNOPE,X-2\nATHE,X-1\nATHE,=CMD()\n';
    // Names are not collected by default: a name column is refused outright.
    const named = await run(
      rt,
      RosterService.use((s) => s.preview(a.eventId, 'schule,referenz,name\nATHE,N-1,Name\n')),
    );
    expect(named.validRows).toBe(0);
    expect(named.errors[0]?.line).toBe(1);
    const preview = await run(
      rt,
      RosterService.use((s) => s.preview(a.eventId, bad)),
    );
    expect(preview.validRows).toBe(1);
    expect(preview.errors.map((e) => e.line)).toEqual([3, 4, 5]);
    expect(await code(RosterService.use((s) => s.commit(orgA, bad)))).toBe('invalid_input');
    expect(
      (
        await run(
          rt,
          RosterService.use((s) => s.list(a.eventId, '', 0)),
        )
      ).total,
    ).toBe(before);
    expect(
      await run(
        rt,
        RosterService.use((s) => s.commit(orgA, rosterTemplate(false))),
      ),
    ).toEqual({ inserted: 2 });
    // Re-importing the same explicit reference is detected as a duplicate.
    expect(await code(RosterService.use((s) => s.commit(orgA, rosterTemplate(false))))).toBe(
      'invalid_input',
    );
    expect(await code(RosterService.use((s) => s.preview(a.eventId, 'x'.repeat(600_000))))).toBe(
      'invalid_input',
    );
  });
});

describe('phases, allocation and publication', () => {
  test('invalid transitions are rejected and generation needs closed preferences', async () => {
    expect(
      await code(
        EventService.use((s) =>
          s.setPhase(orgA, { eventId: a.eventId, version: 1, to: 'admission' }),
        ),
      ),
    ).toBe('stale');
    const version = await eventVersion(a.eventId);
    expect(
      await code(
        EventService.use((s) => s.setPhase(orgA, { eventId: a.eventId, version, to: 'admission' })),
      ),
    ).toBe('invalid_phase');
    expect(await code(AllocationService.use((s) => s.generate(orgA, 'seed-1')))).toBe(
      'invalid_phase',
    );
  });

  test('generate → review → stale move rejected → valid move → publish; edits blocked after', async () => {
    await setPhase(orgA, 'preferences_closed');
    const p = await participant(a, 1);
    const view = await run(
      rt,
      PreferenceService.use((s) => s.view(p)),
    );
    expect(view.window).toBe('closed');
    expect(
      await code(
        PreferenceService.use((s) =>
          s.submit(
            p,
            view.topics.slice(0, 3).map((t) => t.id),
            0,
          ),
        ),
      ),
    ).toBe('invalid_phase');

    const { runId } = await run(
      rt,
      AllocationService.use((s) => s.generate(orgA, 'seed-1')),
    );
    const again = await run(
      rt,
      AllocationService.use((s) => s.generate(orgA, 'seed-1')),
    );
    const d1 = await run(
      rt,
      AllocationService.use((s) => s.detail(a.eventId, runId)),
    );
    const d2 = await run(
      rt,
      AllocationService.use((s) => s.detail(a.eventId, again.runId)),
    );
    // Reproducible: same plan (topic, room, round, load) and the same metrics.
    // Session ids are fresh per run, so they are compared by content.
    const shape = (d: typeof d1) =>
      d.sessions.map((x) => `${x.topicId}|${x.roomId}|${x.slotId}|${x.assigned}`).sort();
    const metricsWithoutIds = (d: typeof d1) => ({
      ...d.metrics,
      sessions: d.metrics.sessions.map(({ sessionId: _, ...rest }) => rest),
    });
    expect(shape(d1)).toEqual(shape(d2));
    expect(metricsWithoutIds(d1)).toEqual(metricsWithoutIds(d2));
    // Planned after voting: every topic is offered at most its limit (default once).
    for (const t of d1.topics) expect(t.offered).toBeLessThanOrEqual(t.maxOfferings);
    expect(d1.summary?.feasibility).toBe('complete');
    expect(d1.violations).toBe(0);
    expect(d1.metrics.conflicts).toBe(0);
    expect(d1.metrics.complete.count).toBe(d1.metrics.participants);

    // Another organizer cannot read or edit this run.
    expect(await code(AllocationService.use((s) => s.detail(b.eventId, runId)))).toBe('not_found');

    const ref = a.participantCodes[2]?.ref ?? '';
    const plan = await run(
      rt,
      AllocationService.use((s) => s.participantPlan(a.eventId, runId, ref)),
    );
    const slot = plan.slots.find(
      (s) =>
        s.current &&
        s.options.some((o) => !o.blockedReason && o.sessionId !== s.current?.sessionId),
    );
    if (!slot) throw new Error('no movable slot');
    const target = slot.options.find(
      (o) => !o.blockedReason && o.sessionId !== slot.current?.sessionId,
    );
    const move = (revision: number, sessionId: string | null) =>
      AllocationService.use((s) =>
        s.move(orgA, {
          runId,
          revision,
          participantId: plan.participant.id,
          slotId: slot.slotId,
          sessionId,
        }),
      );
    expect(await code(move(99, target?.sessionId ?? null))).toBe('stale');
    // Concurrent moves with the same revision: exactly one wins.
    const both = await Promise.all([
      runExit(rt, move(d1.run.revision, target?.sessionId ?? null)),
      runExit(rt, move(d1.run.revision, slot.current?.sessionId ?? null)),
    ]);
    const outcomes = both
      .map((e) => toResult(e))
      .map((r) => (r.ok ? 'ok' : r.code))
      .sort();
    expect(outcomes).toEqual(['ok', 'stale']);

    // A full session cannot be overbooked by a manual move.
    const fresh = await run(
      rt,
      AllocationService.use((s) => s.detail(a.eventId, runId)),
    );
    const full = fresh.sessions.find((s) => s.slotId === slot.slotId && s.assigned >= s.capacity);
    if (full) expect(await code(move(fresh.run.revision, full.id))).toBe('conflict');

    const after = await run(
      rt,
      AllocationService.use((s) => s.detail(a.eventId, runId)),
    );
    expect(after.violations).toBe(0);

    await run(
      rt,
      AllocationService.use((s) => s.publish(orgA, runId, after.run.revision)),
    );
    const runs = await run(
      rt,
      AllocationService.use((s) => s.runs(a.eventId)),
    );
    expect(runs.filter((r) => r.status === 'published')).toHaveLength(1);
    expect(runs.find((r) => r.id === again.runId)?.status).toBe('draft');

    const room = (
      await run(
        rt,
        EventService.use((s) => s.structure(a.eventId)),
      )
    ).rooms[0];
    if (!room) throw new Error('fixture');
    expect(
      await code(
        EventService.use((s) => s.saveRoom(orgA, { eventId: a.eventId, ...room, capacity: 1 })),
      ),
    ).toBe('invalid_phase');
    expect(await code(RosterService.use((s) => s.generate(orgA, 1)))).toBe('invalid_phase');
    expect(
      await code(
        AllocationService.use((s) =>
          s.move(orgA, {
            runId,
            revision: after.run.revision + 1,
            participantId: plan.participant.id,
            slotId: slot.slotId,
            sessionId: null,
          }),
        ),
      ),
    ).toBe('invalid_phase');
  });

  test('publication is rejected when inputs changed since generation', async () => {
    await setPhase(orgB, 'preferences_closed');
    const { runId } = await run(
      rt,
      AllocationService.use((s) => s.generate(orgB, 'b')),
    );
    await run(
      rt,
      RosterService.use((s) => s.generate(orgB, 1)),
    );
    const detail = await run(
      rt,
      AllocationService.use((s) => s.detail(b.eventId, runId)),
    );
    expect(detail.run.stale).toBe(true);
    expect(
      await code(AllocationService.use((s) => s.publish(orgB, runId, detail.run.revision))),
    ).toBe('conflict');
  });
});

describe('schedule, pass and admission', () => {
  test('participant sees only their published schedule and a stable opaque pass', async () => {
    const p = await participant(a, 3);
    const schedule = await run(
      rt,
      AdmissionService.use((s) => s.schedule(p)),
    );
    expect(schedule.published).toBe(true);
    expect(schedule.items.filter((i) => i.kind === 'session')).toHaveLength(2);
    const pass1 = await run(
      rt,
      AdmissionService.use((s) => s.pass(p, testConfig().ticketSecret)),
    );
    const pass2 = await run(
      rt,
      AdmissionService.use((s) => s.pass(p, testConfig().ticketSecret)),
    );
    expect(pass1.qrPayload).toBe(pass2.qrPayload);
    expect(pass1.qrPayload).toMatch(/^FKT1:[0-9A-HJKMNP-TV-Z]{25}$/);
    expect(pass1.qrPayload).not.toContain(a.participantCodes[3]?.ref ?? '##');
  });

  test('scanner: not open, concurrent duplicates, re-entry, revoked, invalid and wrong event', async () => {
    const p = await participant(a, 4);
    const pass = await run(
      rt,
      AdmissionService.use((s) => s.pass(p, testConfig().ticketSecret)),
    );
    const scan = await scanner(a);
    const payload = pass.qrPayload ?? '';
    const doScan = (input: string, method: 'qr' | 'manual' = 'qr') =>
      AdmissionService.use((s) => s.scan(scan, input, method));
    expect((await run(rt, doScan(payload))).status).toBe('not_open');

    await setPhase(orgA, 'admission');
    const results = await Promise.all(Array.from({ length: 8 }, () => run(rt, doScan(payload))));
    expect(results.filter((r) => r.status === 'admitted')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'already_admitted')).toHaveLength(7);
    expect(results[0]?.participant?.label).toBe(a.participantCodes[4]?.ref ?? '');
    // Manual entry of the grouped display code works the same way.
    expect((await run(rt, doScan(pass.displayCode ?? '', 'manual'))).status).toBe(
      'already_admitted',
    );

    const ref = a.participantCodes[4]?.ref ?? '';
    await run(
      rt,
      AdmissionService.use((s) => s.grantReentry(orgA, ref)),
    );
    const re = await Promise.all([run(rt, doScan(payload)), run(rt, doScan(payload))]);
    expect(re.map((r) => r.status).sort()).toEqual(['already_admitted', 'reentry']);

    await run(
      rt,
      AdmissionService.use((s) => s.revokeTicket(orgA, ref)),
    );
    expect((await run(rt, doScan(payload))).status).toBe('revoked');
    expect((await run(rt, doScan('FKT1:AAAAAAAAAAAAAAAAAAAAAAAAA'))).status).toBe('invalid');
    expect((await run(rt, doScan('garbage'))).status).toBe('invalid');

    // A scanner of event B learns nothing about event A's ticket.
    const other = await participant(a, 6);
    const otherPass = await run(
      rt,
      AdmissionService.use((s) => s.pass(other, testConfig().ticketSecret)),
    );
    const scanB = await scanner(b);
    await setPhase(orgB, 'preferences_open'); // keep B unpublished: not_open dominates
    const wrong = await run(
      rt,
      AdmissionService.use((s) => s.scan(scanB, otherPass.qrPayload ?? '', 'qr')),
    );
    expect(['not_open', 'wrong_event']).toContain(wrong.status);
    expect(wrong.participant).toBeNull();

    const overview = await run(
      rt,
      AdmissionService.use((s) => s.overview(a.eventId)),
    );
    expect(overview.admitted).toBe(1);
    expect(overview.reentries).toBe(1);
  });

  test('wrong-event tickets during admission disclose nothing', async () => {
    // Event C goes all the way to admission; event A's ticket must be "wrong_event" there.
    await createUser(rt, 'orga-c');
    const c = await seed(rt, variant(smallEvent, 'event-c', 4), 'orga-c');
    const orgC: OrganizerActor = {
      kind: 'organizer',
      userId: 'orga-c',
      eventId: c.eventId,
      role: 'owner',
    };
    await setPhase(orgC, 'preferences_closed');
    const { runId } = await run(
      rt,
      AllocationService.use((s) => s.generate(orgC, 'c')),
    );
    const d = await run(
      rt,
      AllocationService.use((s) => s.detail(c.eventId, runId)),
    );
    await run(
      rt,
      AllocationService.use((s) => s.publish(orgC, runId, d.run.revision)),
    );
    await setPhase(orgC, 'admission');
    const pA = await participant(a, 7);
    const passA = await run(
      rt,
      AdmissionService.use((s) => s.pass(pA, testConfig().ticketSecret)),
    );
    const scanC = await scanner(c);
    const result = await run(
      rt,
      AdmissionService.use((s) => s.scan(scanC, passA.qrPayload ?? '', 'qr')),
    );
    expect(result).toEqual({ status: 'wrong_event', participant: null, admittedAt: null });
  });

  test('data persists across a runtime restart', async () => {
    const before = await run(
      rt,
      AdmissionService.use((s) => s.overview(a.eventId)),
    );
    await rt.dispose();
    rt = makeRuntime();
    const after = await run(
      rt,
      AdmissionService.use((s) => s.overview(a.eventId)),
    );
    expect(after).toEqual(before);
    const runs = await run(
      rt,
      AllocationService.use((s) => s.runs(a.eventId)),
    );
    expect(runs.some((r) => r.status === 'published')).toBe(true);
  });
});
