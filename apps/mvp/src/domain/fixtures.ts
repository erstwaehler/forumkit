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
  /** `code` is what `schoolCode(name)` generates; `size` is the synthetic roster size. */
  readonly schools: ReadonlyArray<{ code: string; name: string; size: number }>;
  readonly rooms: ReadonlyArray<{ code: string; name: string; capacity: number }>;
  readonly slots: ReadonlyArray<FixtureSlot>;
  readonly topics: ReadonlyArray<{ code: string; title: string; description: string }>;
  /** How often each topic may be offered (default 1 = once). */
  readonly maxOfferings?: number;
  /** Manually planned sessions [topicCode, roomCode, slotCode, capacity] (pre-solver baseline only). */
  readonly sessions: ReadonlyArray<readonly [string, string, string, number]>;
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
  ['KULTUR', 'Jugendkultur und Freizeit', 'Treffpunkte, Vereine und Kulturangebote.'],
  ['SICHERHEIT', 'Sicherheit im Alltag', 'Polizei, Prävention und Zivilcourage.'],
  ['RENTE', 'Generationengerechtigkeit', 'Rente, Schulden und wer was bezahlt.'],
  ['MIGRATION', 'Ankommen und Zusammenleben', 'Integration, Sprache und Teilhabe.'],
  ['ENERGIE', 'Energiepreise', 'Strom, Heizen und die Energiewende.'],
  ['LANDWIRTSCHAFT', 'Landwirtschaft und Ernährung', 'Höfe, Preise und regionale Lebensmittel.'],
  ['MEDIEN', 'Nachrichten und Desinformation', 'Wie Informationen entstehen und geprüft werden.'],
  ['BILDUNG', 'Schule der Zukunft', 'Lehrkräftemangel, Ganztag und Lernmittel.'],
  ['SPORT', 'Sport und Vereine', 'Sportstätten, Ehrenamt und Förderung.'],
  ['TIERSCHUTZ', 'Tierschutz', 'Haltung, Kontrollen und Verantwortung.'],
  ['INTERNET', 'Netzpolitik', 'Plattformen, Datenschutz und digitale Rechte.'],
  ['FRIEDEN', 'Frieden und Sicherheit', 'Bundeswehr, Bündnisse und Diplomatie.'],
  ['GLEICH', 'Gleichberechtigung', 'Chancen, Löhne und Teilhabe.'],
  ['WASSER', 'Wasser und Klimaanpassung', 'Hitze, Starkregen und Vorsorge vor Ort.'],
  ['KOMMUNE', 'Wie eine Gemeinde entscheidet', 'Rat, Verwaltung und Bürgerbeteiligung.'],
  ['WIRTSCHAFT', 'Wirtschaft in der Region', 'Betriebe, Fachkräfte und Strukturwandel.'],
] as const;

const topicRows = (n: number) =>
  topics.slice(0, n).map(([code, title, description]) => ({ code, title, description }));

const slots: FixtureSlot[] = [
  { code: 'S1', label: 'Runde 1', start: '09:30', end: '10:30' },
  { code: 'S2', label: 'Runde 2', start: '10:50', end: '11:50' },
  { code: 'S3', label: 'Runde 3', start: '12:30', end: '13:30' },
];

/**
 * Small review fixture modelled on an Erstwählerforum day: 5 fictional schools
 * of uneven size (140 synthetic participants), ordinary classrooms plus a few
 * larger rooms, 10 topics, 3 rounds. Every participant gets 2 discussions; the
 * remaining round is the political market, visited in mixed school groups.
 * Numbers are illustrative only; they do not describe a real event.
 */
export const smallEvent: FixtureEvent = {
  slug: 'demo-forum-2027',
  name: 'Erstwählerforum Demo 2027',
  venue: 'Synthetisches Schulzentrum (Demo)',
  timeZone: 'Europe/Berlin',
  date: '2027-03-11',
  schools: [
    { code: 'ATHE', name: 'Gymnasium Athenaeum (fiktiv)', size: 34 },
    { code: 'HAFE', name: 'Oberschule am Hafen (fiktiv)', size: 30 },
    { code: 'GEES', name: 'Berufsbildende Schulen Geest (fiktiv)', size: 28 },
    { code: 'MARS', name: 'Integrierte Gesamtschule Marschland (fiktiv)', size: 26 },
    { code: 'DEIC', name: 'Gymnasium am Deich (fiktiv)', size: 22 },
  ],
  rooms: [
    { code: 'A101', name: 'Raum A101', capacity: 30 },
    { code: 'A102', name: 'Raum A102', capacity: 30 },
    { code: 'A103', name: 'Raum A103', capacity: 28 },
    { code: 'B201', name: 'Raum B201', capacity: 32 },
    { code: 'B202', name: 'Raum B202', capacity: 26 },
    { code: 'BIB', name: 'Bibliothek', capacity: 24 },
    { code: 'MENSA', name: 'Mensa', capacity: 60 },
  ],
  slots,
  topics: topicRows(10),
  sessions: [
    ['KLIMA', 'MENSA', 'S1', 60],
    ['DIGITAL', 'A101', 'S1', 30],
    ['VERKEHR', 'A102', 'S1', 30],
    ['WOHNEN', 'B201', 'S1', 32],
    ['EUROPA', 'A101', 'S2', 30],
    ['ARBEIT', 'A102', 'S2', 30],
    ['DEMOKRATIE', 'B201', 'S2', 32],
    ['GESUNDHEIT', 'A103', 'S2', 28],
    ['KULTUR', 'A101', 'S3', 30],
    ['SICHERHEIT', 'A102', 'S3', 30],
    ['KLIMA', 'B201', 'S3', 32],
    ['DIGITAL', 'A103', 'S3', 28],
  ],
};

