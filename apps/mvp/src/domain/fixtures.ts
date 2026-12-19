/**
 * Deterministic synthetic fixtures. Labels are fictional; no real schools,
 * people or addresses. Used by the seed script, tests and the benchmark.
 */
import { stableHash } from './allocation';

export interface FixtureSlot {
  readonly code: string;
  readonly label: string;
  /** Local wall-clock time on the event day, HH:MM. */
  readonly start: string;
  readonly end: string;
}

export interface FixtureEvent {
  readonly slug: string;
  readonly name: string;
  readonly venue: string;
  readonly timeZone: string;
  readonly date: string;
  readonly schools: ReadonlyArray<{ code: string; name: string; marketSlot: string | null }>;
  readonly rooms: ReadonlyArray<{ code: string; name: string; capacity: number }>;
  readonly slots: ReadonlyArray<FixtureSlot>;
  readonly topics: ReadonlyArray<{ code: string; title: string; description: string }>;
  /** [topicCode, roomCode, slotCode, capacity] */
  readonly sessions: ReadonlyArray<readonly [string, string, string, number]>;
  readonly participantsPerSchool: number;
}

const topics = [
  ['KLIMA', 'Klimaschutz vor Ort', 'Welche Maßnahmen kann eine Kommune selbst beschließen?'],
  ['DIGITAL', 'Digitale Schule', 'Ausstattung, Datenschutz und Medienbildung im Unterricht.'],
  ['VERKEHR', 'Mobilität im ländlichen Raum', 'Bus, Rad und Bahn für Schülerinnen und Schüler.'],
  ['WOHNEN', 'Bezahlbares Wohnen', 'Wie Städte und Gemeinden Wohnraum fördern können.'],
  ['EUROPA', 'Europa und wir', 'Was die Europäische Union im Alltag regelt.'],
  ['ARBEIT', 'Ausbildung und Arbeit', 'Übergang von der Schule in Ausbildung und Studium.'],
  ['DEMOKRATIE', 'Mitbestimmung ab 16', 'Wahlalter, Jugendparlamente und Beteiligung.'],
  ['GESUNDHEIT', 'Gesundheit und Pflege', 'Versorgung in der Region und psychische Gesundheit.'],
] as const;

const slots: FixtureSlot[] = [
  { code: 'S1', label: 'Runde 1', start: '09:30', end: '10:30' },
  { code: 'S2', label: 'Runde 2', start: '10:50', end: '11:50' },
  { code: 'S3', label: 'Runde 3', start: '12:30', end: '13:30' },
];

/** Small human-review fixture: 4 schools × 24 participants = 96. */
export const smallEvent: FixtureEvent = {
  slug: 'demo-forum-2027',
  name: 'Erstwählerforum Demo 2027',
  venue: 'Synthetisches Schulzentrum (Demo)',
  timeZone: 'Europe/Berlin',
  date: '2027-03-11',
  schools: [
    { code: 'NORD', name: 'Gymnasium Nordufer (fiktiv)', marketSlot: 'S1' },
    { code: 'HAFEN', name: 'Oberschule am Hafen (fiktiv)', marketSlot: 'S2' },
    { code: 'GEEST', name: 'Berufsbildende Schule Geest (fiktiv)', marketSlot: 'S3' },
    { code: 'MARSCH', name: 'Gesamtschule Marschland (fiktiv)', marketSlot: 'S1' },
  ],
  rooms: [
    { code: 'A101', name: 'Raum A101', capacity: 24 },
    { code: 'A102', name: 'Raum A102', capacity: 24 },
    { code: 'B201', name: 'Raum B201', capacity: 30 },
    { code: 'AULA', name: 'Aula', capacity: 60 },
  ],
  slots,
  topics: topics.slice(0, 6).map(([code, title, description]) => ({ code, title, description })),
  sessions: [
    ['KLIMA', 'AULA', 'S1', 40],
    ['DIGITAL', 'A101', 'S1', 24],
    ['VERKEHR', 'A102', 'S1', 20],
    ['WOHNEN', 'B201', 'S1', 24],
    ['EUROPA', 'AULA', 'S2', 40],
    ['ARBEIT', 'A101', 'S2', 24],
    ['KLIMA', 'A102', 'S2', 24],
    ['DIGITAL', 'B201', 'S2', 24],
    ['WOHNEN', 'AULA', 'S3', 40],
    ['VERKEHR', 'A101', 'S3', 24],
    ['EUROPA', 'A102', 'S3', 24],
    ['ARBEIT', 'B201', 'S3', 24],
  ],
  participantsPerSchool: 24,
};

