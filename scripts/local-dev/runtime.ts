import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Effect } from 'effect';
import { baseEnvironment } from './model';

export const task = <A>(f: () => Promise<A>) =>
  Effect.tryPromise({ try: f, catch: (e) => (e instanceof Error ? e : new Error(String(e))) });

const currentUser = () => {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error('A POSIX user is required for private local state');
  return uid;
};
const MAX_STATE_FILE = 1_048_576;

/**
 * Reads a JSON state file written by this runner. The file must be a regular file (never a
 * symlink), owned by the current user, and inaccessible to group and others. Parse errors never
 * echo file content.
 */
export const json = <A>(path: string) =>
  task(async () => {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await handle.stat();
      if (
        !info.isFile() ||
        info.uid !== currentUser() ||
        (info.mode & 0o077) !== 0 ||
        info.size > MAX_STATE_FILE
      )
        throw new Error('Local state file is not a private regular file owned by this user');
      const text = await handle.readFile('utf8');
      try {
        return JSON.parse(text) as A;
      } catch {
        throw new Error('Local state file is not valid JSON');
      }
    } finally {
      await handle.close();
    }
  });

/** Atomic owner-only write: exclusive temporary file, fsync, rename, directory fsync. */
export const save = (path: string, value: unknown) =>
  task(async () => {
    const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`;
    const handle = await open(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => undefined);
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
    await handle.close();
    try {
      await rename(temporary, path);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
    const parent = await open(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY).catch(
      () => undefined,
    );
    await parent?.sync().catch(() => undefined);
    await parent?.close().catch(() => undefined);
  });

/**
 * Creates a directory (and missing parents) and verifies, through a no-follow handle, that it is
 * a real directory owned by the current user before restricting it to mode 0700.
 */
export const directory = (path: string) =>
  task(async () => {
    await mkdir(path, { recursive: true, mode: 0o700 });
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    ).catch(() => {
      throw new Error('Local state path is not a real directory');
    });
    try {
      const info = await handle.stat();
      if (!info.isDirectory() || info.uid !== currentUser())
        throw new Error('Local state directory is not owned by the current user');
      if ((info.mode & 0o077) !== 0) await handle.chmod(0o700);
    } finally {
      await handle.close();
    }
  });

const exited = (child: Bun.Subprocess) => child.exitCode !== null || child.signalCode !== null;
export const groupAlive = (group: number) => {
  try {
    process.kill(-group, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === 'EPERM';
  }
};
const signalChild = (child: Bun.Subprocess, signal: 'SIGTERM' | 'SIGKILL', group: boolean) => {
  try {
    if (group) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    // Already gone.
  }
};
const until = (done: () => boolean, milliseconds: number) =>
  Effect.gen(function* () {
    const deadline = performance.now() + milliseconds;
    while (!done()) {
      if (performance.now() >= deadline) return false;
      yield* Effect.sleep(20);
    }
    return true;
  });

/**
 * Stops a child this process spawned with `detached: true` (so the child leads its own process
 * group and no unrelated process shares it). Sends SIGTERM, waits a bounded grace period, escalates
 * to SIGKILL and waits again. Only the child's own group is signalled, never a recorded or inherited
 * identifier. Fails if the child or its group is still present after SIGKILL.
 */
export const stopChild = (
  child: Bun.Subprocess,
  options: { group?: boolean; graceMs?: number; killMs?: number } = {},
) =>
  Effect.gen(function* () {
    const group = options.group ?? false;
    const gone = () => exited(child) && (!group || !groupAlive(child.pid));
    if (!gone()) {
      signalChild(child, 'SIGTERM', group);
      if (!(yield* until(gone, options.graceMs ?? 5_000))) {
        signalChild(child, 'SIGKILL', group);
        if (!(yield* until(gone, options.killMs ?? 3_000)))
          return yield* Effect.fail(new Error(`Process ${child.pid} did not exit after SIGKILL`));
      }
    }
    // The exit promise settles only after the child has been reaped.
    yield* task(() => child.exited);
  });

export type CommandOptions = {
  cwd?: string;
  env?: Record<string, string>;
  input?: string;
  quiet?: boolean;
  redact?: string[];
  timeout?: number;
  grace?: { graceMs?: number; killMs?: number };
};

/** Runs a command without failing on a nonzero exit. Timeout and interruption terminate its group. */
export const execute = (args: string[], options: CommandOptions = {}) =>
  Effect.scoped(
    Effect.gen(function* () {
      let aborted = false;
      const child = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.spawn(args, {
            cwd: options.cwd ?? process.cwd(),
            env: options.env ?? baseEnvironment(),
            stdin: options.input === undefined ? 'ignore' : new Blob([options.input]),
            stdout: 'pipe',
            stderr: options.quiet ? 'pipe' : 'inherit',
            detached: true,
          }),
        ),
        (p) => {
          // A normally exited command is never followed by a group kill. Its group may contain
          // a worker it deliberately started (for example a Prex session).
          if (exited(p) && !aborted) return Effect.void;
          return stopChild(p, { group: true, ...options.grace }).pipe(
            Effect.catch(() =>
              Effect.sync(() =>
                console.error(`Could not confirm that ${args[0]} (pid ${p.pid}) stopped.`),
              ),
            ),
          );
        },
      );
      const [stdout, stderr, code] = yield* Effect.all(
        [
          task(() => new Response(child.stdout as ReadableStream).text()),
          options.quiet
            ? task(() => new Response(child.stderr as ReadableStream).text())
            : Effect.succeed(''),
          task(() => child.exited),
        ],
        { concurrency: 'unbounded' },
      ).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            aborted = true;
          }),
        ),
      );
      return { code, stdout, stderr };
    }),
  ).pipe(
    Effect.timeout(options.timeout ?? 300_000),
    Effect.mapError((error) =>
      error instanceof Error && error.name === 'TimeoutError'
        ? new Error(`${args[0]} timed out`)
        : error,
    ),
  );

const VERIFIER = /SCRAM-SHA-256\$[A-Za-z0-9+/=:$]+/g;
export const redactText = (text: string, secrets: string[] = []) =>
  secrets
    .filter(Boolean)
    .reduce((message, value) => message.replaceAll(value, '[redacted]'), text)
    .replace(VERIFIER, '[redacted]');

export const command = Effect.fn('local.command')(function* (
  args: string[],
  options: CommandOptions = {},
) {
  const { code, stdout, stderr } = yield* execute(args, options);
  if (code !== 0)
    return yield* Effect.fail(
      new Error(
        `${args[0]} failed (${code}). ${options.quiet ? (options.redact ? redactText(stderr, options.redact) : 'Diagnostic output suppressed; verify local prerequisites and service logs.') : ''}`,
      ),
    );
  return stdout.trim();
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
