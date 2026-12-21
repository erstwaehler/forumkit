/**
 * Joint planning after voting (`joint-plan-v1`): decides which topic is
 * offered in which room and round AND assigns participants to those
 * discussions. Pure, deterministic TypeScript (same input + seed → same
 * result), no I/O.
 *
 * Hard constraints (checked by `validatePlan` + `validateAllocation`):
 *   - a room hosts at most one discussion per round and only in rounds where it
 *     is available; a discussion never has more seats than its room,
 *   - a topic is offered at most `maxOfferings` times (default 1), repeats in
 *     different, non-overlapping rounds; organizer-fixed offerings are kept,
 *   - participants: capacity, no two discussions at the same time, never the
 *     same topic twice, at most `assignmentCount` discussions.
 *
 * Objective (policy, configurable, pending maintainer sign-off): first
 * maximize complete participation (everyone gets `assignmentCount`
 * discussions), then either lexicographically the number of 1st choices,
 * 2nd choices, … (`lexicographic`, default) or a weighted sum of ranks
 * (`weighted`).
 *
 * Method: a practical bounded heuristic, not an exact optimizer.
 *   1. Estimate seat demand per topic and co-preference conflicts between
 *      topics from the ranked wishes.
 *   2. Build an offering plan greedily (popular topics into suitably sized
 *      rooms, conflicting topics into different rounds, balanced seats per round).
 *   3. Improve the plan by deterministic local search on that proxy cost
 *      (move / swap / re-topic offerings).
 *   4. Assign participants with the tested `allocate` routine and refine the
 *      plan for a bounded number of rounds, accepting only changes that
 *      improve the policy score of the real assignment.
 * No optimality is claimed. Reported upper bounds make the gap visible, and
 * necessary-condition checks distinguish "provably infeasible" from "the
 * heuristic did not find a complete assignment".
 */
import {
  type AllocationParticipant,
  type AllocationResult,
  type AllocationSlot,
  allocate,
  buildOverlap,
  stableHash,
} from './allocation';

export const PLANNER_ID = 'joint-plan-v1';

export interface PlanRoom {
  readonly id: string;
  readonly capacity: number;
  readonly unavailableSlotIds: ReadonlyArray<string>;
}

export interface PlanTopic {
  readonly id: string;
  /** How often the topic may be offered (1 = once per event). */
  readonly maxOfferings: number;
}

export interface FixedOffering {
  readonly topicId: string;
  readonly roomId: string;
  readonly slotId: string;
}

export type Policy =
  | { readonly mode: 'lexicographic' }
  | { readonly mode: 'weighted'; readonly weights: ReadonlyArray<number> };

export interface PlanInput {
  readonly slots: ReadonlyArray<AllocationSlot>;
  readonly rooms: ReadonlyArray<PlanRoom>;
  readonly topics: ReadonlyArray<PlanTopic>;
  readonly participants: ReadonlyArray<AllocationParticipant>;
  readonly fixed: ReadonlyArray<FixedOffering>;
  readonly assignmentCount: number;
  readonly seed: string;
  readonly policy: Policy;
  /** Optional soft limit of people at the market per round. */
  readonly marketCapacity: number | null;
  /** Assignment-evaluated refinement rounds (bounded effort). */
  readonly effort?: number;
}

export interface Offering {
  readonly id: string;
  readonly topicId: string;
  readonly roomId: string;
  readonly slotId: string;
  readonly capacity: number;
  readonly source: 'solver' | 'fixed';
}

export interface Score {
  readonly participants: number;
  readonly complete: number;
  /** byRank[i] = number of assignments that were the participant's (i+1)-th wish. */
  readonly byRank: ReadonlyArray<number>;
  readonly unmatched: number;
  /** Weighted value (only meaningful for the weighted policy). */
  readonly weighted: number;
}

export type PlanDiagnostic =
  | { readonly kind: 'provably_infeasible'; readonly reason: string }
  | { readonly kind: 'topic_not_offered'; readonly topicId: string; readonly demand: number }
  | {
      readonly kind: 'topic_demand_exceeds_seats';
      readonly topicId: string;
      readonly firstChoices: number;
      readonly seats: number;
    }
  | {
      readonly kind: 'market_over_capacity';
      readonly slotId: string;
      readonly atMarket: number;
      readonly capacity: number;
    }
  | {
      readonly kind: 'fixed_offering_ignored';
      readonly topicId: string;
      readonly roomId: string;
      readonly slotId: string;
      readonly reason: string;
    };