/** Benchmark fixture: 12 schools × 100 participants = 1,200; 8 topics, 3 rounds. */
export const largeEvent: FixtureEvent = {
  slug: 'benchmark-forum-1200',
  name: 'Benchmark-Forum 1.200 (synthetisch)',
  venue: 'Synthetisches Veranstaltungszentrum (Demo)',
  timeZone: 'Europe/Berlin',
  date: '2027-03-12',
  schools: Array.from({ length: 12 }, (_, i) => ({
    code: `SCH${String(i + 1).padStart(2, '0')}`,
    name: `Synthetische Schule ${i + 1}`,
    marketSlot: slots[i % 3]?.code ?? null,
  })),
  rooms: Array.from({ length: 10 }, (_, i) => ({
    code: `R${String(i + 1).padStart(2, '0')}`,
    name: `Raum ${i + 1}`,
    capacity: i < 2 ? 120 : 80,
  })),
  slots,
  topics: topics.map(([code, title, description]) => ({ code, title, description })),
  // Each slot: 8 topics across 10 rooms; ~880 seats per slot, 800 attendees per slot.
  sessions: slots.flatMap((slot, s) =>
    Array.from({ length: 10 }, (_, r) => {
      const topic = topics[(r + s * 3) % topics.length]?.[0] ?? 'KLIMA';
      const capacity = r < 2 ? 120 : 80;
      return [topic, `R${String(r + 1).padStart(2, '0')}`, slot.code, capacity] as const;
    }),
  ),
  participantsPerSchool: 100,
};

/**
 * Deterministic synthetic preferences with realistic skew: some topics are more
 * popular. `responseRate` of participants submit; the rest have none.
 */
export function syntheticPreferences(
  participantIds: ReadonlyArray<string>,
  topicIds: ReadonlyArray<string>,
  count: number,
  seed: string,
  responseRate = 0.9,
): Map<string, string[]> {
  const result = new Map<string, string[]>();
  const weights = topicIds.map((_, i) => 1 + ((topicIds.length - i) % 4));
  for (const pid of participantIds) {
    let h = stableHash(`${seed}:${pid}`);
    const next = () => {
      h = stableHash(`${h}`);
      return (h % 1_000_000) / 1_000_000;
    };
    if (next() >= responseRate) continue;
    const pool = topicIds.map((id, i) => ({ id, w: weights[i] ?? 1 }));
    const chosen: string[] = [];
    while (chosen.length < Math.min(count, topicIds.length)) {
      const total = pool.reduce((sum, t) => sum + t.w, 0);
      let pick = next() * total;
      const index = pool.findIndex((t) => {
        pick -= t.w;
        return pick <= 0;
      });
      const [taken] = pool.splice(index === -1 ? pool.length - 1 : index, 1);
      if (taken) chosen.push(taken.id);
    }
    result.set(pid, chosen);
  }
  return result;
}

export function participantLabel(schoolCode: string, n: number): string {
  return `${schoolCode}-Teilnehmende ${String(n).padStart(3, '0')}`;
}

export function participantRef(schoolCode: string, n: number): string {
  return `${schoolCode}-${String(n).padStart(4, '0')}`;
}
