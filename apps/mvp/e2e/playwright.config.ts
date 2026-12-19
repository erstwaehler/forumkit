import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig } from '@playwright/test';

const port = 3411;
// Bun skips .env.local when NODE_ENV=test, so read the generated local file explicitly.
try {
  for (const line of readFileSync(join(import.meta.dirname, '..', '.env.local'), 'utf8').split(
    '\n',
  )) {
    const match = /^([A-Z_]+)=(.*)$/.exec(line);
    if (match?.[1] && Bun.env[match[1]] === undefined) Bun.env[match[1]] = match[2];
  }
} catch {
  // Variables may also come from the environment.
}
const env = (name: string) => Bun.env[name] ?? '';

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.ts',
  outputDir: '../test-results',
  fullyParallel: false,
  workers: 1,
  timeout: 90_000,
  reporter: [['list']],
  globalSetup: './global-setup.ts',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    browserName: 'chromium',
    locale: 'de-DE',
    timezoneId: 'Europe/Berlin',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: `bun run --bun vite dev --host 127.0.0.1 --port ${port} --strictPort --bypass-lock`,
    cwd: '..',
    url: `http://127.0.0.1:${port}/`,
    reuseExistingServer: false,
    timeout: 90_000,
    env: {
      APP_ENV: 'test',
      MVP_DEMO_MODE: 'true',
      MVP_PORT: String(port),
      MVP_BASE_URL: `http://127.0.0.1:${port}`,
      MVP_DATABASE_URL: env('MVP_TEST_DATABASE_URL'),
      MVP_AUTH_SECRET: env('MVP_AUTH_SECRET'),
      MVP_TICKET_SECRET: env('MVP_TICKET_SECRET'),
    },
  },
});
