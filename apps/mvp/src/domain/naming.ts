/**
 * Derived identifiers: compact school short codes and URL slugs. Pure and
 * deterministic so the UI can preview what the server will store.
 */

const transliterate = (value: string) =>
  value
    .replaceAll(/ä/gi, (m) => (m === 'Ä' ? 'AE' : 'ae'))
    .replaceAll(/ö/gi, (m) => (m === 'Ö' ? 'OE' : 'oe'))
    .replaceAll(/ü/gi, (m) => (m === 'Ü' ? 'UE' : 'ue'))
    .replaceAll('ß', 'ss')
    .normalize('NFKD')
    .replaceAll(/[\u0300-\u036f]/g, '');

/** Generic words in German school names that say nothing about the school itself. */
const GENERIC = new Set([
  'AM',
  'AN',
  'AUF',
  'BBS',
  'BERUFLICHE',
  'BERUFSBILDENDE',
  'BERUFSKOLLEG',
  'BERUFSSCHULE',
  'BILDUNGSZENTRUM',
  'DAS',
  'DEM',
  'DEN',
  'DER',
  'DIE',
  'EV',
  'FACHOBERSCHULE',
  'FACHSCHULE',
  'FIKTIV',
  'FOERDERSCHULE',
  'FUER',
  'GESAMTSCHULE',
  'GYMNASIUM',
  'GYMNASIALE',
  'HAUPTSCHULE',
  'IGS',
  'IM',
  'IN',
  'INTEGRIERTE',
  'KGS',
  'KOOPERATIVE',
  'OBERSCHULE',
  'OBERSTUFE',
  'REALSCHULE',
  'SCHULE',
  'SCHULEN',
  'SCHULZENTRUM',
  'STAEDTISCHE',
  'STAEDTISCHES',
  'STADTTEILSCHULE',
  'UND',
  'VON',
  'ZU',
  'ZUM',
  'ZUR',
]);

const words = (name: string) =>
  transliterate(name)
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean);

/**
 * Proposes an uppercase short code such as ATHE for "Gymnasium Athenaeum".
 * Collisions with `taken` get a numeric suffix (ATHE2, ATHE3, …). Codes stay
 * within the database pattern `^[A-Z0-9][A-Z0-9-]{0,15}$`.
 */
export function schoolCode(name: string, taken: Iterable<string> = [], length = 4): string {
  const all = words(name);
  const distinctive = all.filter((w) => !GENERIC.has(w));
  const source = distinctive[0] ?? all[0] ?? 'SCHULE';
  const base = source.slice(0, length) || 'S';
  const used = new Set(Array.from(taken, (c) => c.toUpperCase()));
  if (!used.has(base)) return base;
  for (let n = 2; n < 10_000; n++) {
    const candidate = `${base}${n}`;
    if (!used.has(candidate)) return candidate;
  }
  throw new Error('no free school code');
}

/** URL slug: lowercase a–z, 0–9 and single dashes, 2–63 characters. */
export function slugify(name: string): string {
  const slug = transliterate(name)
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replaceAll(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/, '');
  return slug.length >= 2 ? slug : `event-${slug}`.replace(/-$/, '');
}
