import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import QRCode from 'qrcode';

export interface E2EFixture {
  readonly organizer: { readonly email: string; readonly password: string };
  readonly eventId: string;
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
