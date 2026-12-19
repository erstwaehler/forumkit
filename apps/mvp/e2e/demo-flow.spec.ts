/**
 * Full demo path with separate role sessions: organizer (events, CSV import,
 * invitation link) → participant via link (ranked choices) → organizer
 * (close, allocate, publish, staff links) → participant schedule and pass →
 * scanner via link (QR camera + manual) → Info Point via link. Plus event
 * isolation between organizations and the command palette.
 */
import { type Browser, chromium, expect, type Page, test } from '@playwright/test';
import { choose, confirm, type E2EFixture, fixture, login, open, qrVideo } from './helpers';

test.describe.configure({ mode: 'serial' });

let data: E2EFixture;
let participantLink = '';
let scannerLink = '';
let infoLink = '';
let ticketCode = '';

test.beforeAll(async () => {
  data = await fixture();
});

const eventPath = () => `/orga/${data.eventSlug}`;

async function mobile(browser: Browser) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  return { context, page: await context.newPage() };
}

/** Opens an invitation link; the token must be gone from the address bar afterwards. */
async function follow(page: Page, link: string) {
  const url = new URL(link);
  await open(page, `${url.pathname}${url.hash}`);
}

test('organizer lands on the event list and only sees own organization', async ({ page }) => {
  await login(page, data.organizer);
  await expect(page).toHaveURL(/\/orga$/);
  await expect(page.getByRole('link', { name: 'Erstwählerforum Demo 2027' })).toBeVisible();
  await expect(page.getByText('Regionalforum Süd (Demo)')).toHaveCount(0);
  // Another organization's event is "not found", not "forbidden".
  await open(page, `/orga/${data.otherEventSlug}`);
  await expect(page.getByRole('heading', { name: 'Seite nicht gefunden' })).toBeVisible();
});

