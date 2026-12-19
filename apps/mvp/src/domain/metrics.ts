/**
 * Aggregate review metrics computed from stored allocation data. Every ratio
 * carries its numerator and denominator so the UI can state them explicitly.
 * No individual preferences leave this module.
 */
import { type AllocationInput, type Assignment, validateAllocation } from './allocation';

export interface Ratio {
  readonly count: number;
  readonly of: number;
}

export interface SessionFill {
  readonly sessionId: string;
  readonly assigned: number;
  readonly capacity: number;
}

export interface AllocationMetrics {
  readonly participants: number;
  readonly responded: Ratio;
  /** Among participants who submitted preferences. */
  readonly firstChoice: Ratio;
  /** Among participants who submitted at least two preferences. */
  readonly secondChoice: Ratio;
  /** Among participants who submitted preferences: at least one preference met. */
  readonly anyChoice: Ratio;
  /** Among participants who submitted preferences: every assignment was a preference. */
  readonly allFromPreferences: Ratio;
  /** Participants with the full configured number of assignments. */
  readonly complete: Ratio;
  readonly partiallyAssigned: number;
  readonly unassigned: number;
  readonly assignmentsByRank: ReadonlyArray<{
    readonly rank: number | null;
    readonly count: number;
  }>;
  readonly seats: Ratio;
  readonly sessions: ReadonlyArray<SessionFill>;
  readonly conflicts: number;
}

export function computeMetrics(
  input: Omit<AllocationInput, 'seed'>,
  assignments: ReadonlyArray<Pick<Assignment, 'participantId' | 'sessionId' | 'topicId'>>,
): AllocationMetrics {
  const k = input.assignmentCount;
  const topicsByParticipant = new Map<string, Set<string>>();
  for (const a of assignments) {
    const set = topicsByParticipant.get(a.participantId) ?? new Set<string>();
    set.add(a.topicId);
    topicsByParticipant.set(a.participantId, set);
  }
  let responded = 0;
  let withTwo = 0;
  let first = 0;
  let second = 0;
  let any = 0;
  let allFromPrefs = 0;
  let complete = 0;
  let partial = 0;
  let none = 0;
  const byRank = new Map<number | null, number>();
  for (const p of input.participants) {
    const topics = topicsByParticipant.get(p.id) ?? new Set<string>();
    if (topics.size >= k) complete++;
    else if (topics.size === 0) none++;
    else partial++;
    for (const topicId of topics) {
      const index = p.preferences.indexOf(topicId);
      const rank = index === -1 ? null : index + 1;
      byRank.set(rank, (byRank.get(rank) ?? 0) + 1);
    }
    if (p.preferences.length === 0) continue;
    responded++;
    const [p1, p2] = p.preferences;
    if (p1 !== undefined && topics.has(p1)) first++;
    if (p2 !== undefined) {
      withTwo++;
      if (topics.has(p2)) second++;
    }
    const met = [...topics].filter((t) => p.preferences.includes(t)).length;
    if (met > 0) any++;
    if (topics.size > 0 && met === topics.size) allFromPrefs++;
  }
  const load = new Map<string, number>();
  for (const a of assignments) load.set(a.sessionId, (load.get(a.sessionId) ?? 0) + 1);
  const sessions = input.sessions.map((s) => ({
    sessionId: s.id,
    assigned: load.get(s.id) ?? 0,
    capacity: s.capacity,
  }));
  const ranks = [...byRank.entries()].sort((a, b) => (a[0] ?? 99) - (b[0] ?? 99));
  return {
    participants: input.participants.length,
    responded: { count: responded, of: input.participants.length },
    firstChoice: { count: first, of: responded },
    secondChoice: { count: second, of: withTwo },
    anyChoice: { count: any, of: responded },
    allFromPreferences: { count: allFromPrefs, of: responded },
    complete: { count: complete, of: input.participants.length },
    partiallyAssigned: partial,
    unassigned: none,
    assignmentsByRank: ranks.map(([rank, count]) => ({ rank, count })),
    seats: {
      count: assignments.length,
      of: sessions.reduce((sum, s) => sum + s.capacity, 0),
    },
    sessions,
    conflicts: validateAllocation(input, assignments).length,
  };
}

export function percent(ratio: Ratio): string {
  if (ratio.of === 0) return '–';
  return `${new Intl.NumberFormat('de-DE', { maximumFractionDigits: 1 }).format((ratio.count / ratio.of) * 100)} %`;
}
