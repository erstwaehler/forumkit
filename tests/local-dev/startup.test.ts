import { expect, test } from 'bun:test';
import { Effect } from 'effect';
import { startSession } from '../../scripts/local-dev/startup';

type Fake = { id: string };
const harness = (options: {
  start?: Effect.Effect<string, Error>;
  verify?: (output: string) => Fake | undefined;
  commit?: (session: Fake) => Effect.Effect<void, Error>;
  stopExact?: (id: string) => Effect.Effect<void, Error>;
}) => {
  const calls: string[] = [];
  const reports: string[] = [];
  const steps = {
    start:
      options.start ??
      Effect.sync(() => {
        calls.push('start');
        return '{"id":"0123456789abcdef"}';
      }),
    verify: options.verify ?? ((output: string) => JSON.parse(output) as Fake),
    commit: options.commit ?? (() => Effect.void),
    stopExact: (id: string) => {
      calls.push(`stopExact:${id}`);
      return options.stopExact ? options.stopExact(id) : Effect.void;
    },
    stopUnverified: Effect.sync(() => void calls.push('stopUnverified')),
    report: (message: string) => void reports.push(message),
  };
  return { calls, reports, run: () => Effect.runPromise(Effect.flip(startSession<Fake>(steps))) };
};

test('a metadata write failure after Prex starts stops exactly the verified session and keeps the original error', async () => {
  const h = harness({ commit: () => Effect.fail(new Error('metadata write failed')) });
  const error = await h.run();
  expect(error.message).toBe('metadata write failed');
  expect(h.calls.filter((c) => c.startsWith('stopExact'))).toEqual(['stopExact:0123456789abcdef']);
  expect(h.calls).not.toContain('stopUnverified');
  expect(h.reports).toEqual([]);
});

test('a failing cleanup is reported without replacing the original error or leaking details', async () => {
  const h = harness({
    commit: () => Effect.fail(new Error('metadata write failed')),
    stopExact: () => Effect.fail(new Error('prex said: secret-token-value')),
  });
  const error = await h.run();
  expect(error.message).toBe('metadata write failed');
  expect(h.reports).toHaveLength(1);
  expect(h.reports[0]).not.toContain('secret-token-value');
  expect(h.reports[0]).toContain('0123456789abcdef');
  // A defect inside cleanup is contained as well.
  const defect = harness({
    commit: () => Effect.fail(new Error('readiness failed')),
    stopExact: () => Effect.die(new Error('boom')),
  });
  expect((await defect.run()).message).toBe('readiness failed');
  expect(defect.reports).toHaveLength(1);
});

test('start failure and an unverifiable identity use the ownership-record fallback, never a guessed id', async () => {
  const failed = harness({ start: Effect.fail(new Error('prex start timed out')) });
  expect((await failed.run()).message).toBe('prex start timed out');
  expect(failed.calls).toEqual(['stopUnverified']);
  const mismatch = harness({ verify: () => undefined });
  expect((await mismatch.run()).message).toContain('identity or endpoint policy mismatch');
  expect(mismatch.calls.filter((c) => c.startsWith('stopExact'))).toEqual([]);
  expect(mismatch.calls).toContain('stopUnverified');
});

test('a successful start performs no cleanup and returns the verified session', async () => {
  const calls: string[] = [];
  const session = await Effect.runPromise(
    startSession<Fake>({
      start: Effect.succeed('{"id":"fedcba9876543210"}'),
      verify: (output) => JSON.parse(output) as Fake,
      commit: () => Effect.void,
      stopExact: (id) => Effect.sync(() => void calls.push(id)),
      stopUnverified: Effect.sync(() => void calls.push('fallback')),
      report: (message) => void calls.push(message),
    }),
  );
  expect(session.id).toBe('fedcba9876543210');
  expect(calls).toEqual([]);
});
