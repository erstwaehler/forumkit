/**
 * Full demo path with separate role sessions (organizer, participant, scanner):
 * configure/import → submit ranked choices → stats → close → allocate →
 * publish → schedule + QR pass → scanner admits once (QR via fake camera)
 * and reports the duplicate (manual entry).
 */
import { chromium, expect, type Page, test } from '@playwright/test';
import { type E2EFixture, fixture, open, qrVideo } from './helpers';

test.describe.configure({ mode: 'serial' });

let data: E2EFixture;
let newCode = '';
let ticketCode = '';

test.beforeAll(async () => {
  data = await fixture();
});

async function login(page: Page) {
  await open(page, '/orga/anmelden');
  await page.getByLabel('E-Mail-Adresse').fill(data.organizer.email);
  await page.getByLabel('Passwort').fill(data.organizer.password);
  await page.getByRole('button', { name: 'Anmelden' }).click();
  await expect(
    page.getByRole('heading', { level: 1, name: /Erstwählerforum Demo 2027/ }),
  ).toBeVisible();
}

test('organizer imports a roster via CSV and issues an invitation', async ({ page }) => {
  page.on('dialog', (d) => void d.accept());
  await login(page);
  await page.getByRole('link', { name: 'Teilnehmende' }).first().click();
  await expect(page.getByRole('heading', { name: 'Teilnehmende', level: 1 })).toBeVisible();

  const csv = page.getByLabel('oder CSV-Inhalt einfügen');
  // Invalid file: unknown school and formula prefix → nothing saved.
  await csv.fill('schule,referenz,anzeigename\nNOPE,E2E-X,Test\nNORD,E2E-Y,=SUMME(A1)\n');
  await page.getByRole('button', { name: 'Vorschau prüfen' }).click();
  await expect(page.getByText('Zeile 2: Unbekannter Schulcode')).toBeVisible();
  await expect(page.getByText(/Zeile 3: Anzeigename darf nicht/)).toBeVisible();
  await expect(page.getByRole('button', { name: /importieren/i })).toBeDisabled();

  await csv.fill(
    'schule,referenz,anzeigename\nNORD,E2E-0001,Demo Neuzugang 1\nHAFEN,,Demo Neuzugang 2\n',
  );
  await page.getByRole('button', { name: 'Vorschau prüfen' }).click();
  await expect(page.getByText('2 gültige Zeile(n), 0 fehlerhafte Zeile(n).')).toBeVisible();
  await page.getByRole('button', { name: '2 Teilnehmende importieren' }).click();
  await expect(page.getByText('2 Teilnehmende importiert.')).toBeVisible();

  await page.getByRole('button', { name: 'Codes für alle ohne Einladung erzeugen' }).click();
  await expect(page.getByText('2 neue Code(s) erzeugt.')).toBeVisible();
  const row = page.locator('li', { hasText: 'E2E-0001' });
  newCode = (await row.getByTestId('issued-code').textContent()) ?? '';
  expect(newCode).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){4}$/);
});

test('participant submits and edits ranked choices on a phone', async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  await open(page, '/teilnahme');
  await page.getByLabel('Einladungscode').fill('0000-0000-0000-0000-0000');
  await page.getByRole('button', { name: 'Weiter' }).click();
  await expect(page.getByText(/Code ist ungültig/).first()).toBeVisible();

  await page.getByLabel('Einladungscode').fill(newCode.toLowerCase());
  await page.getByRole('button', { name: 'Weiter' }).click();
  await expect(page.getByRole('heading', { name: 'Deine Wunschthemen' })).toBeVisible();
  await expect(page.getByText('Angemeldet als Demo Neuzugang 1')).toBeVisible();

  await page.getByLabel('1. Wunsch').selectOption({ label: 'Klimaschutz vor Ort' });
  await page.getByLabel('2. Wunsch').selectOption({ label: 'Europa und wir' });
  // A topic already chosen is not selectable again.
  await expect(
    page.getByLabel('3. Wunsch').locator('option', { hasText: 'Klimaschutz vor Ort' }),
  ).toBeDisabled();
  await page.getByLabel('3. Wunsch').selectOption({ label: 'Digitale Schule' });
  await page.getByRole('button', { name: 'Wünsche abgeben' }).click();
  await expect(page.getByText('Deine Wünsche wurden gespeichert.')).toBeVisible();

  await open(page, '/teilnahme/themen');
  await expect(page.getByLabel('1. Wunsch')).toHaveValue(/.+/);
  await page.getByLabel('3. Wunsch').selectOption({ label: 'Bezahlbares Wohnen' });
  await page.getByRole('button', { name: 'Änderungen speichern' }).click();
  await expect(page.getByText('Deine Wünsche wurden gespeichert.')).toBeVisible();

  // Participant sessions cannot open organizer or scanner areas.
  await open(page, '/orga');
  await expect(page).toHaveURL(/\/orga\/anmelden$/);
  await open(page, '/scan');
  await expect(page.getByRole('heading', { name: 'Einlass-Scanner' })).toBeVisible();
  await expect(page.getByLabel('Scanner-Code')).toBeVisible();
  await context.close();
});

