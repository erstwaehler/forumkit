/**
 * Synthetic demo seeding and the local organizer bootstrap. Uses the same
 * services as the UI, so seeded data passes the same validation.
 *
 * Fails closed outside demo mode: `loadConfig` already rejects production,
 * non-loopback databases and non-`forumkit_mvp*` database names.
 */
import { Effect } from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import { randomCode } from '../domain/codes';
import { type FixtureEvent, syntheticPreferences } from '../domain/fixtures';
import type { createAuth } from './auth.server';
import { AccessService, type IssuedCode } from './services/access.server';
import { MembershipService } from './services/membership.server';
import { RosterService } from './services/roster.server';
import { EventService, type OrganizerActor } from './services/structure.server';

export const DEMO_ORGANIZER_EMAIL = 'orga@demo.invalid';
/** Second organizer in a separate organization, to demonstrate isolation. */
export const DEMO_OTHER_ORGANIZER_EMAIL = 'orga-sued@demo.invalid';

export const DEMO_ORGANIZATIONS = {
  main: { slug: 'demo-netzwerk', name: 'Demo-Netzwerk Erstwählerforen (fiktiv)' },
  other: { slug: 'demo-regionalforum-sued', name: 'Regionalforum Süd e. V. (fiktiv)' },
} as const;

/** Creates the organization if needed and makes the user a member with `role`. */
export const ensureOrganization = (
  org: { readonly slug: string; readonly name: string },
  userId: string,
  role: 'owner' | 'member' = 'owner',
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ id: string }>`INSERT INTO mvp.organization (slug, name)
      VALUES (${org.slug}, ${org.name}) ON CONFLICT (slug) DO UPDATE SET name = excluded.name RETURNING id`;
    const id = rows[0]?.id ?? '';
    yield* sql`INSERT INTO mvp.org_membership (organization_id, user_id, role)
      VALUES (${id}, ${userId}, ${role}) ON CONFLICT (organization_id, user_id) DO UPDATE SET role = excluded.role`;
    return id;
  });

/** Creates (or resets the password of) a local organizer. Signup stays disabled. */
export async function bootstrapOrganizer(
  auth: ReturnType<typeof createAuth>['auth'],
  email: string,
  options: { readonly resetPassword: boolean; readonly name?: string },
): Promise<{ userId: string; password: string | null }> {
  if (!email.endsWith('.invalid')) {
    throw new Error('Demo organizer addresses must use the non-deliverable .invalid domain.');
  }
  const ctx = await auth.$context;
  const existing = await ctx.internalAdapter.findUserByEmail(email);
  // 24 Crockford symbols ≈ 120 bits; grouped for typing.
  const password =
    randomCode(24)
      .match(/.{1,6}/g)
      ?.join('-') ?? randomCode(24);
  if (existing) {
    if (!options.resetPassword) return { userId: existing.user.id, password: null };
    const account = (await ctx.internalAdapter.findAccounts(existing.user.id)).find(
      (a) => a.providerId === 'credential',
    );
    if (account)
      await ctx.internalAdapter.updateAccount(account.id, {
        password: await ctx.password.hash(password),
      });
    else {
      await ctx.internalAdapter.linkAccount({
        userId: existing.user.id,
        providerId: 'credential',
        accountId: existing.user.id,
        password: await ctx.password.hash(password),
      });
    }
    return { userId: existing.user.id, password };
  }
  const user = await ctx.internalAdapter.createUser(
    { email, name: options.name ?? 'Demo-Orga', emailVerified: true },
    { method: 'admin' },
  );
  await ctx.internalAdapter.linkAccount({
    userId: user.id,
    providerId: 'credential',
    accountId: user.id,
    password: await ctx.password.hash(password),
  });
  return { userId: user.id, password };
}

export interface SeedOptions {
  readonly fixture: FixtureEvent;
  readonly organizerUserId: string;
  readonly organizationId: string;
  /** Whether the event collects (synthetic) names; off by default. */
  readonly collectNames?: boolean;
  /** Phase to leave the event in. */
  readonly state: 'draft' | 'preferences_open';
  /** Share of participants that get synthetic preferences (only for preferences_open). */
  readonly responseRate: number;
  /** Participants per school left without preferences/invite usage, for live demos. */
  readonly keepOpenPerSchool: number;
}

export interface SeedResult {
  readonly eventId: string;
  readonly created: boolean;
  readonly participantCodes: ReadonlyArray<IssuedCode & { readonly submitted: boolean }>;
  readonly scannerCode: string | null;
  readonly infopointCode: string | null;
}

