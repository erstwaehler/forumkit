import { describe, expect, test } from 'bun:test';
import {
  type AllocationInput,
  type AllocationSession,
  allocate,
  stableHash,
  validateAllocation,
} from '../../src/domain/allocation';
import {
  type FixtureEvent,
  largeEvent,
  smallEvent,
  syntheticPreferences,
} from '../../src/domain/fixtures';
import { computeMetrics } from '../../src/domain/metrics';

const hour = 3_600_000;

function inputFromFixture(
  fixture: FixtureEvent,
  seed = 'test-seed',
  responseRate = 0.9,
): AllocationInput {
  const toMs = (hhmm: string) => {
    const [h, m] = hhmm.split(':').map(Number);
    return ((h ?? 0) * 60 + (m ?? 0)) * 60_000;
  };
  const slots = fixture.slots.map((s) => ({
    id: s.code,
    startsAt: toMs(s.start),
    endsAt: toMs(s.end),
  }));
  const sessions: AllocationSession[] = fixture.sessions.map(([topic, room, slot, capacity]) => ({
    id: `${topic}@${room}@${slot}`,
    topicId: topic,
    slotId: slot,
    capacity,
  }));
  const participants = fixture.schools.flatMap((school) =>
    Array.from({ length: fixture.participantsPerSchool }, (_, i) => ({
      id: `${school.code}-${String(i + 1).padStart(4, '0')}`,
      school: school.code,
      market: school.marketSlot,
    })),
  );
  const prefs = syntheticPreferences(
    participants.map((p) => p.id),
    fixture.topics.map((t) => t.code),
    3,
    seed,
    responseRate,
  );
  return {
    slots,
    sessions,
    participants: participants.map((p) => ({
      id: p.id,
      preferences: prefs.get(p.id) ?? [],
      blockedSlotIds: p.market ? [p.market] : [],
    })),
    assignmentCount: 2,
    seed,
  };
}

function seededInputs(count: number) {
  // Small random instances generated deterministically for property-style tests.
  const cases: AllocationInput[] = [];
  for (let c = 0; c < count; c++) {
    let h = stableHash(`case-${c}`);
    const rnd = (n: number) => {
      h = stableHash(`${h}`);
      return h % n;
    };
    const slotCount = 2 + rnd(3);
    const slots = Array.from({ length: slotCount }, (_, i) => ({
      id: `s${i}`,
      // Occasionally overlapping slots.
      startsAt: i * hour - (rnd(4) === 0 ? hour / 2 : 0),
      endsAt: i * hour + hour - 1,
    }));
    const topicCount = 2 + rnd(5);
    const sessions = Array.from({ length: 2 + rnd(10) }, (_, i) => ({
      id: `x${i}`,
      topicId: `t${rnd(topicCount)}`,
      slotId: `s${rnd(slotCount)}`,
      capacity: 1 + rnd(8),
    }));
    const participants = Array.from({ length: 1 + rnd(40) }, (_, i) => {
      const prefs = new Set<string>();
      const n = rnd(4);
      for (let j = 0; j < n; j++) prefs.add(`t${rnd(topicCount)}`);
      return {
        id: `p${i}`,
        preferences: [...prefs],
        blockedSlotIds: rnd(3) === 0 ? [`s${rnd(slotCount)}`] : [],
      };
    });
    cases.push({ slots, sessions, participants, assignmentCount: 1 + rnd(3), seed: `seed-${c}` });
  }
  return cases;
}

