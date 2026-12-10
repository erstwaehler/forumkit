import { join } from 'node:path';
import { mergeConfig } from 'vite';
import webConfig from '../../apps/web/vite.config';
import { stateDirectory } from './model';

export default mergeConfig(webConfig, {
  root: join(import.meta.dir, '../../apps/web'),
  cacheDir: join(stateDirectory(join(import.meta.dir, '../..')), 'vite-cache'),
  server: { host: '127.0.0.1', strictPort: true, fs: { allow: [join(import.meta.dir, '../..')] } },
});
