/**
 * Baseline allocation for discussion sessions (`greedy-serpentine-v1`).
 *
 * Pure, deterministic TypeScript with no I/O. Sessions are scheduled manually by
 * organizers; this module only assigns participants to existing sessions.
 *
 * Hard constraints (never violated):
 *   - session capacity is never exceeded,
 *   - a participant never attends two sessions whose time slots overlap,
 *   - a participant never gets the same topic twice,
 *   - a participant is never placed in a slot that overlaps their cohort's
 *     political market visit,
 *   - a participant never gets more than `assignmentCount` sessions.
 * Soft objective: prefer better-ranked topics, first making everyone feasible.
 *
 * The result is not proven optimal. See README "Allocation" for limitations.
 */

export const ALGORITHM_ID = 'greedy-serpentine-v1';

export interface AllocationSlot {
  readonly id: string;
  readonly startsAt: number;
  readonly endsAt: number;
}

export interface AllocationSession {
  readonly id: string;
  readonly topicId: string;
  readonly slotId: string;
  readonly capacity: number;
}

export interface AllocationParticipant {
  readonly id: string;
  /** Ranked topic ids, best first. Empty when no preferences were submitted. */
  readonly preferences: ReadonlyArray<string>;
  /** Slots the participant cannot attend (e.g. their cohort's market visit). */
  readonly blockedSlotIds: ReadonlyArray<string>;
}

export interface AllocationInput {
  readonly slots: ReadonlyArray<AllocationSlot>;
  readonly sessions: ReadonlyArray<AllocationSession>;
  readonly participants: ReadonlyArray<AllocationParticipant>;
  readonly assignmentCount: number;
  readonly seed: string;
}

export type AssignmentSource = 'preference' | 'fill' | 'manual';

export interface Assignment {
  readonly participantId: string;
  readonly sessionId: string;
  readonly slotId: string;
  readonly topicId: string;
  /** 1-based preference rank of the topic, or null when not a preference. */
  readonly preferenceRank: number | null;
  readonly source: AssignmentSource;
}

export type UnassignedReason =
  | 'not_enough_available_slots'
  | 'no_capacity_in_available_slots'
  | 'not_enough_distinct_topics'
  | 'capacity_exhausted';

export interface UnassignedParticipant {
  readonly participantId: string;
  readonly assigned: number;
  readonly missing: number;
  readonly reason: UnassignedReason;
}

export type Diagnostic =
  | {
      readonly kind: 'slot_capacity_shortfall';
      readonly slotId: string;
      readonly seats: number;
      readonly availableParticipants: number;
    }
  | { readonly kind: 'total_capacity_shortfall'; readonly seats: number; readonly required: number }
  | {
      readonly kind: 'topic_oversubscribed';
      readonly topicId: string;
      readonly firstChoices: number;
      readonly seats: number;
    }
  | { readonly kind: 'participants_without_preferences'; readonly count: number };

export interface AllocationResult {
  readonly algorithm: string;
  readonly assignments: ReadonlyArray<Assignment>;
  readonly unassigned: ReadonlyArray<UnassignedParticipant>;
  readonly diagnostics: ReadonlyArray<Diagnostic>;
}

