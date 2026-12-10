import { createHash, randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';

export const instanceId = (root: string) =>
  createHash('sha256').update(realpathSync(root)).digest('hex').slice(0, 24);
export const secret = () => randomBytes(32).toString('hex');
export const stateDirectory = (root: string) => join(root, '.local-dev', instanceId(root));
export const registryDirectory = () =>
  join(Bun.env['XDG_STATE_HOME'] ?? join(Bun.env['HOME'] ?? '', '.local/state'), 'forumkit');

export function localHost(host: string) {
  if (host !== '127.0.0.1' && host !== '::1' && !host.startsWith('/')) {
    throw new Error(
      'PostgreSQL admin host must be an absolute local socket directory or loopback IP',
    );
  }
  return host;
}
export function identifier(value: string) {
  if (!/^fk_[a-f0-9]{24}_(core|identity)(_app|_migrator)?$/.test(value)) {
    throw new Error('Invalid worktree-owned SQL identifier');
  }
  return value;
}
export type Credentials = {
  version: 1;
  root: string;
  id: string;
  admin: { host: string; port: string; user: string; database: string; password?: string };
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
  const host = c.admin.host.startsWith('/') ? '127.0.0.1' : c.admin.host;
  return `postgres://${roleName(c, service, role)}:${c.passwords[`${service}_${role}`]}@${host === '::1' ? '[::1]' : host}:${c.admin.port}/${databaseName(c, service)}`;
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
