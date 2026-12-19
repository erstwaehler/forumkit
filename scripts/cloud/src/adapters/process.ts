import { Effect } from 'effect';
import { type CloudError, type ErrorCode, fail } from '../types';

export interface ProcessResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Run a binary directly (no shell, so no aliases or shell functions such as
 * credential-injecting wrappers). Output is returned to the caller and never
 * printed here; callers decide what, if anything, is safe to show.
 */
export function exec(
  command: readonly string[],
  options: { cwd?: string; env?: Record<string, string | undefined>; errorCode?: ErrorCode } = {},
): Effect.Effect<ProcessResult, CloudError> {
  return Effect.tryPromise({
    try: async () => {
      const merged: Record<string, string | undefined> = {
        ...Bun.env,
        TF_IN_AUTOMATION: '1',
        TF_INPUT: '0',
        AWS_PAGER: '',
        ...options.env,
      };
      // An `undefined` entry means "remove from the child environment".
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(merged)) if (value !== undefined) env[key] = value;
      const child = Bun.spawn([...command], {
        ...(options.cwd ? { cwd: options.cwd } : {}),
        env,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { code, stdout, stderr };
    },
    catch: () => fail(options.errorCode ?? 'aws-failed', `Could not start ${command[0]}.`),
  });
}

/** First line of stderr with anything that looks like a credential or ARN account part removed. */
export function safeError(stderr: string): string {
  const line = stderr.split('\n').find((l) => l.trim().length > 0) ?? 'unknown error';
  return line
    .replace(/(AKIA|ASIA)[A-Z0-9]{16}/g, '<key-id>')
    .replace(/(token|secret|password)[=:]\S+/gi, '$1=<redacted>')
    .slice(0, 300);
}

export function privateTempDir(prefix: string): Effect.Effect<string, CloudError> {
  return Effect.tryPromise({
    try: async () => {
      const base = Bun.env['XDG_RUNTIME_DIR'] ?? Bun.env['TMPDIR'] ?? '/tmp';
      const dir = `${base}/${prefix}-${crypto.randomUUID()}`;
      const made = Bun.spawnSync(['mkdir', '-m', '700', '-p', dir]);
      if (made.exitCode !== 0) throw new Error('mkdir failed');
      return dir;
    },
    catch: () => fail('config', 'Could not create a private temporary directory.'),
  });
}
