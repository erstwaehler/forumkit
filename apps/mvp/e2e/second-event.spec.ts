/**
 * FK-MVP-002 acceptance path on a brand-new, isolated event: create the event
 * → schools, topics, rooms, rounds (no discussions planned up front) → CSV
 * import → invitation link → voting → joint plan after voting → review and
 * edit the plan → publish → participant pass → scanner → Info Point. All
 * data is synthetic.
 */
import { type Browser, expect, type Page, test } from '@playwright/test';
import { choose, confirm, type E2EFixture, fixture, login, open } from './helpers';

test.describe.configure({ mode: 'serial' });

let data: E2EFixture;
let link = '';
let scannerLink = '';
let infoLink = '';
let ticket = '';
const slug = 'forum-hafenstadt-e2e';
const base = `/orga/${slug}`;

test.beforeAll(async () => {
  data = await fixture();
});

async function addEntity(page: Page, button: string, fields: Record<string, string>) {
  await page.getByRole('button', { name: button }).click();
  const dialog = page.getByRole('dialog');
  for (const [label, value] of Object.entries(fields)) {
    await dialog.getByLabel(label, { exact: true }).fill(value);
  }
  await dialog.getByRole('button', { name: 'Speichern' }).click();
  await expect(dialog).toHaveCount(0);
}

async function phone(browser: Browser) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
  });
  return { context, page: await context.newPage() };
}

test('organizer creates and configures a second event without planning discussions', async ({
  page,
}) => {
  await login(page, data.organizer);
  await page.getByRole('button', { name: 'Neue Veranstaltung' }).click();
  await page.getByLabel('Name').fill('Forum Hafenstadt E2E');
  await page.getByLabel('Adresse').fill(slug);
  await page.getByLabel('Datum').fill('2027-10-07');
  await page.getByRole('button', { name: 'Anlegen' }).click();
  await expect(page).toHaveURL(new RegExp(`${base}/einstellungen$`));

  await open(page, `${base}/schulen`);
  await addEntity(page, 'Schule hinzufügen', { Name: 'Gymnasium Leuchtturm (fiktiv)' });
  await addEntity(page, 'Schule hinzufügen', { Name: 'Stadtteilschule Kai (fiktiv)' });
  // Short codes are generated from the name.
  await expect(page.getByText('LEUC', { exact: true })).toBeVisible();
  await expect(page.getByText('KAI', { exact: true })).toBeVisible();

  await open(page, `${base}/themen`);
  for (const [title, code] of [
    ['Hafen und Klima', 'HAFEN'],
    ['Jugend und Beteiligung', 'JUGEND'],
    ['Wohnen am Wasser', 'WOHNEN'],
    ['Arbeit im Hafen', 'ARBEIT'],
  ] as const) {
    await addEntity(page, 'Thema hinzufügen', { Titel: title, Kürzel: code });
  }

  await open(page, `${base}/raeume`);
  for (const [name, code, cap] of [
    ['Raum Nord', 'NORD', '6'],
    ['Raum Süd', 'SUED', '6'],
    ['Saal', 'SAAL', '8'],
  ] as const) {
    await addEntity(page, 'Raum hinzufügen', {
      Name: name,
      Kürzel: code,
      'Kapazität (Personen)': cap,
    });
  }

  await open(page, `${base}/zeitplan`);
  for (const [label, code, start, end] of [
    ['Runde 1', 'R1', '09:00', '09:45'],
    ['Runde 2', 'R2', '10:00', '10:45'],
    ['Runde 3', 'R3', '11:00', '11:45'],
  ] as const) {
    await addEntity(page, 'Zeitfenster hinzufügen', {
      Bezeichnung: label,
      Kürzel: code,
      Beginn: start,
      Ende: end,
    });
  }
  // No discussions are planned before voting.
  await expect(page.getByText('Keine festen Vorgaben')).toBeVisible();

  await open(page, `${base}/teilnehmende`);
  await page
    .getByLabel('oder CSV-Inhalt einfügen')
    .fill('schule,referenz\nLEUC,HS-01\nLEUC,HS-02\nLEUC,HS-03\nKAI,HS-04\nKAI,HS-05\nKAI,HS-06\n');
  await page.getByRole('button', { name: 'Vorschau prüfen' }).click();
  await page.getByRole('button', { name: '6 Teilnehmende importieren' }).click();
  await expect(page.getByText('6 Teilnehmende importiert.')).toBeVisible();
  await page.getByRole('textbox', { name: 'Referenz' }).fill('HS-01');
  await page.getByRole('button', { name: 'Suchen', exact: true }).click();
  await page.getByRole('button', { name: 'Neuer Link für HS-01' }).click();
  await confirm(page, 'Neuen Link erzeugen');
  link = (await page.getByTestId('issued-link').textContent()) ?? '';

  await open(page, base);
  await page.getByRole('button', { name: 'Wunschabgabe öffnen' }).click();
  await confirm(page, 'Wunschabgabe öffnen');
  await expect(page.locator('[aria-current="step"]')).toContainText('Wünsche');
});