describe('allocate', () => {
  test('small fixture: everyone gets two distinct, non-overlapping, non-market sessions', () => {
    const input = inputFromFixture(smallEvent);
    const result = allocate(input);
    expect(validateAllocation(input, result.assignments)).toEqual([]);
    expect(result.unassigned).toEqual([]);
    expect(result.assignments.length).toBe(input.participants.length * 2);
  });

  test('is reproducible for the same seed and input order', () => {
    const input = inputFromFixture(smallEvent, 'repro');
    const shuffled = {
      ...input,
      participants: [...input.participants].reverse(),
      sessions: [...input.sessions].reverse(),
    };
    expect(allocate(input)).toEqual(allocate(input));
    expect(allocate(shuffled).assignments).toEqual(allocate(input).assignments);
  });

  test('different seeds may change tie-breaks but never validity', () => {
    for (const seed of ['a', 'b', 'c']) {
      const input = { ...inputFromFixture(smallEvent, 'prefs'), seed };
      expect(validateAllocation(input, allocate(input).assignments)).toEqual([]);
    }
  });

  test('property: hard constraints hold on 300 generated instances', () => {
    for (const input of seededInputs(300)) {
      const result = allocate(input);
      expect(validateAllocation(input, result.assignments)).toEqual([]);
      // Unassigned report is consistent with the assignments.
      const counts = new Map<string, number>();
      for (const a of result.assignments)
        counts.set(a.participantId, (counts.get(a.participantId) ?? 0) + 1);
      for (const p of input.participants) {
        const missing = input.assignmentCount - (counts.get(p.id) ?? 0);
        const reported = result.unassigned.find((u) => u.participantId === p.id);
        if (missing > 0) expect(reported?.missing).toBe(missing);
        else expect(reported).toBeUndefined();
      }
      // Assignment rank matches the participant's preference list.
      for (const a of result.assignments) {
        const p = input.participants.find((x) => x.id === a.participantId);
        const index = p?.preferences.indexOf(a.topicId) ?? -1;
        expect(a.preferenceRank).toBe(index === -1 ? null : index + 1);
      }
    }
  });

  test('insufficient capacity reports unassigned participants instead of overbooking', () => {
    const input: AllocationInput = {
      slots: [
        { id: 's1', startsAt: 0, endsAt: hour },
        { id: 's2', startsAt: hour, endsAt: 2 * hour },
      ],
      sessions: [
        { id: 'a1', topicId: 'A', slotId: 's1', capacity: 2 },
        { id: 'b2', topicId: 'B', slotId: 's2', capacity: 2 },
      ],
      participants: ['p1', 'p2', 'p3'].map((id) => ({
        id,
        preferences: ['A', 'B'],
        blockedSlotIds: [],
      })),
      assignmentCount: 2,
      seed: 'x',
    };
    const result = allocate(input);
    expect(validateAllocation(input, result.assignments)).toEqual([]);
    expect(result.assignments.length).toBe(4);
    expect(result.unassigned.reduce((sum, u) => sum + u.missing, 0)).toBe(2);
    expect(result.unassigned.every((u) => u.reason === 'capacity_exhausted')).toBe(true);
    expect(result.diagnostics).toContainEqual({
      kind: 'total_capacity_shortfall',
      seats: 4,
      required: 6,
    });
  });

  test('market slot blocks overlapping sessions and is diagnosed when slots run out', () => {
    const input: AllocationInput = {
      slots: [
        { id: 's1', startsAt: 0, endsAt: hour },
        { id: 's2', startsAt: hour, endsAt: 2 * hour },
      ],
      sessions: [
        { id: 'a1', topicId: 'A', slotId: 's1', capacity: 5 },
        { id: 'b2', topicId: 'B', slotId: 's2', capacity: 5 },
      ],
      participants: [{ id: 'p1', preferences: ['A', 'B'], blockedSlotIds: ['s1'] }],
      assignmentCount: 2,
      seed: 'x',
    };
    const result = allocate(input);
    expect(result.assignments.map((a) => a.sessionId)).toEqual(['b2']);
    expect(result.unassigned[0]?.reason).toBe('not_enough_available_slots');
  });

  test('never assigns a topic twice even if it runs in several slots', () => {
    const input: AllocationInput = {
      slots: [
        { id: 's1', startsAt: 0, endsAt: hour },
        { id: 's2', startsAt: hour, endsAt: 2 * hour },
      ],
      sessions: [
        { id: 'a1', topicId: 'A', slotId: 's1', capacity: 5 },
        { id: 'a2', topicId: 'A', slotId: 's2', capacity: 5 },
      ],
      participants: [{ id: 'p1', preferences: ['A'], blockedSlotIds: [] }],
      assignmentCount: 2,
      seed: 'x',
    };
    const result = allocate(input);
    expect(result.assignments).toHaveLength(1);
    expect(result.unassigned[0]?.reason).toBe('not_enough_distinct_topics');
  });

  test('relocation keeps first choices when a same-topic session has room elsewhere', () => {
    // p1 can only attend s1 (market in s2). Topic A runs in s1 (cap 1) and s2 (cap 1).
    // Whoever is processed first must not block p1 from A in s1.
    const input: AllocationInput = {
      slots: [
        { id: 's1', startsAt: 0, endsAt: hour },
        { id: 's2', startsAt: hour, endsAt: 2 * hour },
      ],
      sessions: [
        { id: 'a1', topicId: 'A', slotId: 's1', capacity: 1 },
        { id: 'a2', topicId: 'A', slotId: 's2', capacity: 1 },
      ],
      participants: [
        { id: 'p1', preferences: ['A'], blockedSlotIds: ['s2'] },
        { id: 'p2', preferences: ['A'], blockedSlotIds: [] },
      ],
      assignmentCount: 1,
      seed: 'x',
    };
    for (const seed of ['x', 'y', 'z', 'w']) {
      const result = allocate({ ...input, seed });
      expect(result.unassigned).toEqual([]);
      expect(result.assignments.every((a) => a.preferenceRank === 1)).toBe(true);
    }
  });
});