export const seedFixture = (options: SeedOptions) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const events = yield* EventService;
    const roster = yield* RosterService;
    const access = yield* AccessService;
    const membership = yield* MembershipService;
    const { fixture } = options;

    const found = (yield* sql<{
      id: string;
    }>`SELECT id FROM mvp.event WHERE slug = ${fixture.slug}`)[0];
    if (found) {
      yield* sql`INSERT INTO mvp.staff_membership (event_id, user_id, role)
        VALUES (${found.id}, ${options.organizerUserId}, 'organizer') ON CONFLICT DO NOTHING`;
      return {
        eventId: found.id,
        created: false,
        participantCodes: [],
        scannerCode: null,
        infopointCode: null,
      } satisfies SeedResult;
    }

    const created = yield* membership.createEvent(options.organizerUserId, {
      organizationId: options.organizationId,
      name: fixture.name,
      slug: fixture.slug,
      timeZone: fixture.timeZone,
      startsOn: fixture.date,
    });
    const actor: OrganizerActor = {
      kind: 'organizer',
      userId: options.organizerUserId,
      eventId: created.id,
      role: created.role,
    };
    const event = (yield* events.structure(created.id)).event;
    yield* events.updateEvent(actor, {
      eventId: event.id,
      version: event.version,
      name: fixture.name,
      venue: fixture.venue,
      timeZone: fixture.timeZone,
      startsOn: fixture.date,
      endsOn: fixture.date,
      preferencesOpenFrom: null,
      preferencesOpenUntil: null,
      preferenceCount: 3,
      assignmentCount: 2,
      marketName: 'Politischer Markt',
      marketLocation: 'Foyer und Schulhof (Demo)',
      collectNames: options.collectNames ?? false,
    });

    for (const slot of fixture.slots) {
      yield* events.saveSlot(actor, {
        eventId: event.id,
        id: null,
        code: slot.code,
        label: slot.label,
        date: fixture.date,
        start: slot.start,
        end: slot.end,
      });
    }
    for (const room of fixture.rooms) {
      yield* events.saveRoom(actor, { eventId: event.id, id: null, ...room });
    }
    for (const topic of fixture.topics) {
      yield* events.saveTopic(actor, { eventId: event.id, id: null, ...topic });
    }
    const structure = yield* events.structure(event.id);
    const slotId = new Map(structure.slots.map((s) => [s.code, s.id]));
    const roomId = new Map(structure.rooms.map((r) => [r.code, r.id]));
    const topicId = new Map(structure.topics.map((t) => [t.code, t.id]));
    for (const school of fixture.schools) {
      yield* events.saveSchool(actor, {
        eventId: event.id,
        id: null,
        // Generated from the name, like in the UI (fixture codes document the result).
        code: '',
        name: school.name,
      });
    }
    for (const [topic, room, slot, capacity] of fixture.sessions) {
      yield* events.saveSession(actor, {
        eventId: event.id,
        id: null,
        topicId: topicId.get(topic) ?? '',
        roomId: roomId.get(room) ?? '',
        slotId: slotId.get(slot) ?? '',
        capacity,
      });
    }
    const generated = (yield* events.structure(event.id)).schools;
    const missing = fixture.schools.filter((f) => !generated.some((g) => g.code === f.code));
    if (missing.length > 0) {
      return yield* Effect.die(new Error('fixture school codes do not match generated codes'));
    }
    yield* roster.generate(actor, new Map(fixture.schools.map((s) => [s.code, s.size])));
    const codes = yield* access.issueParticipantInvites(actor, 'missing');
    const scanner = yield* access.issueStaffInvite(actor, 'scanner', 'Einlass Haupteingang (Demo)');
    const infopoint = yield* access.issueStaffInvite(actor, 'infopoint', 'Info-Point Foyer (Demo)');

    const submitted = new Set<string>();
    if (options.state === 'preferences_open') {
      const fresh = yield* events.structure(event.id);
      yield* events.setPhase(actor, {
        eventId: event.id,
        version: fresh.event.version,
        to: 'preferences_open',
      });
      // Keep the first N participants of each school open for the live demo.
      const keep = new Set<string>();
      const perSchool = new Map<string, number>();
      for (const c of codes) {
        const school = c.ref?.split('-')[0] ?? '';
        const n = perSchool.get(school) ?? 0;
        if (n < options.keepOpenPerSchool && c.participantId) keep.add(c.participantId);
        perSchool.set(school, n + 1);
      }
      const prefs = syntheticPreferences(
        codes.flatMap((c) =>
          c.participantId && !keep.has(c.participantId) ? [c.participantId] : [],
        ),
        fresh.topics.map((t) => t.id),
        3,
        fixture.slug,
        options.responseRate,
      );
      const rows = [...prefs.entries()];
      for (let i = 0; i < rows.length; i += 500) {
        const chunk = rows.slice(i, i + 500);
        yield* sql`INSERT INTO mvp.preference_submission (participant_id, event_id)
          SELECT x::uuid, ${event.id}::uuid FROM unnest(${chunk.map(([id]) => id)}::text[]) AS x`;
        const choices = chunk.flatMap(([pid, topics]) =>
          topics.map((t, rank) => ({ p: pid, t, r: rank + 1 })),
        );
        yield* sql`INSERT INTO mvp.preference_choice (participant_id, event_id, rank, topic_id)
          SELECT x.p::uuid, ${event.id}::uuid, x.r, x.t::uuid
          FROM jsonb_to_recordset(${JSON.stringify(choices)}::jsonb) AS x(p text, t text, r int)`;
        for (const [id] of chunk) submitted.add(id);
      }
    }
    return {
      eventId: event.id,
      created: true,
      participantCodes: codes.map((c) => ({
        ...c,
        submitted: c.participantId ? submitted.has(c.participantId) : false,
      })),
      scannerCode: scanner.code,
      infopointCode: infopoint.code,
    } satisfies SeedResult;
  });