test('organizer sees stats, closes choices, allocates and publishes', async ({ page }) => {
  page.on('dialog', (d) => void d.accept());
  await login(page);
  // 96 seeded + 2 imported participants; the seeded share plus one live submission.
  await expect(page.getByText(/von 98$/).first()).toBeVisible();
  await page.getByRole('button', { name: 'Wunschabgabe schließen' }).first().click();
  await expect(page.getByText('Wünsche geschlossen').first()).toBeVisible();

  await page.getByRole('link', { name: 'Zuteilung' }).first().click();
  await page.getByRole('button', { name: 'Neue Version berechnen' }).click();
  await expect(page.getByRole('heading', { name: /Version 1 – Entwurf/ })).toBeVisible();
  await expect(page.getByText('Keine Verstöße gegen harte Regeln')).toBeVisible();
  await expect(page.getByText('98 / 98')).toBeVisible();

  // Manual move with server-side validation.
  await page.getByLabel('Referenz der Person').fill('E2E-0001');
  await page.getByRole('button', { name: 'Laden' }).click();
  await expect(page.getByText(/Demo Neuzugang 1 \(E2E-0001, NORD\)/)).toBeVisible();

  await page.getByRole('button', { name: 'Veröffentlichen' }).click();
  await expect(page.getByRole('heading', { name: /Version 1 – Veröffentlicht/ })).toBeVisible();
});

test('participant sees schedule and QR pass after publication', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await open(page, '/teilnahme');
  await page.getByLabel('Einladungscode').fill(newCode);
  await page.getByRole('button', { name: 'Weiter' }).click();
  await expect(page.getByText('Wunschabgabe geschlossen')).toBeVisible();
  await page.getByRole('link', { name: 'Zeitplan' }).click();
  await expect(page.getByRole('heading', { name: 'Dein Zeitplan' })).toBeVisible();
  await expect(page.getByText('Gesprächsrunde', { exact: false })).toHaveCount(2);
  await expect(page.getByText('Politischer Markt')).toBeVisible();
  await page.getByRole('link', { name: 'Pass', exact: true }).click();
  await expect(page.getByRole('img', { name: 'QR-Code für den Einlass' })).toBeVisible();
  ticketCode = (await page.getByTestId('ticket-code').textContent()) ?? '';
  expect(ticketCode).toMatch(/^[0-9A-Z]{5}(-[0-9A-Z]{5}){4}$/);
  await context.close();
});

test('scanner admits once by QR camera, then reports the duplicate by manual entry', async ({
  page,
}, info) => {
  page.on('dialog', (d) => void d.accept());
  await login(page);
  await page.getByRole('link', { name: 'Einlass' }).first().click();
  await page.getByRole('button', { name: 'Einlass öffnen' }).click();
  await expect(page.getByText('Einlass geöffnet').first()).toBeVisible();
  await page.getByRole('button', { name: 'Scanner-Code erzeugen' }).click();
  const scannerCode = (await page.getByTestId('scanner-code').textContent()) ?? '';
  expect(scannerCode.length).toBeGreaterThan(20);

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
  await open(scan, '/scan');
  await scan.getByLabel('Scanner-Code').fill(scannerCode);
  await scan.getByRole('button', { name: 'Scanner aktivieren' }).click();
  await expect(scan.getByRole('heading', { name: 'Einlass' })).toBeVisible();

  await scan.getByRole('button', { name: 'Kamera starten' }).click();
  await expect(scan.getByTestId('scan-result')).toContainText('Eingelassen', { timeout: 30_000 });
  await expect(scan.getByTestId('scan-result')).toContainText('Demo Neuzugang 1');
  await scan.getByRole('button', { name: 'Kamera stoppen' }).click();

  await scan.getByLabel('Code manuell eingeben').fill(ticketCode.toLowerCase());
  await scan.getByRole('button', { name: 'Prüfen' }).click();
  await expect(scan.getByTestId('scan-result')).toContainText('Bereits eingelassen');

  await scan.getByLabel('Code manuell eingeben').fill('FKT1:AAAAAAAAAAAAAAAAAAAAAAAAA');
  await scan.getByRole('button', { name: 'Prüfen' }).click();
  await expect(scan.getByTestId('scan-result')).toContainText('Ungültiger Code');

  // The scanner session cannot reach organizer pages.
  await open(scan, '/orga/zuteilung');
  await expect(scan).toHaveURL(/\/orga\/anmelden$/);
  await camBrowser.close();

  await open(page, '/orga/einlass');
  await expect(page.getByText('von 98').first()).toBeVisible();
});
