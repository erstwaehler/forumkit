import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, sep } from 'node:path';

export const instanceId = (root: string) =>
  createHash('sha256').update(realpathSync(root)).digest('hex').slice(0, 24);
export const secret = () => randomBytes(32).toString('hex');

// XDG base directories. An empty value is unset. Accepted overrides must be absolute so the
// result never depends on the working directory. The shell helper applies the same rule.
function xdgBase(variable: 'XDG_STATE_HOME' | 'XDG_CACHE_HOME', fallback: string) {
  const configured = Bun.env[variable];
  let base: string;
  if (configured === undefined || configured === '') {
    const home = Bun.env['HOME'];
    if (!home || !isAbsolute(home))
      throw new Error(`HOME must be an absolute path when ${variable} is unset`);
    base = join(home, fallback);
  } else {
    base = configured;
  }
  if (!isAbsolute(base)) throw new Error(`${variable} must be an absolute path`);
  return canonicalizeMissingPath(base, variable);
}
/** Resolve existing symlink ancestors while allowing the final XDG components to be created later. */
function canonicalizeMissingPath(path: string, variable: string) {
  let current = normalize(path);
  const missing: string[] = [];
  while (true) {
    try {
      return join(realpathSync(current), ...missing);
    } catch (error) {
      let existing: ReturnType<typeof lstatSync> | undefined;
      try {
        existing = lstatSync(current);
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code !== 'ENOENT') throw statError;
      }
      if (existing) {
        if (existing.isSymbolicLink())
          throw new Error(`${variable} contains an unresolvable symbolic link`);
        throw error;
      }
      const parent = dirname(current);
      if (parent === current) throw error;
      missing.unshift(basename(current));
      current = parent;
    }
  }
}
export const xdgStateHome = () => xdgBase('XDG_STATE_HOME', '.local/state');
export const xdgCacheHome = () => xdgBase('XDG_CACHE_HOME', '.cache');
// Credentials, admin settings, locks, logs, objects and build outputs live here, never in a worktree.
export const forumkitStateRoot = () => join(xdgStateHome(), 'forumkit');
export const stateDirectory = (root: string) =>
  join(forumkitStateRoot(), 'instances', instanceId(root));
export const registryDirectory = () => join(forumkitStateRoot(), 'registry');
// Only non-secret, rebuildable Vite output. It stays outside the state tree because Vite's
// file-serving rules deny the entire state tree.
export const cacheDirectory = (root: string) =>
  join(xdgCacheHome(), 'forumkit', 'instances', instanceId(root));
// Pre-relocation location inside the worktree. Only read to migrate and remove it.
export const legacyStateDirectory = (root: string) => join(root, '.local-dev', instanceId(root));

export type Target = { root: string; id: string; state: string };
export const targetFor = (root: string): Target => ({
  root,
  id: instanceId(root),
  state: stateDirectory(root),
});
export const credentialsFile = (t: Target) => join(t.state, 'credentials.json');
export const setupFile = (t: Target) => join(t.state, 'setup.json');
export const metadataFile = (t: Target) => join(t.state, 'instance.json');
export const lockFile = (t: Target) => join(forumkitStateRoot(), 'locks', `${t.id}.lock`);

const within = (parent: string, child: string) =>
  child === parent || child.startsWith(parent + sep);
/** Secret-bearing state must never sit inside, or contain, any checkout that Vite can serve. */
export function assertOutsideWorktrees(location: string, worktrees: string[]) {
  const target = normalize(location);
  for (const worktree of worktrees) {
    const root = normalize(worktree);
    if (within(root, target) || within(target, root))
      throw new Error(
        'Local state must be outside every Git worktree; set an absolute XDG_STATE_HOME elsewhere',
      );
  }
}