test('organizer imports a roster via CSV and issues a personal link', async ({ page }) => {
  await login(page, data.organizer);
  await page.getByRole('link', { name: 'Erstwählerforum Demo 2027' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Übersicht' })).toBeVisible();
  await page.getByRole('link', { name: 'Teilnehmende' }).first().click();
  await expect(page.getByRole('heading', { name: 'Teilnehmende', level: 1 })).toBeVisible();

  const csv = page.getByLabel('oder CSV-Inhalt einfügen');
  // Invalid file: unknown school and formula prefix → nothing saved.
  await csv.fill('schule,referenz\nNOPE,E2E-X\nATHE,=SUMME(A1)\n');
  await page.getByRole('button', { name: 'Vorschau prüfen' }).click();
  await expect(page.getByText('Zeile 2: Unbekannter Schulcode')).toBeVisible();
  await expect(page.getByText(/Zeile 3: Referenz/)).toBeVisible();
  await expect(page.getByRole('button', { name: /importieren/i })).toBeDisabled();
  // Names are not collected for this event: a name column is refused.
  await csv.fill('schule,referenz,name\nATHE,E2E-N,Name\n');
  await page.getByRole('button', { name: 'Vorschau prüfen' }).click();
  await expect(page.getByText(/keine Namen erfasst/)).toBeVisible();

  await csv.fill('schule,referenz\nATHE,E2E-0001\nHAFE,\n');
  await page.getByRole('button', { name: 'Vorschau prüfen' }).click();
  await expect(page.getByText('2 gültige Zeile(n), 0 fehlerhafte Zeile(n).')).toBeVisible();
  await page.getByRole('button', { name: '2 Teilnehmende importieren' }).click();
  await expect(page.getByText('2 Teilnehmende importiert.')).toBeVisible();

  await page.getByLabel('Referenz', { exact: true }).fill('E2E-0001');
  await page.getByRole('button', { name: 'Suchen', exact: true }).click();
  await page.getByRole('button', { name: 'Neuer Link für E2E-0001' }).click();
  await confirm(page, 'Neuen Link erzeugen');
  participantLink = (await page.getByTestId('issued-link').textContent()) ?? '';
  expect(participantLink).toMatch(/^http:\/\/127\.0\.0\.1:3411\/einladung#[0-9A-Z]{20}$/);
});

test('participant opens the link on a phone and ranks three distinct topics', async ({
  browser,
}) => {
  const { context, page } = await mobile(browser);
  await follow(page, participantLink);
  await expect(page.getByRole('heading', { name: 'Deine Wunschthemen' })).toBeVisible();
  // The token is removed from the address bar and history.
  expect(new URL(page.url()).hash).toBe('');
  expect(page.url()).not.toContain(new URL(participantLink).hash.slice(1));
  await expect(page.getByText('Angemeldet als E2E-0001')).toBeVisible();

  await choose(page, '1. Wunsch', 'Klimaschutz vor Ort');
  await choose(page, '2. Wunsch', 'Europa und wir');
  // A topic already chosen cannot be chosen again.
  await page.getByRole('combobox', { name: '3. Wunsch' }).click();
  await expect(page.getByRole('option', { name: 'Klimaschutz vor Ort' })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
  await page.getByRole('option', { name: 'Digitale Schule', exact: true }).click();
  await page.getByRole('button', { name: 'Wünsche abgeben' }).click();
  await expect(page.getByText('Deine Wünsche wurden gespeichert.')).toBeVisible();

  await open(page, '/teilnahme/themen');
  await expect(page.getByRole('combobox', { name: '1. Wunsch' })).toHaveText(/Klimaschutz vor Ort/);
  await choose(page, '3. Wunsch', 'Bezahlbares Wohnen');
  await page.getByRole('button', { name: 'Änderungen speichern' }).click();
  await expect(page.getByText('Deine Wünsche wurden gespeichert.')).toBeVisible();

  // A used link cannot be replayed beyond its limit, and participants never reach organizer pages.
  await open(page, eventPath());
  await expect(page).toHaveURL(/\/orga\/anmelden$/);
  // The root page sends a participant straight to their view.
  await open(page, '/');
  await expect(page).toHaveURL(/\/teilnahme\/themen$/);
  await context.close();
});

test('organizer closes choices, allocates, publishes and creates staff links', async ({ page }) => {
  await login(page, data.organizer);
  await open(page, eventPath());
  await expect(page.getByText(/von 142/).first()).toBeVisible();
  await page.getByRole('button', { name: 'Wunschabgabe schließen' }).click();
  await confirm(page, 'Wunschabgabe schließen');
  await expect(page.getByText('Wünsche geschlossen').first()).toBeVisible();

  await page.getByRole('link', { name: 'Zuteilung' }).first().click();
  await page.getByRole('button', { name: 'Neue Version berechnen' }).click();
  await expect(page.getByRole('heading', { name: /Version 1 – Entwurf/ })).toBeVisible();
  await expect(page.getByText('Keine Verstöße gegen harte Regeln')).toBeVisible();
  await page.getByRole('button', { name: 'Veröffentlichen' }).click();
  await confirm(page, 'Veröffentlichen');
  await expect(page.getByRole('heading', { name: /Version 1 – Veröffentlicht/ })).toBeVisible();

  await page.getByRole('link', { name: 'Einlass' }).first().click();
  await page.getByRole('button', { name: 'Einlass öffnen' }).click();
  await confirm(page, 'Einlass öffnen');
  await expect(page.getByRole('button', { name: 'Einlass schließen' })).toBeVisible();
  await expect(page.locator('[aria-current="step"]')).toHaveText('Einlass');

  await page.getByRole('link', { name: 'Zugänge' }).first().click();
  await page.getByRole('button', { name: 'Link erzeugen' }).click();
  scannerLink = (await page.getByTestId('staff-link').textContent()) ?? '';
  await choose(page, 'Rolle', 'Info-Point');
  await page.getByRole('button', { name: 'Link erzeugen' }).click();
  await expect(page.getByText('Link für „Info-Point Foyer“')).toBeVisible();
  infoLink = (await page.getByTestId('staff-link').textContent()) ?? '';
  expect(scannerLink).toContain('/einladung#');
  expect(infoLink).toContain('/einladung#');
  expect(infoLink).not.toBe(scannerLink);
});

test('participant sees schedule with mixed market slot and the QR pass', async ({ browser }) => {
  const { context, page } = await mobile(browser);
  await open(page, '/teilnahme');
  await page.getByLabel('Einladungscode').fill(participantLink);
  await page.getByRole('button', { name: 'Weiter' }).click();
  await expect(page.getByText('Wunschabgabe geschlossen')).toBeVisible();
  await page.getByRole('link', { name: 'Zeitplan' }).click();
  await expect(page.getByRole('heading', { name: 'Dein Zeitplan' })).toBeVisible();
  await expect(page.getByText('Politischer Markt')).toBeVisible();
  await page.getByRole('link', { name: 'Pass', exact: true }).click();
  await expect(page.getByRole('img', { name: 'QR-Code für den Einlass' })).toBeVisible();
  ticketCode = (await page.getByTestId('ticket-code').textContent()) ?? '';
  expect(ticketCode).toMatch(/^[0-9A-Z]{5}(-[0-9A-Z]{5}){4}$/);
  await context.close();
});

test('scanner admits once by QR camera, then reports the duplicate by manual entry', async ({
  browser: _browser,
}, info) => {
  const video = await qrVideo(`FKT1:${ticketCode.replaceAll('-', '')}`, info.outputPath('camera'));
  const camBrowser = await chromium.launch({
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-video-capture=${video}`,
    ],
  });
  const context = await camBrowser.newContext({
    baseURL: 'http://127.0.0.1:3411',
    viewport: { width: 390, height: 844 },
    permissions: ['camera'],
  });
  const scan = await context.newPage();
  await follow(scan, scannerLink);
  await expect(scan).toHaveURL(/\/scan$/);
  await expect(scan.getByRole('heading', { name: 'Einlass' })).toBeVisible();

  await scan.getByRole('button', { name: 'Kamera starten' }).click();
  await expect(scan.getByTestId('scan-result')).toContainText('Eingelassen', { timeout: 30_000 });
  await expect(scan.getByTestId('scan-result')).toContainText('E2E-0001');
  await scan.getByRole('button', { name: 'Kamera stoppen' }).click();

  await scan.getByLabel('Code manuell eingeben').fill(ticketCode.toLowerCase());
  await scan.getByRole('button', { name: 'Prüfen' }).click();
  await expect(scan.getByTestId('scan-result')).toContainText('Bereits eingelassen');

  await scan.getByLabel('Code manuell eingeben').fill('FKT1:AAAAAAAAAAAAAAAAAAAAAAAAA');
  await scan.getByRole('button', { name: 'Prüfen' }).click();
  await expect(scan.getByTestId('scan-result')).toContainText('Ungültiger Code');

  // The scanner session cannot reach organizer pages or the Info Point.
  await open(scan, eventPath());
  await expect(scan).toHaveURL(/\/orga\/anmelden$/);
  await open(scan, '/info');
  await expect(scan.getByRole('heading', { name: 'Info-Point' })).toBeVisible();
  await expect(scan.getByLabel('Info-Point-Code')).toBeVisible();
  await camBrowser.close();
});

test('Info Point looks up a person by reference without seeing preferences', async ({
  browser,
}) => {
  const { context, page } = await mobile(browser);
  await follow(page, infoLink);
  await expect(page).toHaveURL(/\/info$/);
  await expect(page.getByRole('heading', { name: 'Person nachschlagen' })).toBeVisible();
  // Names are not collected for this event, so there is no name search.
  await expect(page.getByRole('radio', { name: 'Name' })).toHaveCount(0);
  await page.getByRole('textbox', { name: 'Referenz' }).fill('e2e-0001');
  await page.getByRole('button', { name: 'Suchen', exact: true }).click();
  const card = page.getByTestId('info-person');
  await expect(card).toContainText('E2E-0001');
  await expect(card).toContainText('Pass aktiv');
  await expect(card).toContainText('eingelassen');
  await expect(card).toContainText('Raum:');
  await expect(card).toContainText('Politischer Markt');
  await expect(card).not.toContainText('Wunsch');

  await page
    .locator('label')
    .filter({ hasText: /^Schule$/ })
    .click();
  await expect(page.getByRole('radio', { name: 'Schule' })).toBeChecked();
  await page.getByRole('textbox', { name: 'Schule oder Kürzel' }).fill('HAFE');
  await page.getByRole('button', { name: 'Suchen', exact: true }).click();
  await expect(page.getByText(/Treffer/)).toBeVisible();
  await context.close();
});

test('other organization sees only its own event', async ({ page }) => {
  await login(page, data.otherOrganizer);
  await expect(page.getByRole('link', { name: 'Regionalforum Süd (Demo)' })).toBeVisible();
  await expect(page.getByText('Erstwählerforum Demo 2027')).toHaveCount(0);
  await open(page, eventPath());
  await expect(page.getByRole('heading', { name: 'Seite nicht gefunden' })).toBeVisible();
});

test('command palette navigates and new events can be created, archived and restored', async ({
  page,
}) => {
  await login(page, data.organizer);
  await open(page, eventPath());
  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: 'Suchen und Aktionen' });
  await expect(palette).toBeVisible();
  await page.keyboard.type('Räume');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`${eventPath()}/raeume$`));
  await expect(page.getByRole('heading', { level: 1, name: 'Räume' })).toBeVisible();

  await open(page, '/orga');
  await page.getByRole('button', { name: 'Neue Veranstaltung' }).click();
  await page.getByLabel('Name').fill('Zweites Forum E2E');
  await page.getByLabel('Datum').fill('2027-09-15');
  await page.getByRole('button', { name: 'Anlegen' }).click();
  await expect(page).toHaveURL(/\/orga\/zweites-forum-e2e\/einstellungen$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Einstellungen' })).toBeVisible();

  await open(page, '/orga');
  const card = page.getByRole('listitem').filter({ hasText: 'Zweites Forum E2E' });
  await card.getByRole('button', { name: 'Archivieren' }).click();
  await confirm(page, 'Archivieren');
  await page.getByText('Archiv (1)').click();
  await page.getByRole('button', { name: 'Wiederherstellen' }).click();
  await expect(page.getByText('Archiv (1)')).toHaveCount(0);
});
