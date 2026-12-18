import { join } from 'node:path';
import { mergeConfig } from 'vite';
import webConfig from '../../apps/web/vite.config';
import { cacheDirectory, forumkitStateRoot } from './model';

const repository = join(import.meta.dir, '../..');

// Generated credentials, admin settings and runtime state live under the private XDG state tree,
// outside every Vite filesystem-serving root. The explicit rules below are defense in depth in case
// state is ever placed or linked inside the worktree. Setting `deny` replaces Vite's defaults, so
// they are repeated.
export default mergeConfig(webConfig, {
  root: join(import.meta.dir, '../../apps/web'),
  cacheDir: join(cacheDirectory(repository), 'vite-cache'),
  server: {
    host: '127.0.0.1',
    strictPort: true,
    fs: {
      strict: true,
      allow: [repository, join(cacheDirectory(repository), 'vite-cache')],
      deny: [
        '.env',
        '.env.*',
        '*.{crt,pem,key}',
        '**/.git/**',
        '**/.local-dev/**',
        '**/credentials.json',
        '**/setup.json',
        '**/instance.json',
        '**/operation.lock',
        `${forumkitStateRoot()}/**`,
      ],
    },
  },
});