// An admin host is one absolute Unix socket directory or one exact loopback address. libpq
// treats commas as host lists and understands many other forms, so only a tight
// character set is accepted for paths.
const SOCKET_PATH = /^\/[A-Za-z0-9._+/-]*$/;
export function localHost(host: string) {
  if (host === '127.0.0.1' || host === '::1') return host;
  if (
    host.length > 0 &&
    host.length <= 92 &&
    SOCKET_PATH.test(host) &&
    normalize(host) === host &&
    !host.endsWith('/') &&
    host !== '/'
  )
    return host;
  throw new Error(
    'PostgreSQL admin host must be one absolute socket directory (letters, digits, . _ + - /) or exactly 127.0.0.1 or ::1',
  );
}
/** The TCP listener used by generated roles. Distinct from the admin socket directory. */
export function appHost(host: string): '127.0.0.1' | '::1' {
  if (host === '127.0.0.1' || host === '::1') return host;
  throw new Error('PostgreSQL application host must be exactly 127.0.0.1 or ::1');
}
export function localPort(port: string) {
  if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535)
    throw new Error('Invalid local PostgreSQL port');
  return port;
}
export function identifier(value: string) {
  if (!/^fk_[a-f0-9]{24}_(core|identity)(_app|_migrator)?$/.test(value)) {
    throw new Error('Invalid worktree-owned SQL identifier');
  }
  return value;
}
export type Credentials = {
  version: 2;
  root: string;
  id: string;
  // Administrative connection. Used only by the runner for provisioning.
  admin: { host: string; port: string; user: string; database: string; password?: string };
  // Loopback listener that generated application and migration roles connect to.
  app: { host: '127.0.0.1' | '::1' };
  passwords: Record<'core_app' | 'core_migrator' | 'identity_app' | 'identity_migrator', string>;
  authSecret: string;
};
export const databaseName = (c: Credentials, service: 'core' | 'identity') =>
  identifier(`fk_${c.id}_${service}`);
export const roleName = (c: Credentials, service: 'core' | 'identity', role: 'app' | 'migrator') =>
  identifier(`${databaseName(c, service)}_${role}`);
export function databaseUrl(
  c: Credentials,
  service: 'core' | 'identity',
  role: 'app' | 'migrator',
) {
  const host = appHost(c.app.host);
  return `postgres://${roleName(c, service, role)}:${c.passwords[`${service}_${role}`]}@${host === '::1' ? '[::1]' : host}:${localPort(c.admin.port)}/${databaseName(c, service)}`;
}
// Deliberate allow-list. Never pass inherited cloud credentials, DB URLs, .env, SMTP or OTel settings.
export function baseEnvironment(): Record<string, string> {
  const result: Record<string, string> = {
    APP_ENV: 'development',
    AWS_EC2_METADATA_DISABLED: 'true',
  };
  for (const key of [
    'PATH',
    'HOME',
    'USER',
    'LANG',
    'LC_ALL',
    'TMPDIR',
    'XDG_STATE_HOME',
    'XDG_CACHE_HOME',
    'XDG_CONFIG_HOME',
    'CARGO_HOME',
    'RUSTUP_HOME',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
  ]) {
    const value = Bun.env[key];
    if (value) result[key] = value;
  }
  result['CARGO_BUILD_JOBS'] = Bun.env['CARGO_BUILD_JOBS'] ?? '1';
  return result;
}
export type Endpoint = { port: number; local: string; name?: string; tailscale?: string };
export type Session = {
  id: string;
  name: string;
  cwd: string;
  startedAt: string;
  log: string;
  urls: Endpoint[];
};
export function ownedSession(value: unknown, root: string, id: string): value is Session {
  if (!value || typeof value !== 'object') return false;
  const s = value as Session;
  return (
    /^[a-f0-9]{16}$/.test(s.id) &&
    s.cwd === root &&
    ['stack', 'core', 'identity', 'email', 'solver'].some(
      (p) => s.name === `forumkit-${id}-${p}`,
    ) &&
    Array.isArray(s.urls) &&
    s.urls.length > 0 &&
    s.urls.every(
      (u) =>
        u &&
        !u.tailscale &&
        Number.isInteger(u.port) &&
        u.port >= 1024 &&
        u.port <= 65535 &&
        u.local === `http://127.0.0.1:${u.port}`,
    )
  );
}

export function sessionEndpoints(session: Session): Session {
  const profile = session.name.split('-').at(-1);
  const names =
    profile === 'stack'
      ? ['web', 'identity', 'core', 'core']
      : profile === 'core'
        ? ['core', 'core']
        : profile === 'identity'
          ? ['identity']
          : profile === 'email'
            ? ['sink', 'sink', 'mailer']
            : ['solver'];
  return {
    ...session,
    urls: session.urls.map((url, index) => ({ ...url, name: names[index] ?? 'unknown' })),
  };
}
