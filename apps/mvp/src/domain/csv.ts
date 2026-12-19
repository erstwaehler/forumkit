/**
 * CSV handling for roster import and exports. All cell values are untrusted.
 * Imports are size- and row-limited and validated row by row; exports escape
 * spreadsheet formula prefixes so cells are never evaluated as formulas.
 */

export const MAX_CSV_BYTES = 512 * 1024;
export const MAX_ROSTER_ROWS = 5000;
/** Minimal roster: school and an opaque reference. */
export const ROSTER_HEADER = ['schule', 'referenz'] as const;
/** Only accepted when the event collects names (off by default). */
export const ROSTER_HEADER_WITH_NAME = ['schule', 'referenz', 'name'] as const;

export type CsvParseResult =
  | { readonly ok: true; readonly rows: string[][] }
  | { readonly ok: false; readonly message: string };

/** RFC 4180 parser accepting `,` or `;` delimiters (German spreadsheet default). */
export function parseCsv(text: string): CsvParseResult {
  if (new TextEncoder().encode(text).length > MAX_CSV_BYTES) {
    return { ok: false, message: 'Die Datei ist größer als 512 KB.' };
  }
  const source = text.replace(/^\uFEFF/, '');
  const firstLine = source.split(/\r?\n/, 1)[0] ?? '';
  const delimiter = firstLine.split(';').length > firstLine.split(',').length ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"' && cell.length === 0) quoted = true;
    else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && source[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (quoted) return { ok: false, message: 'Ein Anführungszeichen wurde nicht geschlossen.' };
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return { ok: true, rows: rows.filter((r) => r.some((c) => c.trim().length > 0)) };
}

export interface RosterRow {
  readonly line: number;
  readonly schoolCode: string;
  readonly ref: string | null;
  /** Name, only when the event collects names and the cell is not empty. */
  readonly label: string | null;
}

export interface RowError {
  readonly line: number;
  readonly message: string;
}

export interface RosterValidation {
  readonly rows: ReadonlyArray<RosterRow>;
  readonly errors: ReadonlyArray<RowError>;
}

const refPattern = /^[A-Za-z0-9_-]{1,40}$/;
const formulaPrefix = /^[=+\-@\t\r]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point.
const controlChars = /[\u0000-\u001f\u007f]/;

export function validateRoster(
  parsed: ReadonlyArray<ReadonlyArray<string>>,
  schoolCodes: ReadonlySet<string>,
  existingRefs: ReadonlySet<string>,
  options: { readonly collectNames: boolean } = { collectNames: false },
): RosterValidation {
  const errors: RowError[] = [];
  const rows: RosterRow[] = [];
  const [header, ...body] = parsed;
  const normalizedHeader = (header ?? []).map((h) => h.trim().toLowerCase());
  const matches = (expected: ReadonlyArray<string>) =>
    normalizedHeader.length === expected.length &&
    expected.every((h, i) => normalizedHeader[i] === h);
  const withName = matches(ROSTER_HEADER_WITH_NAME);
  if (withName && !options.collectNames) {
    return {
      rows: [],
      errors: [
        {
          line: 1,
          message:
            'Für diese Veranstaltung werden keine Namen erfasst. Entferne die Spalte „name“.',
        },
      ],
    };
  }
  if (!withName && !matches(ROSTER_HEADER)) {
    const allowed = options.collectNames
      ? `„${ROSTER_HEADER.join(',')}“ oder „${ROSTER_HEADER_WITH_NAME.join(',')}“`
      : `„${ROSTER_HEADER.join(',')}“`;
    return { rows: [], errors: [{ line: 1, message: `Kopfzeile muss ${allowed} lauten.` }] };
  }
  const columns = withName ? 3 : 2;
  if (body.length === 0)
    return { rows: [], errors: [{ line: 2, message: 'Keine Datenzeilen gefunden.' }] };
  if (body.length > MAX_ROSTER_ROWS) {
    return {
      rows: [],
      errors: [{ line: 1, message: `Höchstens ${MAX_ROSTER_ROWS} Zeilen pro Import.` }],
    };
  }
  const seenRefs = new Map<string, number>();
  body.forEach((cells, index) => {
    const line = index + 2;
    if (cells.length !== columns) {
      errors.push({ line, message: `Erwartet ${columns} Spalten, gefunden ${cells.length}.` });
      return;
    }
    const [schoolRaw = '', refRaw = '', labelRaw = ''] = cells;
    const schoolCode = schoolRaw.trim().toUpperCase();
    const ref = refRaw.trim();
    const label = labelRaw.trim();
    const rowErrors: string[] = [];
    if (!schoolCodes.has(schoolCode))
      rowErrors.push(`Unbekannter Schulcode „${schoolCode.slice(0, 20)}“.`);
    if (ref.length > 0) {
      if (!refPattern.test(ref))
        rowErrors.push('Referenz: nur A–Z, 0–9, _ und -, höchstens 40 Zeichen.');
      else if (existingRefs.has(ref)) rowErrors.push(`Referenz „${ref}“ existiert bereits.`);
      else if (seenRefs.has(ref))
        rowErrors.push(`Referenz „${ref}“ doppelt (auch in Zeile ${seenRefs.get(ref)}).`);
      else seenRefs.set(ref, line);
    }
    if (label.length > 80) rowErrors.push('Name: höchstens 80 Zeichen.');
    else if (formulaPrefix.test(label)) rowErrors.push('Name darf nicht mit = + - @ beginnen.');
    else if (controlChars.test(label)) rowErrors.push('Name enthält Steuerzeichen.');
    if (rowErrors.length > 0) errors.push({ line, message: rowErrors.join(' ') });
    else
      rows.push({
        line,
        schoolCode,
        ref: ref.length > 0 ? ref : null,
        label: label.length > 0 ? label : null,
      });
  });
  return { rows, errors };
}

/** Neutralizes spreadsheet formula injection and quotes as needed. */
export function csvCell(value: string | number | null | undefined): string {
  let text = value === null || value === undefined ? '' : String(value);
  if (formulaPrefix.test(text)) text = `'${text}`;
  if (/[",;\n\r]/.test(text)) text = `"${text.replaceAll('"', '""')}"`;
  return text;
}

export function toCsv(
  rows: ReadonlyArray<ReadonlyArray<string | number | null | undefined>>,
): string {
  return `\uFEFF${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

/** Example file; an empty reference is generated on import. */
export const rosterTemplate = (collectNames: boolean) =>
  collectNames
    ? toCsv([
        [...ROSTER_HEADER_WITH_NAME],
        ['ATHE', 'ATHE-0101', 'Beispielname A'],
        ['HAFE', '', ''],
      ])
    : toCsv([[...ROSTER_HEADER], ['ATHE', 'ATHE-0101'], ['HAFE', '']]);