describe('metrics', () => {
  test('uses explicit denominators and counts from assignments', () => {
    const input: AllocationInput = {
      slots: [
        { id: 's1', startsAt: 0, endsAt: hour },
        { id: 's2', startsAt: hour, endsAt: 2 * hour },
      ],
      sessions: [
        { id: 'a1', topicId: 'A', slotId: 's1', capacity: 2 },
        { id: 'b2', topicId: 'B', slotId: 's2', capacity: 2 },
        { id: 'c2', topicId: 'C', slotId: 's2', capacity: 2 },
      ],
      participants: [
        { id: 'p1', preferences: ['A', 'B', 'C'], blockedSlotIds: [] },
        { id: 'p2', preferences: ['C'], blockedSlotIds: [] },
        { id: 'p3', preferences: [], blockedSlotIds: [] },
      ],
      assignmentCount: 2,
      seed: 'x',
    };
    const assignments = [
      { participantId: 'p1', sessionId: 'a1', topicId: 'A' },
      { participantId: 'p1', sessionId: 'c2', topicId: 'C' },
      { participantId: 'p2', sessionId: 'b2', topicId: 'B' },
      { participantId: 'p3', sessionId: 'a1', topicId: 'A' },
    ];
    const m = computeMetrics(input, assignments);
    expect(m.responded).toEqual({ count: 2, of: 3 });
    expect(m.firstChoice).toEqual({ count: 1, of: 2 });
    expect(m.secondChoice).toEqual({ count: 0, of: 1 });
    expect(m.anyChoice).toEqual({ count: 1, of: 2 });
    expect(m.allFromPreferences).toEqual({ count: 1, of: 2 });
    expect(m.complete).toEqual({ count: 1, of: 3 });
    expect(m.partiallyAssigned).toBe(2);
    expect(m.unassigned).toBe(0);
    expect(m.seats).toEqual({ count: 4, of: 6 });
    expect(m.conflicts).toBe(0);
    expect(m.assignmentsByRank).toEqual([
      { rank: 1, count: 1 },
      { rank: 3, count: 1 },
      { rank: null, count: 2 },
    ]);
  });

  test('counts conflicts from an invalid assignment set', () => {
    const input = inputFromFixture(smallEvent);
    const first = input.participants[0];
    const session = input.sessions[0];
    if (!first || !session) throw new Error('fixture');
    const m = computeMetrics(input, [
      { participantId: first.id, sessionId: session.id, topicId: session.topicId },
      { participantId: first.id, sessionId: session.id, topicId: session.topicId },
    ]);
    expect(m.conflicts).toBeGreaterThan(0);
  });
});

describe('large fixture', () => {
  test('1,200 participants: valid, complete and mostly preferred', () => {
    const input = inputFromFixture(largeEvent, 'bench');
    expect(input.participants).toHaveLength(1200);
    const result = allocate(input);
    expect(validateAllocation(input, result.assignments)).toEqual([]);
    expect(result.unassigned).toEqual([]);
    const m = computeMetrics(input, result.assignments);
    expect(m.complete.count).toBe(1200);
    expect(m.anyChoice.count / m.anyChoice.of).toBeGreaterThan(0.9);
  });
});
