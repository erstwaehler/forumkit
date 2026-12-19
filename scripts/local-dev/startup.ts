import { Effect, Exit } from 'effect';

export type StartupSteps<S extends { id: string }> = {
  /** Starts the Prex session and returns its raw JSON output. */
  start: Effect.Effect<string, Error>;
  /** Returns the session only if it matches this worktree's exact ownership policy. */
  verify: (output: string) => S | undefined;
  /** Persists metadata and waits for readiness. May fail after the session already exists. */
  commit: (session: S) => Effect.Effect<void, Error>;
  /** Stops exactly the session this invocation created, by its verified identifier. */
  stopExact: (id: string) => Effect.Effect<void, Error>;
  /** Fallback when the identity cannot be verified: ownership-record based worktree stop. */
  stopUnverified: Effect.Effect<void, Error>;
  report: (message: string) => void;
};

// Cleanup never fails and never replaces the original error. A cleanup failure is reported once,
// without any command output.
const safely = (
  cleanup: Effect.Effect<void, Error>,
  message: string,
  report: (message: string) => void,
) =>
  Effect.exit(cleanup).pipe(
    Effect.flatMap((exit) =>
      Effect.sync(() => {
        if (Exit.isFailure(exit)) report(message);
      }),
    ),
  );

/**
 * Starts a session and guarantees that a failure after the session exists (including a failed
 * metadata write) stops only the session created here, keeping its verified identifier in memory.
 */
export const startSession = <S extends { id: string }>(steps: StartupSteps<S>) =>
  Effect.gen(function* () {
    const output = yield* steps.start.pipe(
      Effect.onError(() =>
        safely(
          steps.stopUnverified,
          'Startup recovery failed; run down and inspect the worktree logs.',
          steps.report,
        ),
      ),
    );
    const session = steps.verify(output);
    if (!session) {
      yield* safely(
        steps.stopUnverified,
        'Startup recovery failed; run down and inspect the worktree logs.',
        steps.report,
      );
      return yield* Effect.fail(
        new Error(
          'Prex session identity or endpoint policy mismatch; inspect local state before proceeding',
        ),
      );
    }
    yield* steps
      .commit(session)
      .pipe(
        Effect.onError(() =>
          safely(
            steps.stopExact(session.id),
            `Could not stop session ${session.id}; run down and inspect the worktree logs.`,
            steps.report,
          ),
        ),
      );
    return session;
  });
