import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.ts',
  use: {
    baseURL: 'http://127.0.0.1:3000',
    browserName: 'chromium',
    viewport: { width: 1280, height: 900 },
  },
  webServer: {
    command: 'bun run --bun --cwd apps/web dev --host 127.0.0.1 --port 3000 --strictPort',
    cwd: '../..',
    url: 'http://127.0.0.1:3000',
    reuseExistingServer: !Bun.env['CI'],
    timeout: 60_000,
    env: {
      APP_ENV: 'development',
      CORE_GRPC_URL: '127.0.0.1:50099',
    },
  },
});
