import { Effect, Result, type Scope } from 'effect';

export function acquireProcess(
  start: () => Bun.Subprocess,
): Effect.Effect<Bun.Subprocess, never, Scope.Scope> {
  return Effect.acquireRelease(Effect.sync(start), (child) =>
    Effect.gen(function* () {
      yield* Effect.sync(() => child.kill('SIGTERM'));
      yield* Effect.tryPromise({
        try: () => child.exited,
        catch: () => new Error('Could not wait for child process shutdown'),
      }).pipe(Effect.ignore);
    }),
  );
}

export function waitForHttp(
  url: string,
  message: string,
  isReady: (response: Response) => boolean = (response) => response.ok,
): Effect.Effect<Response, Error> {
  return Effect.gen(function* () {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const result = yield* Effect.result(
        Effect.tryPromise({
          try: () => fetch(url, { signal: AbortSignal.timeout(500) }),
          catch: () => new Error('HTTP readiness check failed'),
        }),
      );
      if (Result.isSuccess(result) && isReady(result.success)) return result.success;
      yield* Effect.sleep('250 millis');
    }
    return yield* Effect.fail(new Error(message));
  });
}

export function setBunEnvironment(
  values: Record<string, string>,
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.sync(() => {
      const previous = new Map<string, string | undefined>();
      for (const [key, value] of Object.entries(values)) {
        previous.set(key, Bun.env[key]);
        Bun.env[key] = value;
      }
      return previous;
    }),
    (previous) =>
      Effect.sync(() => {
        for (const [key, value] of previous) {
          if (value === undefined) delete Bun.env[key];
          else Bun.env[key] = value;
        }
      }),
  ).pipe(Effect.asVoid);
}
