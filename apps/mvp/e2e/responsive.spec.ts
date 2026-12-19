/**
 * Responsive smoke checks: no horizontal page scroll and visible main heading
 * on a typical phone and a desktop viewport. Screenshots stay local
 * (test-results/), contain only synthetic data and no credentials.
 */
import { expect, type Page, test } from '@playwright/test';
import { fixture, open } from './helpers';

const viewports = [
  { name: 'mobile', width: 390, height: 844 },
  { name: 'desktop', width: 1280, height: 900 },
] as const;

async function noHorizontalScroll(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow, `horizontal overflow on ${new URL(page.url()).pathname}`).toBeLessThanOrEqual(1);
}

for (const vp of viewports) {
  test(`public and participant pages fit on ${vp.name}`, async ({ page }, info) => {
    await page.setViewportSize(vp);
    for (const path of ['/', '/teilnahme', '/scan', '/orga/anmelden']) {
      await open(page, path);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await expect(page.getByText('Demo mit ausschließlich synthetischen Daten')).toBeVisible();
      await noHorizontalScroll(page);
    }
    const data = await fixture();
    const participant = data.participants.find((p) => !p.submitted);
    if (!participant) throw new Error('fixture has no open participant');
    await open(page, '/teilnahme');
    await page.getByLabel('Einladungscode').fill(participant.code);
    await page.getByRole('button', { name: 'Weiter' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Deine Wunschthemen' })).toBeVisible();
    await noHorizontalScroll(page);
    await page.screenshot({ path: info.outputPath(`teilnahme-${vp.name}.png`), fullPage: true });
  });

  test(`organizer pages fit on ${vp.name}`, async ({ page }, info) => {
    await page.setViewportSize(vp);
    const data = await fixture();
    await open(page, '/orga/anmelden');
    await page.getByLabel('E-Mail-Adresse').fill(data.organizer.email);
    await page.getByLabel('Passwort').fill(data.organizer.password);
    await page.getByRole('button', { name: 'Anmelden' }).click();
    await expect(page).toHaveURL(/\/orga$/);
    for (const [path, heading] of [
      ['/orga', /Erstwählerforum Demo 2027/],
      ['/orga/veranstaltung', 'Veranstaltung'],
      ['/orga/schulen', 'Schulen'],
      ['/orga/teilnehmer', 'Teilnehmende'],
      ['/orga/themen', 'Themen'],
      ['/orga/raeume', 'Räume'],
      ['/orga/zeitplan', 'Zeitplan'],
      ['/orga/zuteilung', 'Zuteilung'],
      ['/orga/einlass', 'Einlass'],
    ] as const) {
      await open(page, path);
      await expect(page).toHaveURL(new RegExp(`${path}(\\?.*)?$`));
      await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
      await noHorizontalScroll(page);
    }
    await open(page, '/orga');
    await page.screenshot({ path: info.outputPath(`orga-${vp.name}.png`), fullPage: true });
  });
}

test('wrong password and public signup are rejected', async ({ page, request }) => {
  await open(page, '/orga/anmelden');
  await page.getByLabel('E-Mail-Adresse').fill('nobody@demo.invalid');
  await page.getByLabel('Passwort').fill('wrong-password-123');
  await page.getByRole('button', { name: 'Anmelden' }).click();
  await expect(page.getByText('E-Mail-Adresse oder Passwort ist nicht korrekt.')).toBeVisible();
  const signup = await request.post('/api/auth/sign-up/email', {
    headers: { origin: 'http://127.0.0.1:3411' },
    data: { email: 'new@demo.invalid', password: 'a-long-password-123', name: 'X' },
  });
  expect(signup.ok()).toBe(false);
  const crossOrigin = await request.post('/api/auth/sign-in/email', {
    headers: { origin: 'http://attacker.invalid' },
    data: { email: 'x@demo.invalid', password: 'y' },
  });
  expect(crossOrigin.status()).toBe(403);
});