/** cyrb53: small, fast, deterministic string hash used only for tie-breaking. */
export function stableHash(text: string): number {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

const compareStrings = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Pairs of slot ids whose time ranges overlap (a slot overlaps itself). */
export function buildOverlap(slots: ReadonlyArray<AllocationSlot>): Map<string, Set<string>> {
  const overlap = new Map<string, Set<string>>();
  for (const a of slots) {
    const set = new Set<string>();
    for (const b of slots) {
      if (a.startsAt < b.endsAt && b.startsAt < a.endsAt) set.add(b.id);
    }
    overlap.set(a.id, set);
  }
  return overlap;
}

interface State {
  readonly remaining: Map<string, number>;
  readonly occupants: Map<string, Set<string>>;
  readonly byParticipant: Map<string, Map<string, Assignment>>; // slotId -> assignment
}

export function allocate(input: AllocationInput): AllocationResult {
  const k = input.assignmentCount;
  const overlap = buildOverlap(input.slots);
  const slotOrder = new Map(
    [...input.slots]
      .sort((a, b) => a.startsAt - b.startsAt || compareStrings(a.id, b.id))
      .map((slot, index) => [slot.id, index]),
  );
  const sessions = [...input.sessions]
    .filter((session) => slotOrder.has(session.slotId) && session.capacity > 0)
    .sort(
      (a, b) =>
        (slotOrder.get(a.slotId) ?? 0) - (slotOrder.get(b.slotId) ?? 0) ||
        compareStrings(a.id, b.id),
    );
  const sessionsByTopic = new Map<string, AllocationSession[]>();
  for (const session of sessions) {
    const list = sessionsByTopic.get(session.topicId) ?? [];
    list.push(session);
    sessionsByTopic.set(session.topicId, list);
  }

  const state: State = {
    remaining: new Map(sessions.map((s) => [s.id, s.capacity])),
    occupants: new Map(sessions.map((s) => [s.id, new Set<string>()])),
    byParticipant: new Map(input.participants.map((p) => [p.id, new Map()])),
  };
  const participants = new Map(input.participants.map((p) => [p.id, p]));
  const blocked = new Map<string, Set<string>>();
  for (const p of input.participants) {
    const set = new Set<string>();
    for (const slotId of p.blockedSlotIds) {
      for (const o of overlap.get(slotId) ?? []) set.add(o);
    }
    blocked.set(p.id, set);
  }

  const rankOf = (p: AllocationParticipant, topicId: string) => {
    const index = p.preferences.indexOf(topicId);
    return index === -1 ? null : index + 1;
  };
  const assignedOf = (pid: string) => state.byParticipant.get(pid) ?? new Map<string, Assignment>();
  const hasTopic = (pid: string, topicId: string) => {
    for (const a of assignedOf(pid).values()) if (a.topicId === topicId) return true;
    return false;
  };
  /** Slot usable by participant, optionally ignoring one of their current slots. */
  const slotFree = (pid: string, slotId: string, ignoreSlot?: string) => {
    if (blocked.get(pid)?.has(slotId)) return false;
    for (const used of assignedOf(pid).keys()) {
      if (used === ignoreSlot) continue;
      if (overlap.get(used)?.has(slotId)) return false;
    }
    return true;
  };
  const place = (pid: string, session: AllocationSession, source: AssignmentSource) => {
    const p = participants.get(pid);
    if (!p) return;
    const rank = rankOf(p, session.topicId);
    assignedOf(pid).set(session.slotId, {
      participantId: pid,
      sessionId: session.id,
      slotId: session.slotId,
      topicId: session.topicId,
      preferenceRank: rank,
      source: source === 'manual' ? 'manual' : rank === null ? 'fill' : 'preference',
    });
    state.remaining.set(session.id, (state.remaining.get(session.id) ?? 0) - 1);
    state.occupants.get(session.id)?.add(pid);
  };
  const unplace = (pid: string, slotId: string) => {
    const a = assignedOf(pid).get(slotId);
    if (!a) return;
    assignedOf(pid).delete(slotId);
    state.remaining.set(a.sessionId, (state.remaining.get(a.sessionId) ?? 0) + 1);
    state.occupants.get(a.sessionId)?.delete(pid);
  };
  /** Best open session for a topic: most remaining seats, then earliest slot. */
  const openSessionFor = (pid: string, topicId: string, ignoreSlot?: string) => {
    let best: AllocationSession | undefined;
    for (const s of sessionsByTopic.get(topicId) ?? []) {
      if ((state.remaining.get(s.id) ?? 0) <= 0) continue;
      if (!slotFree(pid, s.slotId, ignoreSlot)) continue;
      if (!best || (state.remaining.get(s.id) ?? 0) > (state.remaining.get(best.id) ?? 0)) {
        best = s;
      }
    }
    return best;
  };

  const priority = [...input.participants]
    .map((p) => ({ id: p.id, key: stableHash(`${input.seed}:${p.id}`) }))
    .sort((a, b) => a.key - b.key || compareStrings(a.id, b.id))
    .map((entry) => entry.id);

  // Phase 1: serpentine preference rounds. Each round gives each participant at
  // most one new session, using their best still-available preferred topic.
  for (let round = 0; round < k; round++) {
    const order = round % 2 === 0 ? priority : [...priority].reverse();
    for (const pid of order) {
      const p = participants.get(pid);
      if (!p || assignedOf(pid).size >= k) continue;
      for (const topicId of p.preferences) {
        if (hasTopic(pid, topicId)) continue;
        const session = openSessionFor(pid, topicId);
        if (session) {
          place(pid, session, 'preference');
          break;
        }
      }
    }
  }

  // Phase 2: one-step relocation for preferences. If a preferred session is
  // full, move an occupant to another session of the same topic in a slot they
  // can use. The occupant keeps the same topic, so nobody loses preference rank.
  const relocateSameTopic = (pid: string, topicId: string) => {
    for (const target of sessionsByTopic.get(topicId) ?? []) {
      if (!slotFree(pid, target.slotId)) continue;
      const occupants = [...(state.occupants.get(target.id) ?? [])].sort(compareStrings);
      for (const qid of occupants) {
        const alternative = openSessionFor(qid, topicId, target.slotId);
        if (!alternative || alternative.id === target.id) continue;
        const qAssignment = assignedOf(qid).get(target.slotId);
        if (!qAssignment) continue;
        unplace(qid, target.slotId);
        place(qid, alternative, qAssignment.source);
        place(pid, target, 'preference');
        return true;
      }
    }
    return false;
  };
  for (const pid of priority) {
    const p = participants.get(pid);
    if (!p) continue;
    for (const topicId of p.preferences) {
      if (assignedOf(pid).size >= k) break;
      if (hasTopic(pid, topicId)) continue;
      const open = openSessionFor(pid, topicId);
      if (open) place(pid, open, 'preference');
      else relocateSameTopic(pid, topicId);
    }
  }

  // Phase 3: fill remaining places with any distinct topic in a usable slot,
  // preferring the emptiest session. Feasibility takes priority over ranks.
  const fillOne = (pid: string) => {
    let best: AllocationSession | undefined;
    for (const s of sessions) {
      if ((state.remaining.get(s.id) ?? 0) <= 0) continue;
      if (hasTopic(pid, s.topicId) || !slotFree(pid, s.slotId)) continue;
      if (!best || (state.remaining.get(s.id) ?? 0) > (state.remaining.get(best.id) ?? 0)) {
        best = s;
      }
    }
    if (best) {
      place(pid, best, 'fill');
      return true;
    }
    // Relocate an occupant of a full session to an open session in the same
    // slot (different topic they do not already have) to make room.
    for (const target of sessions) {
      if (hasTopic(pid, target.topicId) || !slotFree(pid, target.slotId)) continue;
      const occupants = [...(state.occupants.get(target.id) ?? [])].sort((a, b) => {
        const ra = assignedOf(a).get(target.slotId)?.preferenceRank ?? 0;
        const rb = assignedOf(b).get(target.slotId)?.preferenceRank ?? 0;
        return ra - rb || compareStrings(a, b);
      });
      for (const qid of occupants) {
        for (const alt of sessions) {
          if (alt.slotId !== target.slotId || alt.id === target.id) continue;
          if ((state.remaining.get(alt.id) ?? 0) <= 0 || hasTopic(qid, alt.topicId)) continue;
          if (alt.topicId === target.topicId) continue;
          unplace(qid, target.slotId);
          place(qid, alt, 'fill');
          place(pid, target, 'fill');
          return true;
        }
      }
    }
    return false;
  };
  for (const pid of priority) {
    while (assignedOf(pid).size < k) {
      if (!fillOne(pid)) break;
    }
  }

  // Phase 4: free upgrades. Move a participant from a worse assignment to a
  // better-ranked open session when that hurts nobody. Strictly improving, so
  // it terminates; bounded for safety.
  for (let iteration = 0; iteration < 3; iteration++) {
    let changed = false;
    for (const pid of priority) {
      const p = participants.get(pid);
      if (!p || p.preferences.length === 0) continue;
      const current = [...assignedOf(pid).values()].sort(
        (a, b) => (b.preferenceRank ?? 99) - (a.preferenceRank ?? 99),
      );
      for (const worst of current) {
        const worstRank = worst.preferenceRank ?? 99;
        for (const topicId of p.preferences) {
          const rank = rankOf(p, topicId) ?? 99;
          if (rank >= worstRank) break;
          if (hasTopic(pid, topicId)) continue;
          const better = openSessionFor(pid, topicId, worst.slotId);
          if (!better) continue;
          unplace(pid, worst.slotId);
          place(pid, better, 'preference');
          changed = true;
          break;
        }
      }
    }
    if (!changed) break;
  }

  const assignments: Assignment[] = [];
  for (const pid of [...participants.keys()].sort(compareStrings)) {
    const list = [...assignedOf(pid).values()].sort(
      (a, b) => (slotOrder.get(a.slotId) ?? 0) - (slotOrder.get(b.slotId) ?? 0),
    );
    assignments.push(...list);
  }

  const distinctTopics = new Set(sessions.map((s) => s.topicId)).size;
  const unassigned: UnassignedParticipant[] = [];
  for (const pid of [...participants.keys()].sort(compareStrings)) {
    const count = assignedOf(pid).size;
    if (count >= k) continue;
    const usableSlots = input.slots.filter((slot) => !blocked.get(pid)?.has(slot.id));
    const maxNonOverlapping = countNonOverlapping(usableSlots);
    const capacityInUsable = sessions
      .filter((s) => !blocked.get(pid)?.has(s.slotId))
      .reduce((sum, s) => sum + s.capacity, 0);
    const reason: UnassignedReason =
      maxNonOverlapping < k
        ? 'not_enough_available_slots'
        : distinctTopics < k
          ? 'not_enough_distinct_topics'
          : capacityInUsable === 0
            ? 'no_capacity_in_available_slots'
            : 'capacity_exhausted';
    unassigned.push({ participantId: pid, assigned: count, missing: k - count, reason });
  }

  return {
    algorithm: ALGORITHM_ID,
    assignments,
    unassigned,
    diagnostics: diagnose(input, blocked),
  };
}

function countNonOverlapping(slots: ReadonlyArray<AllocationSlot>): number {
  const sorted = [...slots].sort((a, b) => a.endsAt - b.endsAt);
  let count = 0;
  let lastEnd = Number.NEGATIVE_INFINITY;
  for (const slot of sorted) {
    if (slot.startsAt >= lastEnd) {
      count++;
      lastEnd = slot.endsAt;
    }
  }
  return count;
}

function diagnose(input: AllocationInput, blocked: Map<string, Set<string>>): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const seatsBySlot = new Map<string, number>();
  for (const s of input.sessions) {
    seatsBySlot.set(s.slotId, (seatsBySlot.get(s.slotId) ?? 0) + s.capacity);
  }
  const totalSeats = [...seatsBySlot.values()].reduce((a, b) => a + b, 0);
  const required = input.participants.length * input.assignmentCount;
  if (totalSeats < required) {
    diagnostics.push({ kind: 'total_capacity_shortfall', seats: totalSeats, required });
  }
  // Participants whose usable non-overlapping slots equal the required count
  // must attend every usable slot; report slots with fewer seats than that.
  for (const slot of input.slots) {
    const available = input.participants.filter((p) => !blocked.get(p.id)?.has(slot.id));
    const mustAttend = available.filter((p) => {
      const usable = input.slots.filter((s) => !blocked.get(p.id)?.has(s.id));
      return countNonOverlapping(usable) <= input.assignmentCount;
    }).length;
    const seats = seatsBySlot.get(slot.id) ?? 0;
    if (mustAttend > seats) {
      diagnostics.push({
        kind: 'slot_capacity_shortfall',
        slotId: slot.id,
        seats,
        availableParticipants: mustAttend,
      });
    }
  }
  const firstChoices = new Map<string, number>();
  let withoutPreferences = 0;
  for (const p of input.participants) {
    const first = p.preferences[0];
    if (first === undefined) withoutPreferences++;
    else firstChoices.set(first, (firstChoices.get(first) ?? 0) + 1);
  }
  const seatsByTopic = new Map<string, number>();
  for (const s of input.sessions) {
    seatsByTopic.set(s.topicId, (seatsByTopic.get(s.topicId) ?? 0) + s.capacity);
  }
  for (const [topicId, count] of [...firstChoices.entries()].sort((a, b) =>
    compareStrings(a[0], b[0]),
  )) {
    const seats = seatsByTopic.get(topicId) ?? 0;
    if (count > seats) {
      diagnostics.push({ kind: 'topic_oversubscribed', topicId, firstChoices: count, seats });
    }
  }
  if (withoutPreferences > 0) {
    diagnostics.push({ kind: 'participants_without_preferences', count: withoutPreferences });
  }
  return diagnostics;
}

