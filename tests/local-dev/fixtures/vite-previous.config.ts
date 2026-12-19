// The Vite configuration shipped before credentials moved out of the worktree. Used only as a
// positive control: with this configuration a credential file inside the worktree IS served.
import { join } from 'node:path';
import { mergeConfig } from 'vite';
import webConfig from '../../../apps/web/vite.config';

// The test runs Vite from the repository root.
const repository = process.cwd();
export default mergeConfig(webConfig, {
  root: join(repository, 'apps/web'),
  server: { host: '127.0.0.1', strictPort: true, fs: { allow: [repository] } },
});
