import tailwindcss from '@tailwindcss/vite';
import { tanstackStart } from '@tanstack/react-start/plugin/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [tailwindcss(), tanstackStart(), react()],
  resolve: { tsconfigPaths: true },
  // Isolated from apps/web: own loopback port and cache directory.
  server: { host: '127.0.0.1', port: Number(Bun.env['MVP_PORT'] ?? 3410), strictPort: true },
  cacheDir: 'node_modules/.vite-mvp',
  ssr: { external: ['pg', 'better-auth'] },
});
