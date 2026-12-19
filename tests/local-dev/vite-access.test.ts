// Starts the real native Web dev server and tries to read synthetic credential files through the
// routes Vite uses to serve files. Canary values are synthetic. They are checked, never printed.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { instanceId, stateDirectory } from '../../scripts/local-dev/model';

const repository = await realpath(join(import.meta.dir, '../..'));
const scratch = await realpath(await mkdtemp('/tmp/forumkit-vite-'));
const canary = `FK_SYNTHETIC_CANARY_${crypto.randomUUID()}`;
const saved = { state: Bun.env['XDG_STATE_HOME'], cache: Bun.env['XDG_CACHE_HOME'] };
Bun.env['XDG_STATE_HOME'] = join(scratch, 'state');
Bun.env['XDG_CACHE_HOME'] = join(scratch, 'cache');
const state = stateDirectory(repository);
const legacyDirectory = join(
  repository,
  '.local-dev',
  `zz-vite-access-${crypto.randomUUID().slice(0, 8)}`,
);
const linkPath = join(
  repository,
  'apps/web',
  `zz-vite-access-link-${crypto.randomUUID().slice(0, 8)}`,
);
const servers: Bun.Subprocess[] = [];

const freePort = () => {
  const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const { port } = probe;
  probe.stop(true);
  return port;
};
const startVite = async (config: string) => {
  const port = freePort();
  const child = Bun.spawn(
    [
      'bun',
      '--no-env-file',
      'node_modules/vite/bin/vite.js',
      '--config',
      config,
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--strictPort',
    ],
    {
      cwd: repository,
      env: {
        PATH: Bun.env['PATH'] ?? '',
        HOME: Bun.env['HOME'] ?? '',
        APP_ENV: 'development',
        XDG_STATE_HOME: Bun.env['XDG_STATE_HOME'] ?? '',
        XDG_CACHE_HOME: Bun.env['XDG_CACHE_HOME'] ?? '',
      },
      stdout: 'ignore',
      stderr: 'ignore',
      detached: true,
    },
  );
  servers.push(child);
  for (let attempt = 0; attempt < 240; attempt++) {
    const ready = await fetch(`http://127.0.0.1:${port}/@vite/client`, {
      signal: AbortSignal.timeout(2_000),
    })
      .then((r) => r.status === 200)
      .catch(() => false);
    if (ready) return port;
    await Bun.sleep(250);
  }
  throw new Error('Vite did not start');
};
const stop = (child: Bun.Subprocess) => {
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {}
};
// Sends an HTTP request line verbatim so dot segments and encodings reach the server unchanged.
const rawGet = (port: number, path: string) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    let received = '';
    const timer = setTimeout(() => reject(new Error('timeout')), 15_000);
    Bun.connect({
      hostname: '127.0.0.1',
      port,
      socket: {
        open(socket) {
          socket.write(
            `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
          );
        },
        data(_socket, data) {
          received += Buffer.from(data).toString('latin1');
        },
        close() {
          clearTimeout(timer);
          resolve({
            status: Number(/^HTTP\/1\.1 (\d{3})/.exec(received)?.[1] ?? 0),
            body: received,
          });
        },
        error(_socket, error) {
          clearTimeout(timer);
          reject(error);
        },
      },
    }).catch(reject);
  });

beforeAll(async () => {
  await mkdir(state, { recursive: true, mode: 0o700 });
  await writeFile(join(state, 'credentials.json'), JSON.stringify({ canary }), { mode: 0o600 });
  await writeFile(join(state, 'setup.json'), JSON.stringify({ canary }), { mode: 0o600 });
  await writeFile(join(state, 'instance.json'), JSON.stringify({ canary }), { mode: 0o600 });
  // The same kinds of files placed (wrongly) inside the worktree, directly and through a symlink.
  await mkdir(legacyDirectory, { recursive: true, mode: 0o700 });
  await writeFile(join(legacyDirectory, 'credentials.json'), JSON.stringify({ canary }), {
    mode: 0o600,
  });
  await symlink(state, linkPath);
});
afterAll(async () => {
  for (const child of servers) stop(child);
  await rm(linkPath, { force: true });
  await rm(legacyDirectory, { recursive: true, force: true });
  await rm(scratch, { recursive: true, force: true });
  for (const [key, value] of [
    ['XDG_STATE_HOME', saved.state],
    ['XDG_CACHE_HOME', saved.cache],
  ] as const) {
    if (value === undefined) delete Bun.env[key];
    else Bun.env[key] = value;
  }
});

const fsPaths = (file: string) => {
  const forms = [
    `/@fs${file}`,
    `/@fs${file}?raw`,
    `/@fs${file}?import&raw`,
    `/@fs${file}?url`,
    `/@fs${file}?inline`,
    `/@fs${file.replaceAll('/', '/%2e/').replace('/%2e/', '/')}`,
    `/@fs//${file.slice(1)}`,
    `/@fs${file.replace(/\/([^/]+)$/, '/%2e%2e/$1')}`,
  ];
  return forms;
};

test('the credential canary is served by the previous configuration (positive control)', async () => {
  const port = await startVite(join(import.meta.dir, 'fixtures/vite-previous.config.ts'));
  const response = await rawGet(port, `/@fs${join(legacyDirectory, 'credentials.json')}`);
  expect(response.status).toBe(200);
  expect(response.body.includes(canary)).toBe(true);
}, 180_000);

test('no Vite file-serving route returns credential, setup or runtime state files', async () => {
  const port = await startVite(join(repository, 'scripts/local-dev/vite.config.ts'));
  const id = instanceId(repository);
  const targets = [
    ...['credentials.json', 'setup.json', 'instance.json'].map((name) => join(state, name)),
    join(legacyDirectory, 'credentials.json'),
    join(linkPath, 'credentials.json'),
  ];
  let attempts = 0;
  for (const file of targets) {
    for (const path of fsPaths(file)) {
      const response = await rawGet(port, path);
      attempts++;
      expect(response.body.includes(canary), 'canary served').toBe(false);
      expect([403, 404, 400], `status for ${path.replace(scratch, '<state>')}`).toContain(
        response.status,
      );
    }
  }
  const relative = [
    `/.local-dev/${legacyDirectory.split('/').at(-1)}/credentials.json`,
    `/../../.local-dev/${legacyDirectory.split('/').at(-1)}/credentials.json`,
    `/%2e%2e/%2e%2e/.local-dev/${legacyDirectory.split('/').at(-1)}/credentials.json`,
    `/${linkPath.split('/').at(-1)}/credentials.json`,
    `/${linkPath.split('/').at(-1)}/instance.json?raw`,
    `/@fs${repository}/.local-dev/${legacyDirectory.split('/').at(-1)}/credentials.json?raw`,
    `/@fs${state}/../${id}/credentials.json`,
    '/credentials.json',
    '/@id/credentials.json',
    '/@fs/etc/passwd',
  ];
  for (const path of relative) {
    const response = await rawGet(port, path);
    attempts++;
    expect(response.body.includes(canary), 'canary served').toBe(false);
  }
  expect(attempts).toBeGreaterThan(40);
}, 180_000);