/**
 * Second, deliberately small event in another organization, used to show and
 * test isolation between events.
 */
export const otherEvent: FixtureEvent = {
  slug: 'regionalforum-sued-demo',
  name: 'Regionalforum Süd (Demo)',
  venue: 'Synthetisches Rathaus (Demo)',
  timeZone: 'Europe/Berlin',
  date: '2027-05-06',
  schools: [
    { code: 'LIND', name: 'Lindenschule (fiktiv)', size: 12 },
    { code: 'BERG', name: 'Gymnasium Bergblick (fiktiv)', size: 10 },
  ],
  rooms: [{ code: 'SAAL', name: 'Ratssaal', capacity: 40 }],
  slots: slots.slice(0, 2),
  topics: topicRows(3),
  sessions: [],
};

/**
 * Benchmark fixture: 6 fictional schools of uneven size (1,200 participants),
 * 24 topics, ordinary classrooms (24–32) plus an assembly hall and two larger
 * rooms, 3 rounds. Seating everyone twice needs 2,400 of the 2,610 seats in
 * all rooms and rounds, so the benchmark is deliberately tight.
 */
export const largeEvent: FixtureEvent = {
  slug: 'benchmark-forum-1200',
  name: 'Benchmark-Forum 1.200 (synthetisch)',
  venue: 'Synthetisches Veranstaltungszentrum (Demo)',
  timeZone: 'Europe/Berlin',
  date: '2027-03-12',
  schools: (
    [
      ['AHOR', 'Ahorn', 260],
      ['BIRK', 'Birke', 230],
      ['EICH', 'Eiche', 210],
      ['LIND', 'Linde', 190],
      ['ULME', 'Ulme', 170],
      ['WEID', 'Weide', 140],
    ] as const
  ).map(([code, tree, size]) => ({ code, name: `Schule ${tree} (synthetisch)`, size })),
  rooms: [
    { code: 'AULA', name: 'Aula', capacity: 150 },
    { code: 'H1', name: 'Halle 1', capacity: 80 },
    { code: 'H2', name: 'Halle 2', capacity: 80 },
    ...Array.from({ length: 20 }, (_, i) => ({
      code: `R${String(i + 1).padStart(2, '0')}`,
      name: `Raum ${i + 1}`,
      capacity: [24, 26, 28, 30, 32][i % 5] ?? 28,
    })),
  ],
  slots,
  topics: topicRows(24),
  // 1,200 people need ~2,400 seats: topics may run up to 3 times (organizer opt-in).
  maxOfferings: 3,
  // Manual plan (pre-solver baseline): every room in every round, topics rotated.
  sessions: slots.flatMap((slot, s) =>
    [
      'AULA',
      'H1',
      'H2',
      ...Array.from({ length: 20 }, (_, i) => `R${String(i + 1).padStart(2, '0')}`),
    ].map((room, r) => {
      const topic = topics[(r + s * 5) % 24]?.[0] ?? 'KLIMA';
      const capacity =
        room === 'AULA'
          ? 150
          : room.startsWith('H')
            ? 80
            : ([24, 26, 28, 30, 32][(r - 3) % 5] ?? 28);
      return [topic, room, slot.code, capacity] as const;
    }),
  ),
};

/**
 * Deterministic synthetic preferences with a strong, uneven skew: topic
 * popularity falls off roughly like 1/(1 + 0.45·i), so the first topics are
 * several times as popular as the last. `responseRate` of participants submit;
 * the rest have none.
 */
export function syntheticPreferences(
  participantIds: ReadonlyArray<string>,
  topicIds: ReadonlyArray<string>,
  count: number,
  seed: string,
  responseRate = 0.9,
): Map<string, string[]> {
  const result = new Map<string, string[]>();
  const weights = topicIds.map((_, i) => 1 / (1 + 0.45 * i));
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
