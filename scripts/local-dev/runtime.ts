import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { Effect } from 'effect';
import { baseEnvironment } from './model';

export const task = <A>(f: () => Promise<A>) =>
  Effect.tryPromise({ try: f, catch: (e) => (e instanceof Error ? e : new Error(String(e))) });
export const json = <A>(path: string) =>
  task(async () => JSON.parse(await readFile(path, 'utf8')) as A);
export const save = (path: string, value: unknown) =>
  task(async () => {
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, path);
  });
export const directory = (path: string) =>
  task(async () => {
    await mkdir(path, { recursive: true, mode: 0o700 });
    await chmod(path, 0o700);
  });
export const command = Effect.fn('local.command')(function* (
  args: string[],
  options: {
    cwd?: string;
    env?: Record<string, string>;
    input?: string;
    quiet?: boolean;
    redact?: string[];
    timeout?: number;
  } = {},
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.spawn(args, {
            cwd: options.cwd ?? process.cwd(),
            env: options.env ?? baseEnvironment(),
            stdin: options.input === undefined ? 'ignore' : new Blob([options.input]),
            stdout: 'pipe',
            stderr: options.quiet ? 'pipe' : 'inherit',
          }),
        ),
        (p) =>
          Effect.sync(() => {
            if (p.exitCode === null) p.kill('SIGTERM');
          }),
      );
      const output = yield* task(() => new Response(child.stdout).text());
      const error = options.quiet ? yield* task(() => new Response(child.stderr).text()) : '';
      const code = yield* task(() => child.exited);
      if (code !== 0)
        return yield* Effect.fail(
          new Error(
            `${args[0]} failed (${code}). ${options.quiet ? (options.redact ? options.redact.filter(Boolean).reduce((message, value) => message.replaceAll(value, '[redacted]'), error) : 'Diagnostic output suppressed; verify local prerequisites and service logs.') : error}`,
          ),
        );
      return output.trim();
    }),
  ).pipe(Effect.timeout(options.timeout ?? 300_000));
});
export const readBirth = (pid: number) =>
  task(async () => {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { birth: fields[19], group: Number(fields[2]), state: fields[0] };
  });
export type ProcessRecord = {
  pid: number;
  birth: string;
  group: number;
  root: string;
  token: string;
};
export const verifiedProcess = (record: ProcessRecord) =>
  Effect.gen(function* () {
    const stat = yield* readBirth(record.pid).pipe(Effect.catch(() => Effect.succeed(undefined)));
    if (!stat || stat.state === 'Z' || stat.birth !== record.birth || stat.group !== record.group)
      return false;
    const environment = yield* task(() => readFile(`/proc/${record.pid}/environ`, 'utf8')).pipe(
      Effect.catch(() => Effect.succeed('')),
    );
    return (
      environment.split('\0').includes(`FK_LOCAL_TOKEN=${record.token}`) &&
      environment.split('\0').includes(`FK_LOCAL_ROOT=${record.root}`)
    );
  });
