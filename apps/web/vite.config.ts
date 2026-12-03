import tailwindcss from '@tailwindcss/vite';
import { tanstackStart } from '@tanstack/react-start/plugin/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [tailwindcss(), tanstackStart(), react()],
  resolve: { tsconfigPaths: true },
  cacheDir:
    Bun.env['APP_ENV'] === 'development' ? '/tmp/forumkit-vite-cache' : 'node_modules/.vite',
});