export type Violation =
  | { readonly kind: 'unknown_session'; readonly participantId: string; readonly sessionId: string }
  | {
      readonly kind: 'over_capacity';
      readonly sessionId: string;
      readonly assigned: number;
      readonly capacity: number;
    }
  | {
      readonly kind: 'time_conflict';
      readonly participantId: string;
      readonly slotIds: readonly [string, string];
    }
  | { readonly kind: 'duplicate_topic'; readonly participantId: string; readonly topicId: string }
  | { readonly kind: 'blocked_slot'; readonly participantId: string; readonly slotId: string }
  | {
      readonly kind: 'too_many_assignments';
      readonly participantId: string;
      readonly count: number;
    }
  | { readonly kind: 'unknown_participant'; readonly participantId: string };

/** Independent hard-constraint check used by tests, manual edits and publication. */
export function validateAllocation(
  input: Omit<AllocationInput, 'seed'>,
  assignments: ReadonlyArray<Pick<Assignment, 'participantId' | 'sessionId'>>,
): Violation[] {
  const violations: Violation[] = [];
  const overlap = buildOverlap(input.slots);
  const sessionById = new Map(input.sessions.map((s) => [s.id, s]));
  const participants = new Map(input.participants.map((p) => [p.id, p]));
  const load = new Map<string, number>();
  const byParticipant = new Map<string, AllocationSession[]>();
  for (const a of assignments) {
    const session = sessionById.get(a.sessionId);
    if (!session) {
      violations.push({
        kind: 'unknown_session',
        participantId: a.participantId,
        sessionId: a.sessionId,
      });
      continue;
    }
    if (!participants.has(a.participantId)) {
      violations.push({ kind: 'unknown_participant', participantId: a.participantId });
      continue;
    }
    load.set(session.id, (load.get(session.id) ?? 0) + 1);
    const list = byParticipant.get(a.participantId) ?? [];
    list.push(session);
    byParticipant.set(a.participantId, list);
  }
  for (const [sessionId, assigned] of load) {
    const capacity = sessionById.get(sessionId)?.capacity ?? 0;
    if (assigned > capacity)
      violations.push({ kind: 'over_capacity', sessionId, assigned, capacity });
  }
  for (const [participantId, list] of byParticipant) {
    const p = participants.get(participantId);
    if (list.length > input.assignmentCount) {
      violations.push({ kind: 'too_many_assignments', participantId, count: list.length });
    }
    const blockedSlots = new Set<string>();
    for (const slotId of p?.blockedSlotIds ?? []) {
      for (const o of overlap.get(slotId) ?? []) blockedSlots.add(o);
    }
    const topics = new Set<string>();
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (!a) continue;
      if (topics.has(a.topicId))
        violations.push({ kind: 'duplicate_topic', participantId, topicId: a.topicId });
      topics.add(a.topicId);
      if (blockedSlots.has(a.slotId))
        violations.push({ kind: 'blocked_slot', participantId, slotId: a.slotId });
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j];
        if (b && overlap.get(a.slotId)?.has(b.slotId)) {
          violations.push({ kind: 'time_conflict', participantId, slotIds: [a.slotId, b.slotId] });
        }
      }
    }
  }
  return violations;
}
