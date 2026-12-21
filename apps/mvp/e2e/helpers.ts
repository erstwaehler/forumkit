import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import QRCode from 'qrcode';

export interface E2EFixture {
  readonly organizer: { readonly email: string; readonly password: string };
  readonly otherOrganizer: { readonly email: string; readonly password: string };
  readonly eventId: string;
  readonly eventSlug: string;
  readonly otherEventSlug: string;
  readonly otherEventId: string;
  readonly scannerCode: string;
  readonly infopointCode: string;
  readonly participants: ReadonlyArray<{
    readonly ref: string;
    readonly code: string;
    readonly submitted: boolean;
  }>;
}

export async function fixture(): Promise<E2EFixture> {
  return JSON.parse(
    await Bun.file(join(import.meta.dir, '..', '.local', 'e2e.json')).text(),
  ) as E2EFixture;
}

/**
 * Writes a Y4M video showing the QR code for `payload`, for Chromium's fake
 * camera (--use-file-for-fake-video-capture). Rasterized from the qrcode
 * library's module matrix; no external tools.
 */
export async function qrVideo(payload: string, dir: string): Promise<string> {
  const qr = QRCode.create(payload, { errorCorrectionLevel: 'M' });
  const size = qr.modules.size;
  const width = 640;
  const height = 480;
  const scale = Math.floor(400 / (size + 8));
  const offsetX = Math.floor((width - (size + 8) * scale) / 2) + 4 * scale;
  const offsetY = Math.floor((height - (size + 8) * scale) / 2) + 4 * scale;
  const y = new Uint8Array(width * height).fill(235);
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      if (!qr.modules.get(row, col)) continue;
      for (let dy = 0; dy < scale; dy++) {
        const base = (offsetY + row * scale + dy) * width + offsetX + col * scale;
        y.fill(16, base, base + scale);
      }
    }
  }
  const chroma = new Uint8Array((width / 2) * (height / 2)).fill(128);
  const header = Buffer.from(`YUV4MPEG2 W${width} H${height} F10:1 Ip A1:1 C420jpeg\n`);
  const frame = Buffer.concat([
    Buffer.from('FRAME\n'),
    Buffer.from(y),
    Buffer.from(chroma),
    Buffer.from(chroma),
  ]);
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'qr.y4m');
  await writeFile(file, Buffer.concat([header, ...Array.from({ length: 20 }, () => frame)]));
  return file;
}

/** Navigates and waits until React has hydrated (buttons and inputs are interactive). */
export async function open(page: Page, path: string) {
  await page.goto(path);
  await page.locator('html[data-hydrated="true"]').waitFor({ state: 'attached', timeout: 30_000 });
}

/**
 * Signs in an organizer and waits for the event list. The suite signs in more
 * often than Better Auth's real limit (8 per minute) allows; when the limit
 * answers, wait for the window to pass and retry instead of weakening it.
 */
export async function login(page: Page, who: { email: string; password: string }) {
  for (let attempt = 0; attempt < 2; attempt++) {
    await open(page, '/orga/anmelden');
    await page.getByLabel('E-Mail-Adresse').fill(who.email);
    await page.getByLabel('Passwort').fill(who.password);
    await page.getByRole('button', { name: 'Anmelden' }).click();
    const heading = page.getByRole('heading', { level: 1, name: 'Veranstaltungen' });
    const limited = page.getByText('Zu viele Anmeldeversuche');
    const outcome = await Promise.race([
      heading.waitFor().then(() => 'ok' as const),
      limited.waitFor().then(() => 'limited' as const),
    ]);
    if (outcome === 'ok') return;
    await page.waitForTimeout(61_000);
  }
  throw new Error('sign-in still rate limited');
}

/** Picks an option in an accessible custom select (Radix Select). */
export async function choose(page: Page, label: string, option: string) {
  await page.getByRole('combobox', { name: label }).click();
  await page.getByRole('option', { name: option, exact: true }).click();
}

/** Confirms the open confirmation dialog with the given button. */
export async function confirm(page: Page, button: string) {
  await page.getByRole('dialog').getByRole('button', { name: button, exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'detached' });
}