export interface PlanResult {
  readonly algorithm: string;
  readonly offerings: ReadonlyArray<Offering>;
  readonly allocation: AllocationResult;
  readonly score: Score;
  readonly bounds: {
    /** Upper bound on 1st choices (capacity- and demand-based); not necessarily reachable. */
    readonly firstChoices: number;
    readonly withPreferences: number;
    readonly seatsRequired: number;
    readonly seatsAvailable: number;
  };
  readonly feasibility: 'complete' | 'incomplete' | 'provably_infeasible';
  readonly diagnostics: ReadonlyArray<PlanDiagnostic>;
  readonly market: ReadonlyArray<{ readonly slotId: string; readonly atMarket: number }>;
  readonly effort: { readonly searchMoves: number; readonly evaluations: number };
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Rank weights used for demand estimation and the weighted policy. */
export function rankWeight(policy: Policy, rank: number, maxRank: number): number {
  if (policy.mode === 'weighted') return Math.max(0, policy.weights[rank - 1] ?? 0);
  // Lexicographic: earlier ranks dominate strongly.
  return 4 ** Math.max(0, maxRank - rank);
}

export function scoreOf(
  input: Pick<PlanInput, 'participants' | 'assignmentCount' | 'policy'>,
  allocation: AllocationResult,
): Score {
  const maxRank = Math.max(1, ...input.participants.map((p) => p.preferences.length));
  const byRank = Array.from({ length: maxRank }, () => 0);
  const counts = new Map<string, number>();
  let unmatched = 0;
  let weighted = 0;
  for (const a of allocation.assignments) {
    counts.set(a.participantId, (counts.get(a.participantId) ?? 0) + 1);
    if (a.preferenceRank && a.preferenceRank <= maxRank) {
      byRank[a.preferenceRank - 1] = (byRank[a.preferenceRank - 1] ?? 0) + 1;
      if (input.policy.mode === 'weighted') {
        weighted += rankWeight(input.policy, a.preferenceRank, maxRank);
      }
    } else unmatched++;
  }
  let complete = 0;
  for (const p of input.participants) {
    if ((counts.get(p.id) ?? 0) >= input.assignmentCount) complete++;
  }
  return { participants: input.participants.length, complete, byRank, unmatched, weighted };
}

/** > 0 when `a` is better than `b` under the policy. Completeness always comes first. */
export function compareScores(policy: Policy, a: Score, b: Score): number {
  if (a.complete !== b.complete) return a.complete - b.complete;
  if (policy.mode === 'weighted') {
    if (a.weighted !== b.weighted) return a.weighted - b.weighted;
  }
  const n = Math.max(a.byRank.length, b.byRank.length);
  for (let i = 0; i < n; i++) {
    const d = (a.byRank[i] ?? 0) - (b.byRank[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

interface Model {
  readonly slots: ReadonlyArray<AllocationSlot>;
  readonly slotIndex: Map<string, number>;
  readonly overlap: Map<string, Set<string>>;
  readonly rooms: ReadonlyArray<PlanRoom>;
  readonly roomById: Map<string, PlanRoom>;
  readonly topicIds: ReadonlyArray<string>;
  readonly maxOfferings: Map<string, number>;
  /** Expected seats per topic (sums to N·A). */
  readonly demand: Map<string, number>;
  readonly firstChoices: Map<string, number>;
  /** Expected co-demand for topic pairs (key "t|u", t < u). */
  readonly conflict: Map<string, number>;
  readonly seatsPerSlot: number;
  // Indexed copies for the hot proxy-cost loop.
  readonly topicIndex: Map<string, number>;
  readonly demandArr: Float64Array;
  readonly maxArr: Int32Array;
  readonly overlapM: ReadonlyArray<Uint8Array>;
  readonly pairs: ReadonlyArray<readonly [number, number, number]>;
}

const pairKey = (t: string, u: string) => (t < u ? `${t}|${u}` : `${u}|${t}`);

/** Demand estimation weights for the multi-start search (independent of the scoring policy). */
const DEMAND_VIEWS: ReadonlyArray<Policy> = [
  { mode: 'lexicographic' },
  { mode: 'weighted', weights: [10, 6, 3, 2, 1, 1] },
];

function buildModel(input: PlanInput, demandView: Policy = input.policy): Model {
  const slots = [...input.slots].sort((a, b) => a.startsAt - b.startsAt || cmp(a.id, b.id));
  const slotIndex = new Map(slots.map((s, i) => [s.id, i]));
  const overlap = buildOverlap(slots);
  const rooms = [...input.rooms].sort((a, b) => b.capacity - a.capacity || cmp(a.id, b.id));
  const topicIds = input.topics.map((t) => t.id).sort(cmp);
  const known = new Set(topicIds);
  const maxOfferings = new Map(input.topics.map((t) => [t.id, Math.max(1, t.maxOfferings)]));
  const a = input.assignmentCount;
  const maxRank = Math.max(1, ...input.participants.map((p) => p.preferences.length));
  const demand = new Map(topicIds.map((t) => [t, 0]));
  const firstChoices = new Map(topicIds.map((t) => [t, 0]));
  const conflict = new Map<string, number>();
  let flexible = 0;
  for (const p of input.participants) {
    const prefs = p.preferences.filter((t) => known.has(t));
    if (prefs.length === 0) {
      flexible += a;
      continue;
    }
    const w = prefs.map((_, i) => rankWeight(demandView, i + 1, maxRank) || 1e-6);
    const total = w.reduce((x, y) => x + y, 0);
    // The participant's A seats are spread over their wishes by rank weight.
    const share = w.map((x) => Math.min(1, (x / total) * a));
    const covered = share.reduce((x, y) => x + y, 0);
    prefs.forEach((t, i) => {
      demand.set(t, (demand.get(t) ?? 0) + (share[i] ?? 0));
    });
    flexible += Math.max(0, a - covered);
    const first = prefs[0];
    if (first) firstChoices.set(first, (firstChoices.get(first) ?? 0) + 1);
    for (let i = 0; i < prefs.length; i++) {
      for (let j = i + 1; j < prefs.length; j++) {
        const key = pairKey(prefs[i] ?? '', prefs[j] ?? '');
        conflict.set(key, (conflict.get(key) ?? 0) + Math.min(share[i] ?? 0, share[j] ?? 0));
      }
    }
  }
  // Seats of people without (enough) wishes are spread evenly.
  if (topicIds.length > 0) {
    for (const t of topicIds) demand.set(t, (demand.get(t) ?? 0) + flexible / topicIds.length);
  }
  const usableSlots = Math.max(1, slots.length);
  const topicIndex = new Map(topicIds.map((t, i) => [t, i]));
  const overlapM = slots.map((x) => {
    const row = new Uint8Array(slots.length);
    slots.forEach((y, j) => {
      row[j] = overlap.get(x.id)?.has(y.id) ? 1 : 0;
    });
    return row;
  });
  const pairs: Array<readonly [number, number, number]> = [];
  for (const [key, value] of conflict) {
    const [t = '', u = ''] = key.split('|');
    const ti = topicIndex.get(t);
    const ui = topicIndex.get(u);
    if (ti !== undefined && ui !== undefined && value > 0) pairs.push([ti, ui, value]);
  }
  return {
    topicIndex,
    demandArr: Float64Array.from(topicIds, (t) => demand.get(t) ?? 0),
    maxArr: Int32Array.from(topicIds, (t) => maxOfferings.get(t) ?? 1),
    overlapM,
    pairs,
    slots,
    slotIndex,
    overlap,
    rooms,
    roomById: new Map(rooms.map((r) => [r.id, r])),
    topicIds,
    maxOfferings,
    demand,
    firstChoices,
    conflict,
    seatsPerSlot: (input.participants.length * a) / usableSlots,
  };
}

interface Draft {
  topicId: string;
  roomId: string;
  slotId: string;
  fixed: boolean;
}

const cellKey = (roomId: string, slotId: string) => `${roomId}@${slotId}`;

function available(model: Model, roomId: string, slotId: string): boolean {
  const room = model.roomById.get(roomId);
  return room !== undefined && !room.unavailableSlotIds.includes(slotId);
}

/** Proxy cost of a plan (lower is better): unmet seat demand, round imbalance, conflicts. */
function proxyCost(
  model: Model,
  plan: ReadonlyArray<Draft>,
  marketCapacity: number | null,
  n: number,
) {
  const nt = model.topicIds.length;
  const ns = model.slots.length;
  const seats = new Float64Array(nt);
  const perSlot = new Float64Array(ns);
  const offeredIn: number[][] = Array.from({ length: nt }, () => []);
  for (const d of plan) {
    const ti = model.topicIndex.get(d.topicId);
    const si = model.slotIndex.get(d.slotId);
    if (ti === undefined || si === undefined) continue;
    const cap = model.roomById.get(d.roomId)?.capacity ?? 0;
    seats[ti] = (seats[ti] ?? 0) + cap;
    perSlot[si] = (perSlot[si] ?? 0) + cap;
    offeredIn[ti]?.push(si);
  }
  let cost = 0;
  for (let t = 0; t < nt; t++) {
    // Unmet demand counts fully; surplus seats are free.
    cost += Math.max(0, (model.demandArr[t] ?? 0) - (seats[t] ?? 0));
  }
  const minPerSlot =
    marketCapacity === null ? model.seatsPerSlot : Math.max(model.seatsPerSlot, n - marketCapacity);
  for (let i = 0; i < ns; i++) cost += Math.max(0, minPerSlot - Math.min(perSlot[i] ?? 0, n)) * 0.8;
  // Co-demanded topics offered only in the same round: those participants cannot get both.
  for (const [t, u, value] of model.pairs) {
    const st = offeredIn[t] ?? [];
    const su = offeredIn[u] ?? [];
    if (st.length === 0 || su.length === 0) continue;
    let blocked = 0;
    for (const x of st) for (const y of su) blocked += model.overlapM[x]?.[y] ?? 0;
    if (blocked > 0) cost += (value * blocked) / (st.length * su.length);
  }
  return cost;
}

function validDraft(model: Model, plan: ReadonlyArray<Draft>): boolean {
  const cells = new Set<string>();
  const nt = model.topicIds.length;
  const slotsOf: number[][] = Array.from({ length: nt }, () => []);
  const fixedCount = new Int32Array(nt);
  for (const d of plan) {
    const key = cellKey(d.roomId, d.slotId);
    if (cells.has(key) || !available(model, d.roomId, d.slotId)) return false;
    cells.add(key);
    const ti = model.topicIndex.get(d.topicId);
    const si = model.slotIndex.get(d.slotId);
    if (ti === undefined || si === undefined) return false;
    const list = slotsOf[ti] ?? [];
    for (const other of list) if (model.overlapM[other]?.[si]) return false;
    list.push(si);
    if (d.fixed) fixedCount[ti] = (fixedCount[ti] ?? 0) + 1;
  }
  for (let t = 0; t < nt; t++) {
    if ((slotsOf[t]?.length ?? 0) > Math.max(model.maxArr[t] ?? 1, fixedCount[t] ?? 0))
      return false;
  }
  return true;
}

/** Greedy construction: most-demanded topic next, into the neediest compatible round and best-fitting room. */
function construct(
  model: Model,
  fixed: ReadonlyArray<Draft>,
  n: number,
  a: number,
  marketCapacity: number | null,
): Draft[] {
  const plan: Draft[] = fixed.map((d) => ({ ...d }));
  const used = new Set(plan.map((d) => cellKey(d.roomId, d.slotId)));
  const seats = new Map<string, number>();
  const count = new Map<string, number>();
  const perSlot = new Map<string, number>();
  const add = (d: Draft) => {
    const cap = model.roomById.get(d.roomId)?.capacity ?? 0;
    seats.set(d.topicId, (seats.get(d.topicId) ?? 0) + cap);
    count.set(d.topicId, (count.get(d.topicId) ?? 0) + 1);
    perSlot.set(d.slotId, (perSlot.get(d.slotId) ?? 0) + cap);
  };
  plan.forEach(add);
  const required = n * a;
  const minPerSlot =
    marketCapacity === null ? model.seatsPerSlot : Math.max(model.seatsPerSlot, n - marketCapacity);
  for (let guard = 0; guard < 10_000; guard++) {
    const totalSeats = [...perSlot.values()].reduce((x, y) => x + y, 0);
    const everyTopicOffered = model.topicIds.every((t) => (count.get(t) ?? 0) > 0);
    const slotsFilled = model.slots.every(
      (s) => (perSlot.get(s.id) ?? 0) >= Math.min(n, minPerSlot),
    );
    const candidates = model.topicIds
      .filter((t) => (count.get(t) ?? 0) < (model.maxOfferings.get(t) ?? 1))
      .map((t) => ({ t, residual: (model.demand.get(t) ?? 0) - (seats.get(t) ?? 0) }))
      .filter((c) => (count.get(c.t) ?? 0) === 0 || c.residual > 0 || !slotsFilled)
      .sort((x, y) => {
        const ox = (count.get(x.t) ?? 0) === 0 ? 1 : 0;
        const oy = (count.get(y.t) ?? 0) === 0 ? 1 : 0;
        // Unoffered topics first (they were on the ballot), then largest residual demand.
        return oy - ox || y.residual - x.residual || cmp(x.t, y.t);
      });
    if (everyTopicOffered && totalSeats >= required * 1.04 && slotsFilled) break;
    let placed = false;
    for (const { t, residual } of candidates) {
      const mySlots = plan.filter((d) => d.topicId === t).map((d) => d.slotId);
      const slotOptions = model.slots
        .filter((s) => !mySlots.some((m) => model.overlap.get(m)?.has(s.id)))
        .map((s) => {
          const deficit = minPerSlot - (perSlot.get(s.id) ?? 0);
          let clash = 0;
          for (const d of plan) {
            if (d.slotId === s.id) clash += model.conflict.get(pairKey(t, d.topicId)) ?? 0;
          }
          return { s, value: deficit - clash * 1.5 };
        })
        .sort(
          (x, y) =>
            y.value - x.value ||
            (model.slotIndex.get(x.s.id) ?? 0) - (model.slotIndex.get(y.s.id) ?? 0),
        );
      for (const { s } of slotOptions) {
        const free = model.rooms.filter(
          (r) => !used.has(cellKey(r.id, s.id)) && available(model, r.id, s.id),
        );
        if (free.length === 0) continue;
        const need = Math.max(1, residual);
        // Smallest room that covers the residual demand, else the largest free room.
        const fit = [...free].reverse().find((r) => r.capacity >= need) ?? free[0];
        if (!fit) continue;
        const d: Draft = { topicId: t, roomId: fit.id, slotId: s.id, fixed: false };
        plan.push(d);
        used.add(cellKey(fit.id, s.id));
        add(d);
        placed = true;
        break;
      }
      if (placed) break;
    }
    if (!placed) break;
  }
  return plan;
}

/** Deterministic first-improvement local search on the proxy cost. */
function localSearch(
  model: Model,
  start: Draft[],
  seed: string,
  marketCapacity: number | null,
  n: number,
  maxMoves: number,
): { plan: Draft[]; moves: number } {
  let plan = start.map((d) => ({ ...d }));
  let best = proxyCost(model, plan, marketCapacity, n);
  let moves = 0;
  const cells = model.slots.flatMap((s) =>
    model.rooms
      .filter((r) => available(model, r.id, s.id))
      .map((r) => ({ roomId: r.id, slotId: s.id })),
  );
  const order = <T>(items: T[], salt: string, key: (x: T) => string) =>
    [...items].sort(
      (x, y) =>
        stableHash(`${seed}:${salt}:${key(x)}`) - stableHash(`${seed}:${salt}:${key(y)}`) ||
        cmp(key(x), key(y)),
    );
  for (let sweep = 0; sweep < 12 && moves < maxMoves; sweep++) {
    let improved = false;
    const idx = order(
      plan.map((_, i) => i),
      `s${sweep}`,
      (i) => `${plan[i]?.topicId}@${plan[i]?.roomId}@${plan[i]?.slotId}`,
    );
    for (const i of idx) {
      const d = plan[i];
      if (!d || d.fixed) continue;
      const occupied = new Map(plan.map((x, j) => [cellKey(x.roomId, x.slotId), j]));
      // 1) move to a free cell, or 2) swap with the offering in that cell.
      for (const c of order(cells, `c${sweep}:${i}`, (c) => cellKey(c.roomId, c.slotId))) {
        if (moves >= maxMoves) break;
        if (c.roomId === d.roomId && c.slotId === d.slotId) continue;
        const j = occupied.get(cellKey(c.roomId, c.slotId));
        const next = plan.map((x) => ({ ...x }));
        const self = next[i];
        if (!self) continue;
        if (j === undefined) {
          self.roomId = c.roomId;
          self.slotId = c.slotId;
        } else {
          const other = next[j];
          if (!other || other.fixed) continue;
          other.roomId = d.roomId;
          other.slotId = d.slotId;
          self.roomId = c.roomId;
          self.slotId = c.slotId;
        }
        moves++;
        if (!validDraft(model, next)) continue;
        const cost = proxyCost(model, next, marketCapacity, n);
        if (cost < best - 1e-9) {
          plan = next;
          best = cost;
          improved = true;
          break;
        }
      }
      // 3) change the topic (e.g. repeat a popular topic instead of a surplus offering).
      for (const t of model.topicIds) {
        if (moves >= maxMoves || t === plan[i]?.topicId) continue;
        const next = plan.map((x) => ({ ...x }));
        const self = next[i];
        if (!self) continue;
        const before = self.topicId;
        self.topicId = t;
        // Never drop a topic's last offering: every topic on the ballot stays offered if possible.
        if (!next.some((x) => x.topicId === before)) continue;
        moves++;
        if (!validDraft(model, next)) continue;
        const cost = proxyCost(model, next, marketCapacity, n);
        if (cost < best - 1e-9) {
          plan = next;
          best = cost;
          improved = true;
          break;
        }
      }
    }
    if (!improved) break;
  }
  return { plan, moves };
}

function toOfferings(model: Model, plan: ReadonlyArray<Draft>): Offering[] {
  return plan
    .map((d) => ({
      id: `${d.topicId}@${d.roomId}@${d.slotId}`,
      topicId: d.topicId,
      roomId: d.roomId,
      slotId: d.slotId,
      capacity: model.roomById.get(d.roomId)?.capacity ?? 0,
      source: d.fixed ? ('fixed' as const) : ('solver' as const),
    }))
    .sort(
      (a, b) =>
        (model.slotIndex.get(a.slotId) ?? 0) - (model.slotIndex.get(b.slotId) ?? 0) ||
        cmp(a.roomId, b.roomId),
    );
}

/** Assigns participants for a fixed set of offerings. */
export function assign(
  input: Pick<PlanInput, 'slots' | 'participants' | 'assignmentCount' | 'seed'>,
  offerings: ReadonlyArray<Offering>,
): AllocationResult {
  return allocate({
    slots: input.slots,
    sessions: offerings.map((o) => ({
      id: o.id,
      topicId: o.topicId,
      slotId: o.slotId,
      capacity: o.capacity,
    })),
    participants: input.participants,
    assignmentCount: input.assignmentCount,
    seed: input.seed,
  });
}

export function marketLoad(
  input: Pick<PlanInput, 'slots' | 'participants'>,
  allocation: AllocationResult,
) {
  const attending = new Map<string, number>();
  for (const a of allocation.assignments)
    attending.set(a.slotId, (attending.get(a.slotId) ?? 0) + 1);
  return input.slots.map((s) => ({
    slotId: s.id,
    atMarket: input.participants.length - (attending.get(s.id) ?? 0),
  }));
}

export function plan(raw: PlanInput): PlanResult {
  // Canonical order: results must not depend on input order (float sums included).
  const input: PlanInput = {
    ...raw,
    participants: [...raw.participants].sort((x, y) => cmp(x.id, y.id)),
  };
  const n = input.participants.length;
  const a = input.assignmentCount;
  const model = buildModel(input);
  const diagnostics: PlanDiagnostic[] = [];

  // Organizer-fixed offerings: kept when valid, otherwise reported (never silently moved).
  const fixed: Draft[] = [];
  for (const f of input.fixed) {
    const reason = !model.roomById.has(f.roomId)
      ? 'Raum unbekannt'
      : !model.slotIndex.has(f.slotId)
        ? 'Zeitfenster unbekannt'
        : !model.maxOfferings.has(f.topicId)
          ? 'Thema unbekannt'
          : !available(model, f.roomId, f.slotId)
            ? 'Raum in diesem Zeitfenster nicht verfügbar'
            : fixed.some((d) => d.roomId === f.roomId && d.slotId === f.slotId)
              ? 'Raum ist bereits durch eine andere Vorgabe belegt'
              : null;
    if (reason) diagnostics.push({ kind: 'fixed_offering_ignored', ...f, reason });
    else fixed.push({ ...f, fixed: true });
  }

  // Necessary conditions: if these fail, no plan can make everyone complete.
  const seatsAvailable = model.slots.reduce(
    (sum, s) =>
      sum +
      Math.min(
        n,
        model.rooms.filter((r) => available(model, r.id, s.id)).reduce((x, r) => x + r.capacity, 0),
      ),
    0,
  );
  const offerable = model.topicIds.reduce(
    (sum, t) => sum + Math.min(model.maxOfferings.get(t) ?? 1, model.slots.length),
    0,
  );
  // With the repeat limits, at most `offerable` discussions exist; even in the
  // largest cells they cannot seat more than this.
  const cellCapacities = model.slots
    .flatMap((s) => model.rooms.filter((r) => available(model, r.id, s.id)).map((r) => r.capacity))
    .sort((x, y) => y - x);
  const offerableSeats = cellCapacities.slice(0, offerable).reduce((x, y) => x + y, 0);
  const infeasible: string[] = [];
  if (model.slots.length < a)
    infeasible.push(`Nur ${model.slots.length} Zeitfenster für ${a} Gespräche je Person.`);
  if (model.topicIds.length < a)
    infeasible.push(
      `Nur ${model.topicIds.length} Themen für ${a} verschiedene Gespräche je Person.`,
    );
  if (seatsAvailable < n * a)
    infeasible.push(
      `Höchstens ${seatsAvailable} Plätze in allen Räumen und Runden, benötigt ${n * a}.`,
    );
  else if (offerableSeats < n * a)
    infeasible.push(
      `Mit den erlaubten Wiederholungen sind höchstens ${offerable} Gesprächsrunden mit zusammen ${offerableSeats} Plätzen möglich, benötigt ${n * a}. Erlaube mehr Wiederholungen oder größere Räume.`,
    );
  if (offerable < a) infeasible.push('Zu wenige mögliche Angebote für verschiedene Themen.');
  for (const reason of infeasible) diagnostics.push({ kind: 'provably_infeasible', reason });

  // Deterministic multi-start: plan from a steep and a moderate demand
  // estimate; keep the start whose real assignment scores best under the policy.
  interface Start {
    readonly plan: Draft[];
    readonly offerings: Offering[];
    readonly allocation: AllocationResult;
    readonly score: Score;
  }
  const starts: Start[] = [];
  let totalMoves = 0;
  let evaluations = 0;
  for (const view of DEMAND_VIEWS) {
    const viewModel =
      view === DEMAND_VIEWS[0] && input.policy.mode === 'lexicographic'
        ? model
        : buildModel(input, view);
    const built = construct(viewModel, fixed, n, a, input.marketCapacity);
    const found = localSearch(viewModel, built, input.seed, input.marketCapacity, n, 40_000);
    totalMoves += found.moves;
    const offeringsOf = toOfferings(model, found.plan);
    const allocationOf = assign(input, offeringsOf);
    evaluations++;
    starts.push({
      plan: found.plan,
      offerings: offeringsOf,
      allocation: allocationOf,
      score: scoreOf(input, allocationOf),
    });
  }
  // First start wins ties, so the result stays deterministic.
  const best = starts.reduce((x, y) => (compareScores(input.policy, y.score, x.score) > 0 ? y : x));
  const searched = { plan: best.plan, moves: totalMoves };
  let offerings = best.offerings;
  let allocation = best.allocation;
  let score = best.score;

  // Bounded refinement on the real assignment: try targeted changes for the
  // topics whose 1st-choice demand is least served; keep strict improvements.
  // Refinement cannot fix a provably infeasible input; keep the runtime bounded.
  const effort = infeasible.length > 0 ? 0 : Math.max(0, input.effort ?? 8);
  for (let round = 0; round < effort; round++) {
    const served = new Map<string, number>();
    for (const x of allocation.assignments) {
      if (x.preferenceRank === 1) served.set(x.topicId, (served.get(x.topicId) ?? 0) + 1);
    }
    const hungry = model.topicIds
      .map((t) => ({ t, gap: (model.firstChoices.get(t) ?? 0) - (served.get(t) ?? 0) }))
      .filter((x) => x.gap > 0)
      .sort((x, y) => y.gap - x.gap || cmp(x.t, y.t))
      .slice(0, 3);
    if (hungry.length === 0) break;
    let accepted = false;
    for (const { t } of hungry) {
      for (const candidate of refinements(model, searched.plan, offerings, t)) {
        if (!validDraft(model, candidate)) continue;
        const nextOfferings = toOfferings(model, candidate);
        const nextAllocation = assign(input, nextOfferings);
        const nextScore = scoreOf(input, nextAllocation);
        evaluations++;
        if (compareScores(input.policy, nextScore, score) > 0) {
          searched.plan.splice(0, searched.plan.length, ...candidate);
          offerings = nextOfferings;
          allocation = nextAllocation;
          score = nextScore;
          accepted = true;
          break;
        }
      }
      if (accepted) break;
    }
    if (!accepted) break;
  }

  // Report remaining structural problems.
  const offeredTopics = new Set(offerings.map((o) => o.topicId));
  for (const t of model.topicIds) {
    if (!offeredTopics.has(t)) {
      diagnostics.push({
        kind: 'topic_not_offered',
        topicId: t,
        demand: Math.round(model.demand.get(t) ?? 0),
      });
    }
    const seats = offerings.filter((o) => o.topicId === t).reduce((x, o) => x + o.capacity, 0);
    const first = model.firstChoices.get(t) ?? 0;
    if (first > seats)
      diagnostics.push({
        kind: 'topic_demand_exceeds_seats',
        topicId: t,
        firstChoices: first,
        seats,
      });
  }
  const market = marketLoad(input, allocation);
  if (input.marketCapacity !== null) {
    for (const m of market) {
      if (m.atMarket > input.marketCapacity) {
        diagnostics.push({
          kind: 'market_over_capacity',
          slotId: m.slotId,
          atMarket: m.atMarket,
          capacity: input.marketCapacity,
        });
      }
    }
  }

  // Upper bound on 1st choices: each topic serves at most its first-choice
  // demand and at most the seats of its largest possible offerings.
  // A topic appears at most once per round, so its seats are bounded by the
  // largest available room of its best k rounds.
  const bestPerSlot = model.slots
    .map((sl) =>
      Math.max(
        0,
        ...model.rooms.filter((r) => available(model, r.id, sl.id)).map((r) => r.capacity),
      ),
    )
    .sort((x, y) => y - x);
  const firstBound = model.topicIds.reduce((sum, t) => {
    const fixedCount = fixed.filter((d) => d.topicId === t).length;
    const k = Math.min(Math.max(model.maxOfferings.get(t) ?? 1, fixedCount), model.slots.length);
    const cap = bestPerSlot.slice(0, k).reduce((x, y) => x + y, 0);
    return sum + Math.min(model.firstChoices.get(t) ?? 0, cap);
  }, 0);
  const withPreferences = input.participants.filter((p) => p.preferences.length > 0).length;

  return {
    algorithm: PLANNER_ID,
    offerings,
    allocation,
    score,
    bounds: {
      firstChoices: Math.min(firstBound, withPreferences),
      withPreferences,
      seatsRequired: n * a,
      seatsAvailable: Math.min(seatsAvailable, offerableSeats),
    },
    feasibility:
      infeasible.length > 0
        ? 'provably_infeasible'
        : score.complete === n
          ? 'complete'
          : 'incomplete',
    diagnostics,
    market,
    effort: { searchMoves: searched.moves, evaluations },
  };
}

/** Candidate plan changes that could serve more 1st choices of topic `t`. */
function refinements(
  model: Model,
  current: ReadonlyArray<Draft>,
  offerings: ReadonlyArray<Offering>,
  t: string,
): Draft[][] {
  const out: Draft[][] = [];
  const used = new Set(current.map((d) => cellKey(d.roomId, d.slotId)));
  const mine = current.map((d, i) => ({ d, i })).filter((x) => x.d.topicId === t && !x.d.fixed);
  for (const { d, i } of mine) {
    const room = model.roomById.get(d.roomId);
    // Bigger free room in the same round.
    for (const r of model.rooms) {
      if (!room || r.capacity <= room.capacity) continue;
      if (used.has(cellKey(r.id, d.slotId)) || !available(model, r.id, d.slotId)) continue;
      const next = current.map((x) => ({ ...x }));
      const self = next[i];
      if (self) self.roomId = r.id;
      out.push(next);
      break;
    }
    // Swap rooms with a larger offering of a less demanded topic in the same round.
    for (const [j, other] of current.entries()) {
      if (j === i || other.fixed || other.slotId !== d.slotId) continue;
      const otherRoom = model.roomById.get(other.roomId);
      if (!room || !otherRoom || otherRoom.capacity <= room.capacity) continue;
      if ((model.firstChoices.get(other.topicId) ?? 0) >= (model.firstChoices.get(t) ?? 0))
        continue;
      const next = current.map((x) => ({ ...x }));
      const a = next[i];
      const b = next[j];
      if (a && b) {
        a.roomId = other.roomId;
        b.roomId = d.roomId;
      }
      out.push(next);
    }
    // Move to another round with a free room of at least the same size.
    for (const s of model.slots) {
      if (s.id === d.slotId) continue;
      const free = model.rooms.find(
        (r) =>
          !used.has(cellKey(r.id, s.id)) &&
          available(model, r.id, s.id) &&
          r.capacity >= (room?.capacity ?? 0),
      );
      if (!free) continue;
      const next = current.map((x) => ({ ...x }));
      const self = next[i];
      if (self) {
        self.roomId = free.id;
        self.slotId = s.id;
      }
      out.push(next);
    }
  }
  // Add a repeat if allowed: a free cell in a round without this topic, or
  // replace the least demanded surplus offering there.
  const count = current.filter((d) => d.topicId === t).length;
  if (count < (model.maxOfferings.get(t) ?? 1)) {
    const mySlots = current.filter((d) => d.topicId === t).map((d) => d.slotId);
    for (const s of model.slots) {
      if (mySlots.some((m) => model.overlap.get(m)?.has(s.id))) continue;
      const free = model.rooms.find(
        (r) => !used.has(cellKey(r.id, s.id)) && available(model, r.id, s.id),
      );
      if (free) {
        out.push([
          ...current.map((x) => ({ ...x })),
          { topicId: t, roomId: free.id, slotId: s.id, fixed: false },
        ]);
        continue;
      }
      const load = new Map<string, number>();
      for (const o of offerings) load.set(o.id, 0);
      const weakest = current
        .map((x, j) => ({ x, j }))
        .filter(
          ({ x }) =>
            x.slotId === s.id &&
            !x.fixed &&
            current.filter((y) => y.topicId === x.topicId).length > 1 &&
            (model.firstChoices.get(x.topicId) ?? 0) < (model.firstChoices.get(t) ?? 0),
        )
        .sort(
          (p, q) =>
            (model.firstChoices.get(p.x.topicId) ?? 0) - (model.firstChoices.get(q.x.topicId) ?? 0),
        )[0];
      if (weakest) {
        const next = current.map((x) => ({ ...x }));
        const target = next[weakest.j];
        if (target) target.topicId = t;
        out.push(next);
      }
    }
  }
  return out;
}

export type PlanViolation =
  | { readonly kind: 'room_double_booked'; readonly roomId: string; readonly slotId: string }
  | { readonly kind: 'room_unavailable'; readonly roomId: string; readonly slotId: string }
  | { readonly kind: 'over_room_capacity'; readonly offeringId: string }
  | { readonly kind: 'topic_offered_too_often'; readonly topicId: string; readonly count: number }
  | { readonly kind: 'topic_repeated_in_overlapping_rounds'; readonly topicId: string }
  | {
      readonly kind: 'fixed_offering_missing';
      readonly topicId: string;
      readonly roomId: string;
      readonly slotId: string;
    };

/** Independent check of an offering plan (used after solving and after every manual edit). */
export function validatePlan(
  input: Pick<PlanInput, 'slots' | 'rooms' | 'topics' | 'fixed'>,
  offerings: ReadonlyArray<Pick<Offering, 'id' | 'topicId' | 'roomId' | 'slotId' | 'capacity'>>,
): PlanViolation[] {
  const violations: PlanViolation[] = [];
  const overlap = buildOverlap(input.slots);
  const rooms = new Map(input.rooms.map((r) => [r.id, r]));
  const max = new Map(input.topics.map((t) => [t.id, t.maxOfferings]));
  const cells = new Set<string>();
  const byTopic = new Map<string, string[]>();
  for (const o of offerings) {
    const key = cellKey(o.roomId, o.slotId);
    if (cells.has(key))
      violations.push({ kind: 'room_double_booked', roomId: o.roomId, slotId: o.slotId });
    cells.add(key);
    const room = rooms.get(o.roomId);
    if (!room || room.unavailableSlotIds.includes(o.slotId)) {
      violations.push({ kind: 'room_unavailable', roomId: o.roomId, slotId: o.slotId });
    } else if (o.capacity > room.capacity)
      violations.push({ kind: 'over_room_capacity', offeringId: o.id });
    const list = byTopic.get(o.topicId) ?? [];
    if (list.some((s) => overlap.get(s)?.has(o.slotId))) {
      violations.push({ kind: 'topic_repeated_in_overlapping_rounds', topicId: o.topicId });
    }
    list.push(o.slotId);
    byTopic.set(o.topicId, list);
  }
  for (const [topicId, list] of byTopic) {
    const fixedCount = input.fixed.filter((f) => f.topicId === topicId).length;
    if (list.length > Math.max(max.get(topicId) ?? 1, fixedCount)) {
      violations.push({ kind: 'topic_offered_too_often', topicId, count: list.length });
    }
  }
  for (const f of input.fixed) {
    if (
      !offerings.some(
        (o) => o.topicId === f.topicId && o.roomId === f.roomId && o.slotId === f.slotId,
      )
    ) {
      violations.push({ kind: 'fixed_offering_missing', ...f });
    }
  }
  return violations;
}

export type MissReason = 'not_offered' | 'full' | 'round_taken' | 'enough_better';

/**
 * Why a participant did not get one of their wishes: the topic was not
 * offered, every offering was full, the offering's round was already taken
 * by a better-ranked discussion, or they already had enough better wishes.
 */
export function explainParticipant(
  participant: AllocationParticipant,
  offerings: ReadonlyArray<Offering>,
  assignments: ReadonlyArray<{
    readonly sessionId: string;
    readonly slotId: string;
    readonly topicId: string;
    readonly preferenceRank: number | null;
  }>,
  load: ReadonlyMap<string, number>,
  overlap: ReadonlyMap<string, ReadonlySet<string>>,
  assignmentCount: number,
): Array<{ rank: number; topicId: string; got: boolean; reason: MissReason | null }> {
  const mine = assignments;
  return participant.preferences.map((topicId, i) => {
    const rank = i + 1;
    if (mine.some((m) => m.topicId === topicId)) return { rank, topicId, got: true, reason: null };
    const options = offerings.filter((o) => o.topicId === topicId);
    if (options.length === 0) return { rank, topicId, got: false, reason: 'not_offered' };
    const better = mine.filter((m) => m.preferenceRank !== null && m.preferenceRank < rank);
    if (better.length >= assignmentCount)
      return { rank, topicId, got: false, reason: 'enough_better' };
    const reachable = options.filter(
      (o) => !better.some((m) => overlap.get(m.slotId)?.has(o.slotId)),
    );
    if (reachable.length === 0) return { rank, topicId, got: false, reason: 'round_taken' };
    if (reachable.every((o) => (load.get(o.id) ?? 0) >= o.capacity)) {
      return { rank, topicId, got: false, reason: 'full' };
    }
    return { rank, topicId, got: false, reason: 'round_taken' };
  });
}
