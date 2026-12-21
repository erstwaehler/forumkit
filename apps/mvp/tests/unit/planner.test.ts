import { describe, expect, test } from 'bun:test';
import { stableHash, validateAllocation } from '../../src/domain/allocation';
import { largeEvent, smallEvent, syntheticPreferences } from '../../src/domain/fixtures';
import {
  compareScores,
  explainParticipant,
  type PlanInput,
  plan,
  validatePlan,
} from '../../src/domain/planner';

const toMs = (hhmm: string) => {
  const [h = 0, m = 0] = hhmm.split(':').map(Number);
  return (h * 60 + m) * 60_000;
};

function fromFixture(
  fixture: typeof smallEvent,
  options: { maxOfferings?: number; seed?: string; responseRate?: number } = {},
): PlanInput {
  const people = fixture.schools.flatMap((s) =>
    Array.from({ length: s.size }, (_, i) => `${s.code}-${String(i + 1).padStart(4, '0')}`),
  );
  const prefs = syntheticPreferences(
    people,
    fixture.topics.map((t) => t.code),
    3,
    options.seed ?? 'unit',
    options.responseRate ?? 0.9,
  );
  return {
    slots: fixture.slots.map((s) => ({ id: s.code, startsAt: toMs(s.start), endsAt: toMs(s.end) })),
    rooms: fixture.rooms.map((r) => ({ id: r.code, capacity: r.capacity, unavailableSlotIds: [] })),
    topics: fixture.topics.map((t) => ({ id: t.code, maxOfferings: options.maxOfferings ?? 1 })),
    participants: people.map((id) => ({
      id,
      preferences: prefs.get(id) ?? [],
      blockedSlotIds: [],
    })),
    fixed: [],
    assignmentCount: 2,
    seed: options.seed ?? 'unit',
    policy: { mode: 'lexicographic' },
    marketCapacity: null,
  };
}

function allViolations(input: PlanInput, result: ReturnType<typeof plan>) {
  return [
    ...validatePlan(input, result.offerings),
    ...validateAllocation(
      {
        slots: input.slots,
        sessions: result.offerings.map((o) => ({
          id: o.id,
          topicId: o.topicId,
          slotId: o.slotId,
          capacity: o.capacity,
        })),
        participants: input.participants,
        assignmentCount: input.assignmentCount,
      },
      result.allocation.assignments,
    ),
  ];
}

/** Small random instances: rooms, availability, repeat limits, fixed offerings, wishes. */
function randomInput(seed: number): PlanInput {
  let h = seed;
  const rnd = () => {
    h = stableHash(`${h}`);
    return (h % 1_000_000) / 1_000_000;
  };
  const slots = Array.from({ length: 2 + Math.floor(rnd() * 3) }, (_, i) => ({
    id: `S${i}`,
    startsAt: i * 100,
    endsAt: i * 100 + 60,
  }));
  const rooms = Array.from({ length: 2 + Math.floor(rnd() * 5) }, (_, i) => ({
    id: `R${i}`,
    capacity: 3 + Math.floor(rnd() * 12),
    unavailableSlotIds: slots.filter(() => rnd() < 0.15).map((s) => s.id),
  }));
  const topics = Array.from({ length: 3 + Math.floor(rnd() * 6) }, (_, i) => ({
    id: `T${i}`,
    maxOfferings: 1 + Math.floor(rnd() * 3),
  }));
  const participants = Array.from({ length: 5 + Math.floor(rnd() * 60) }, (_, i) => {
    const pool = topics.map((t) => t.id).sort(() => rnd() - 0.5);
    return { id: `P${i}`, preferences: rnd() < 0.85 ? pool.slice(0, 3) : [], blockedSlotIds: [] };
  });
  const r0 = rooms[0];
  const s0 = slots[0];
  const t0 = topics[0];
  const fixed =
    rnd() < 0.4 && r0 && s0 && t0 && !r0.unavailableSlotIds.includes(s0.id)
      ? [{ topicId: t0.id, roomId: r0.id, slotId: s0.id }]
      : [];
  return {
    slots,
    rooms,
    topics,
    participants,
    fixed,
    assignmentCount: Math.min(2, slots.length),
    seed: `r${seed}`,
    policy: rnd() < 0.5 ? { mode: 'lexicographic' } : { mode: 'weighted', weights: [10, 6, 3] },
    marketCapacity: null,
    effort: 2,
  };
}