test('participant of the second event votes via link', async ({ browser }) => {
  const { context, page } = await phone(browser);
  const url = new URL(link);
  await open(page, `${url.pathname}${url.hash}`);
  await expect(page.getByRole('heading', { name: 'Deine Wunschthemen' })).toBeVisible();
  await expect(page.getByText('Forum Hafenstadt E2E')).toBeVisible();
  await choose(page, '1. Wunsch', 'Wohnen am Wasser');
  await choose(page, '2. Wunsch', 'Hafen und Klima');
  await choose(page, '3. Wunsch', 'Arbeit im Hafen');
  await page.getByRole('button', { name: 'Wünsche abgeben' }).click();
  await expect(page.getByText('Deine Wünsche wurden gespeichert.')).toBeVisible();
  await context.close();
});

test('organizer closes voting, computes the joint plan, edits it and publishes', async ({
  page,
}, info) => {
  await login(page, data.organizer);
  await open(page, base);
  await page.getByRole('button', { name: 'Wunschabgabe schließen' }).click();
  await confirm(page, 'Wunschabgabe schließen');
  await open(page, `${base}/zuteilung`);
  await page.getByRole('button', { name: 'Neue Version berechnen' }).click();
  await expect(page.getByRole('heading', { name: /Version 1 – Entwurf/ })).toBeVisible();
  await expect(page.getByText('Keine Verstöße gegen harte Regeln')).toBeVisible();
  // Every topic offered once (default), planned into rooms and rounds.
  await expect(page.getByTestId('plan-session')).toHaveCount(4);
  await expect(page.getByText('6 / 6').first()).toBeVisible();

  // Explanations for the voting participant.
  await page.getByLabel('Referenz der Person').fill('HS-01');
  await page.getByRole('button', { name: 'Laden' }).click();
  await expect(page.getByTestId('wish-explanations')).toContainText(
    '1. Wunsch „Wohnen am Wasser“: erfüllt',
  );

  // Edit the plan: move "Arbeit im Hafen" into the hall; everyone is re-planned and still valid.
  await page.getByRole('button', { name: /^Arbeit im Hafen in .* ändern$/ }).click();
  await choose(page, 'Raum', 'Saal');
  const dialog = page.getByRole('dialog');
  const roundTrigger = dialog.getByRole('combobox', { name: 'Runde' });
  // Pick a round where the hall is free: try each until the server accepts.
  let accepted = false;
  for (const round of ['Runde 1', 'Runde 2', 'Runde 3']) {
    await roundTrigger.click();
    await page.getByRole('option', { name: new RegExp(`^${round}`) }).click();
    await dialog.getByRole('button', { name: 'Prüfen und neu einplanen' }).click();
    const outcome = await Promise.race([
      dialog.waitFor({ state: 'detached' }).then(() => 'saved' as const),
      dialog
        .getByRole('alert')
        .waitFor()
        .then(() => 'rejected' as const),
    ]);
    if (outcome === 'saved') {
      accepted = true;
      break;
    }
    await expect(dialog.getByRole('alert')).toContainText(/belegt|verfügbar|gleichzeitig/);
  }
  expect(accepted).toBe(true);
  await expect(page.getByText('Plan von Hand angepasst')).toBeVisible();
  await expect(page.getByText('Keine Verstöße gegen harte Regeln')).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.screenshot({ path: info.outputPath('zuteilung-plan-desktop.png'), fullPage: true });

  await page.getByRole('button', { name: 'Veröffentlichen' }).click();
  await confirm(page, 'Veröffentlichen');
  await expect(page.getByRole('heading', { name: /Version 1 – Veröffentlicht/ })).toBeVisible();

  await open(page, `${base}/einlass`);
  await page.getByRole('button', { name: 'Einlass öffnen' }).click();
  await confirm(page, 'Einlass öffnen');
  await open(page, `${base}/zugaenge`);
  await page.getByRole('button', { name: 'Link erzeugen' }).click();
  scannerLink = (await page.getByTestId('staff-link').textContent()) ?? '';
  await choose(page, 'Rolle', 'Info-Point');
  await page.getByRole('button', { name: 'Link erzeugen' }).click();
  await expect(page.getByText('Link für „Info-Point Foyer“')).toBeVisible();
  infoLink = (await page.getByTestId('staff-link').textContent()) ?? '';
});

