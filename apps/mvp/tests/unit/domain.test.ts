import { describe, expect, test } from 'bun:test';
import {
  groupCode,
  INVITATION_LENGTH,
  normalizeCode,
  normalizeTicketInput,
  randomCode,
  TICKET_LENGTH,
} from '../../src/domain/codes';
import { csvCell, parseCsv, rosterTemplate, toCsv, validateRoster } from '../../src/domain/csv';
import { canTransition, PHASES, scheduleVisible, structureEditable } from '../../src/domain/phases';
import { isValidTimeZone, localParts, zonedToUtc } from '../../src/domain/time';
import { loadConfig } from '../../src/server/config.server';

describe('codes', () => {
  test('random codes are high-entropy, unique and round-trip through normalization', () => {
    const codes = new Set(Array.from({ length: 2000 }, () => randomCode()));
    expect(codes.size).toBe(2000);
    for (const code of [...codes].slice(0, 50)) {
      expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{20}$/);
      expect(normalizeCode(groupCode(code).toLowerCase(), INVITATION_LENGTH)).toBe(code);
    }
  });

  test('rejects malformed input and maps confusable letters', () => {
    expect(normalizeCode('short', INVITATION_LENGTH)).toBeNull();
    expect(normalizeCode('U'.repeat(20), INVITATION_LENGTH)).toBeNull();
    expect(normalizeCode('x'.repeat(200), INVITATION_LENGTH)).toBeNull();
    expect(normalizeCode('OOOO-IIII-LLLL-0000-1111', INVITATION_LENGTH)).toBe(
      '00001111111100001111',
    );
  });

  test('ticket input accepts QR payload or typed code', () => {
    const code = randomCode(TICKET_LENGTH);
    expect(normalizeTicketInput(`FKT1:${code}`)).toBe(code);
    expect(normalizeTicketInput(groupCode(code, 5).toLowerCase())).toBe(code);
    expect(normalizeTicketInput('FKT1:')).toBeNull();
  });
});

describe('csv', () => {
  test('parses quotes, semicolons and BOM', () => {
    const parsed = parseCsv('\uFEFFa;b;c\r\n"x;y";"he said ""hi""";z\n');
    expect(parsed).toEqual({
      ok: true,
      rows: [
        ['a', 'b', 'c'],
        ['x;y', 'he said "hi"', 'z'],
      ],
    });
    expect(parseCsv('a,"unterminated\n').ok).toBe(false);
    expect(parseCsv('x'.repeat(600 * 1024)).ok).toBe(false);
  });

  test('template is valid and roster validation reports row-specific errors', () => {
    const template = parseCsv(rosterTemplate);
    if (!template.ok) throw new Error('template');
    const schools = new Set(['NORD', 'HAFEN']);
    expect(validateRoster(template.rows, schools, new Set()).errors).toEqual([]);
    const result = validateRoster(
      [
        ['schule', 'referenz', 'anzeigename'],
        ['nord', 'A-1', 'Gut'],
        ['NORD', 'A-1', 'Doppelt'],
        ['NORD', 'EXIST', 'Vorhanden'],
        ['NORD', 'bad ref!', 'X'],
        ['NORD', '', '@SUM(1)'],
        ['NORD', '', ''],
        ['NORD', 'only-two'],
      ],
      schools,
      new Set(['EXIST']),
    );
    expect(result.rows.map((r) => r.line)).toEqual([2]);
    expect(result.errors.map((e) => e.line)).toEqual([3, 4, 5, 6, 7, 8]);
    expect(validateRoster([['falsch']], schools, new Set()).errors[0]?.line).toBe(1);
  });

  test('exports neutralize spreadsheet formulas', () => {
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('+1')).toBe("'+1");
    expect(csvCell('-2')).toBe("'-2");
    expect(csvCell('@a')).toBe("'@a");
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(toCsv([['a', 1, null]])).toBe('\uFEFFa,1,\r\n');
  });
});

describe('phases', () => {
  test('only explicit transitions are allowed', () => {
    expect(canTransition('draft', 'preferences_open')).toBe(true);
    expect(canTransition('draft', 'admission')).toBe(false);
    expect(canTransition('preferences_open', 'allocation_published')).toBe(false);
    expect(canTransition('allocation_published', 'admission')).toBe(true);
    for (const phase of PHASES) expect(canTransition(phase, phase)).toBe(false);
    expect(structureEditable('allocation_published')).toBe(false);
    expect(structureEditable('allocation_draft')).toBe(true);
    expect(scheduleVisible('allocation_draft')).toBe(false);
    expect(scheduleVisible('admission')).toBe(true);
  });
});

describe('time', () => {
  test('converts wall-clock times in the event time zone, including DST', () => {
    expect(zonedToUtc('2027-03-11', '09:30', 'Europe/Berlin')?.toISOString()).toBe(
      '2027-03-11T08:30:00.000Z',
    );
    expect(zonedToUtc('2027-07-01', '09:30', 'Europe/Berlin')?.toISOString()).toBe(
      '2027-07-01T07:30:00.000Z',
    );
    expect(localParts('2027-07-01T07:30:00.000Z', 'Europe/Berlin')).toEqual({
      date: '2027-07-01',
      time: '09:30',
    });
    expect(zonedToUtc('2027-13-01', '09:30', 'Europe/Berlin')).toBeNull();
    expect(isValidTimeZone('Europe/Berlin')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
  });
});

describe('configuration guard', () => {
  const valid = {
    APP_ENV: 'development',
    MVP_DEMO_MODE: 'true',
    MVP_DATABASE_URL: 'postgres://forumkit_mvp_app:pw@127.0.0.1:55439/forumkit_mvp',
    MVP_BASE_URL: 'http://127.0.0.1:3410',
    MVP_AUTH_SECRET: 'a'.repeat(40),
    MVP_TICKET_SECRET: 'b'.repeat(40),
  };
  test('accepts the local demo configuration', () => {
    expect(loadConfig(valid).databaseName).toBe('forumkit_mvp');
  });
  test.each([
    ['production environment', { APP_ENV: 'production' }],
    ['missing demo mode', { MVP_DEMO_MODE: 'false' }],
    ['remote database', { MVP_DATABASE_URL: 'postgres://u:p@db.example.org/forumkit_mvp' }],
    ['non-MVP database name', { MVP_DATABASE_URL: 'postgres://u:p@127.0.0.1/forumkit_core' }],
    ['superuser', { MVP_DATABASE_URL: 'postgres://postgres:p@127.0.0.1/forumkit_mvp' }],
    ['public origin', { MVP_BASE_URL: 'https://forumkit.example.org' }],
    ['weak secret', { MVP_AUTH_SECRET: 'short' }],
  ])('rejects %s', (_, override) => {
    expect(() => loadConfig({ ...valid, ...override })).toThrow();
  });
});