describe('joint planner', () => {
  test('never violates hard constraints on 200 random instances and is deterministic', () => {
    for (let i = 0; i < 200; i++) {
      const input = randomInput(i + 1);
      const a = plan(input);
      expect(allViolations(input, a)).toEqual([]);
      const b = plan({ ...input, participants: [...input.participants].reverse() });
      expect(b.offerings).toEqual(a.offerings);
      expect(b.score).toEqual(a.score);
      // Fixed offerings are kept exactly.
      for (const f of input.fixed) {
        expect(
          a.offerings.some(
            (o) => o.topicId === f.topicId && o.roomId === f.roomId && o.slotId === f.slotId,
          ),
        ).toBe(true);
      }
      // Reported feasibility matches the assignment.
      if (a.feasibility === 'complete') expect(a.score.complete).toBe(input.participants.length);
      expect(a.score.byRank[0] ?? 0).toBeLessThanOrEqual(a.bounds.firstChoices);
    }
  });

  test('demo fixture: complete, every topic offered once, first choices at the upper bound', () => {
    const input = fromFixture(smallEvent);
    const result = plan(input);
    expect(result.feasibility).toBe('complete');
    expect(result.score.complete).toBe(input.participants.length);
    expect(new Set(result.offerings.map((o) => o.topicId)).size).toBe(smallEvent.topics.length);
    expect(result.offerings.length).toBe(smallEvent.topics.length);
    expect(result.score.byRank[0]).toBe(result.bounds.firstChoices);
    expect(allViolations(input, result)).toEqual([]);
  });

  test('1,200 participants: once-only topics are provably infeasible, repeats make it complete', () => {
    const strict = plan(fromFixture(largeEvent));
    expect(strict.feasibility).toBe('provably_infeasible');
    expect(strict.diagnostics.some((d) => d.kind === 'provably_infeasible')).toBe(true);
    const input = fromFixture(largeEvent, { maxOfferings: 3 });
    const relaxed = plan(input);
    expect(relaxed.feasibility).toBe('complete');
    expect(allViolations(input, relaxed)).toEqual([]);
    for (const t of input.topics) {
      expect(relaxed.offerings.filter((o) => o.topicId === t.id).length).toBeLessThanOrEqual(3);
    }
  });

  test('unavailable rooms are never used and fixed offerings stay put', () => {
    const base = fromFixture(smallEvent);
    const input: PlanInput = {
      ...base,
      rooms: base.rooms.map((r) =>
        r.id === 'MENSA' ? { ...r, unavailableSlotIds: ['S1', 'S2'] } : r,
      ),
      fixed: [{ topicId: 'EUROPA', roomId: 'MENSA', slotId: 'S3' }],
    };
    const result = plan(input);
    expect(result.offerings.filter((o) => o.roomId === 'MENSA').map((o) => o.slotId)).toEqual([
      'S3',
    ]);
    expect(result.offerings.find((o) => o.roomId === 'MENSA')?.topicId).toBe('EUROPA');
    expect(allViolations(input, result)).toEqual([]);
    const ignored = plan({
      ...input,
      fixed: [{ topicId: 'EUROPA', roomId: 'MENSA', slotId: 'S1' }],
    });
    expect(ignored.diagnostics.some((d) => d.kind === 'fixed_offering_ignored')).toBe(true);
  });

  test('too few rounds or rooms are reported as provably infeasible', () => {
    const base = fromFixture(smallEvent);
    expect(plan({ ...base, slots: base.slots.slice(0, 1) }).feasibility).toBe(
      'provably_infeasible',
    );
    expect(plan({ ...base, rooms: base.rooms.slice(0, 1) }).feasibility).toBe(
      'provably_infeasible',
    );
  });

  test('policies: completeness first; lexicographic vs weighted ordering', () => {
    const lex = { mode: 'lexicographic' } as const;
    const weighted = { mode: 'weighted', weights: [3, 2, 1] } as const;
    const s = (complete: number, byRank: number[], w = 0) => ({
      participants: 10,
      complete,
      byRank,
      unmatched: 0,
      weighted: w,
    });
    expect(compareScores(lex, s(10, [1, 9]), s(9, [9, 0]))).toBeGreaterThan(0);
    expect(compareScores(lex, s(10, [6, 0]), s(10, [5, 9]))).toBeGreaterThan(0);
    expect(compareScores(weighted, s(10, [5, 9], 33), s(10, [6, 0], 18))).toBeGreaterThan(0);
  });

  test('explanations name why a wish was not met', () => {
    const offerings = [
      { id: 'a', topicId: 'A', roomId: 'R1', slotId: 'S1', capacity: 1, source: 'solver' as const },
      { id: 'b', topicId: 'B', roomId: 'R2', slotId: 'S1', capacity: 5, source: 'solver' as const },
      { id: 'c', topicId: 'C', roomId: 'R1', slotId: 'S2', capacity: 5, source: 'solver' as const },
    ];
    const overlap = new Map([
      ['S1', new Set(['S1'])],
      ['S2', new Set(['S2'])],
    ]);
    const mine = [
      { sessionId: 'b', slotId: 'S1', topicId: 'B', preferenceRank: 1 },
      { sessionId: 'c', slotId: 'S2', topicId: 'C', preferenceRank: 3 },
    ];
    const result = explainParticipant(
      { id: 'p', preferences: ['B', 'A', 'C', 'X'], blockedSlotIds: [] },
      offerings,
      mine,
      new Map([['a', 1]]),
      overlap,
      2,
    );
    expect(result.map((r) => r.reason)).toEqual([null, 'round_taken', null, 'not_offered']);
  });
});