test('participant pass, scanner admission and Info Point on the second event', async ({
  browser,
}) => {
  const p = await phone(browser);
  await open(p.page, '/teilnahme');
  await p.page.getByLabel('Einladungscode').fill(link);
  await p.page.getByRole('button', { name: 'Weiter' }).click();
  await expect(p.page.getByText('Wunschabgabe geschlossen')).toBeVisible();
  await p.page.getByRole('link', { name: 'Zeitplan' }).click();
  await expect(p.page.getByRole('heading', { name: 'Dein Zeitplan' })).toBeVisible();
  const schedule = p.page.locator('main');
  await expect(schedule.getByText('Wohnen am Wasser')).toBeVisible();
  await expect(schedule.getByText('Politischer Markt')).toBeVisible();
  await p.page.getByRole('link', { name: 'Pass', exact: true }).click();
  ticket = (await p.page.getByTestId('ticket-code').textContent()) ?? '';
  await p.context.close();

  const s = await phone(browser);
  const su = new URL(scannerLink);
  await open(s.page, `${su.pathname}${su.hash}`);
  await s.page.getByLabel('Code manuell eingeben').fill(ticket);
  await s.page.getByRole('button', { name: 'Prüfen' }).click();
  await expect(s.page.getByTestId('scan-result')).toContainText('Eingelassen');
  await expect(s.page.getByTestId('scan-result')).toContainText('HS-01');
  await s.context.close();

  const i = await phone(browser);
  const iu = new URL(infoLink);
  await open(i.page, `${iu.pathname}${iu.hash}`);
  await i.page.getByRole('textbox', { name: 'Referenz' }).fill('HS-01');
  await i.page.getByRole('button', { name: 'Suchen', exact: true }).click();
  const card = i.page.getByTestId('info-person');
  await expect(card).toContainText('Wohnen am Wasser');
  await expect(card).toContainText('Pass aktiv');
  await expect(card).toContainText('eingelassen');
  await expect(card).not.toContainText('Wunsch');
  // The demo event's people are not visible from this event's Info Point.
  await i.page.getByRole('textbox', { name: 'Referenz' }).fill('E2E-0001');
  await i.page.getByRole('button', { name: 'Suchen', exact: true }).click();
  await expect(i.page.getByText('Niemand gefunden.')).toBeVisible();
  await i.context.close();
});
