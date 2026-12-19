import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import type { O11yError } from '../src/errors';
import { capture } from '../src/ops';
import { SERVICES } from '../src/runtime';
import { makeFixture } from './helpers';

async function waitFor(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (await check()) {
      return;
    }
    await Bun.sleep(25);
  }
  throw new Error('condition not reached');
}

/**
 * A crash is modelled by an operation that never settles: its archive upload hangs forever, so nothing after
 * that point runs (no recovery, no restart, no journal write), exactly like a SIGKILLed process. The replacement
 * execution then resumes the same operation. The real-process version of this runs in `just crash-drill`.
 */
async function crashDuringArchive(options: { tamperBeforeResume?: boolean } = {}) {
  let hang = true;
  let stuck = false;
  const never = new Promise<void>(() => undefined);
  const fixture = await makeFixture({
    faults: {
      beforeCommit: () => {
        if (hang) {
          stuck = true;
          return never;
        }
      },
    },
  });
  void capture(fixture.ctx, 'freeze', { operationId: 'crash-op' }).catch(() => undefined);
  // The original execution is only "crashed" once it is blocked inside the upload: disarming the hook earlier
  // would let it run on concurrently with the resume.
  await waitFor(async () => stuck);
  hang = false;
  if (options.tamperBeforeResume === true) {
    // A writer comes back and changes stopped state between the crash and the resume.
    await Bun.write(join(fixture.root, 'data/loki/wal/segment'), 'written-after-the-crash');
  }
  return fixture;
}

describe('resume after a crash while archiving', () => {
  it('the crashed operation leaves the stack stopped, the lock held, and no manifest', async () => {
    const fixture = await crashDuringArchive();
    for (const name of SERVICES) {
      expect(fixture.runtime.states.get(name)).toBe('stopped');
    }
    expect(await fixture.ctx.lock.read()).toBeDefined();
    expect(await fixture.archive.list('forumkit-o11y/dev/manifests/')).toEqual([]);
    const env = await fixture.state.loadEnv();
    expect(env.in_progress_operation).toBe('crash-op');
    // The end-of-operation marker was never written: this is the state that used to defeat resume.
    expect(env.clean_stop).toBe(false);
  });

  it('resumes from the journal: skips finished phases, fences the dead writer, publishes one manifest', async () => {
    const fixture = await crashDuringArchive();
    const before = await fixture.state.loadOperation('crash-op');
    const stopsBefore = fixture.runtime.events.filter((e) => e.startsWith('stop:')).length;
    const replacement = { ...fixture.ctx, executionId: crypto.randomUUID() };

    const manifest = await capture(replacement, 'freeze', {
      operationId: 'crash-op',
      resume: true,
    });

    expect(manifest.kind).toBe('freeze');
    expect(manifest.completion.state).toBe('complete');
    expect(await fixture.archive.list('forumkit-o11y/dev/manifests/')).toHaveLength(1);
    // Finished phases were not repeated: no further service stops, and the quiesce phases were not re-run.
    expect(fixture.runtime.events.filter((e) => e.startsWith('stop:')).length).toBe(stopsBefore);
    // The runtime is removed only after the verified manifest.
    expect(fixture.runtime.removed).toBe(1);
    const after = await fixture.state.loadOperation('crash-op');
    expect(after?.outcome).toBe('complete');
    expect(after?.controller.fencing_generation).toBeGreaterThan(
      before?.controller.fencing_generation ?? 0,
    );
    expect(after?.controller.execution_id).toBe(replacement.executionId);
    expect(await replacement.lock.read()).toBeUndefined();
  });

  it('refuses to resume when stopped state changed after the crash (a writer ran): no manifest, stack restored', async () => {
    const fixture = await crashDuringArchive({ tamperBeforeResume: true });
    const replacement = { ...fixture.ctx, executionId: crypto.randomUUID() };
    const error = await capture(replacement, 'freeze', {
      operationId: 'crash-op',
      resume: true,
    }).then(
      () => undefined,
      (e: unknown) => e as O11yError,
    );
    expect(error?.kind).toBe('integrity');
    expect(error?.code).toBe('source_changed');
    expect(await fixture.archive.list('forumkit-o11y/dev/manifests/')).toEqual([]);
    expect(fixture.runtime.removed).toBe(0);
    for (const name of SERVICES) {
      expect(fixture.runtime.states.get(name)).toBe('running');
    }
  });

  it('does not trust a stopped stack on resume unless the journal proves the clean stop', async () => {
    const fixture = await makeFixture({ initial: 'stopped' });
    // A resumable-looking operation whose services_stopped phase never completed.
    const handle = await fixture.ctx.lock.acquire('half-op', fixture.ctx.executionId);
    const record = fixture.state.newOperation('freeze', 'half-op', handle);
    record.phases['intake_closed'] = { state: 'done', at: new Date().toISOString() };
    await fixture.state.saveOperation(record);
    const replacement = { ...fixture.ctx, executionId: crypto.randomUUID() };
    const error = await capture(replacement, 'freeze', {
      operationId: 'half-op',
      resume: true,
    }).then(
      () => undefined,
      (e: unknown) => e as O11yError,
    );
    expect(error?.code).toBe('stopped_state_untrusted');
    expect(await fixture.archive.list('forumkit-o11y/dev/manifests/')).toEqual([]);
  });
});
