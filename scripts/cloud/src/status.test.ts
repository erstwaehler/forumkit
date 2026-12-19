import { describe, expect, test } from 'bun:test';
import { Effect, Result } from 'effect';
import { buildStatus, formatStatus } from './status';
import { harness, run } from './testing/fakes';
import { runTransition } from './transition';

describe('cloud-status', () => {
  test('separates desired and observed state and lists residual billable resources in dead', async () => {
    const h = harness();
    h.approveEveryDigestInThisTest = true;
    await run(runTransition(h.deps(), { target: 'live', kind: 'transition' }));
    await run(runTransition(h.deps(), { target: 'dead', kind: 'transition' }));
    const report = await Effect.runPromise(buildStatus(h.deps(), 'dev'));
    expect(report.desired.mode).toBe('dead');
    expect(report.observed.mode).toBe('dead');
    expect(report.observed.deadInvariant).toBe('holds');
    const resources = report.billable.map((b) => b.resource);
    expect(resources).toContain('Aurora cluster');
    expect(resources).toContain('EBS volumes');
    expect(resources).toContain('S3 buckets');
    expect(resources).not.toContain('NAT gateways');
    expect(resources).not.toContain('Load balancers');
    expect(formatStatus(report)).toContain('never implies a zero bill');
  });

  test('reports drift and stays read-only while an operation is paused', async () => {
    const h = harness();
    await run(runTransition(h.deps(), { target: 'slim', kind: 'transition' }));
    const writes = h.store.writes;
    const report = await run(buildStatus(h.deps(), 'dev'));
    expect(Result.isSuccess(report)).toBe(true);
    if (Result.isSuccess(report)) {
      expect(report.success.lock?.state).toBe('paused');
      expect(report.success.operation?.outcome).toBe('paused');
    }
    expect(h.store.writes).toBe(writes);
  });

  test('flags desired dead with running runtime as drift', async () => {
    const h = harness();
    h.approveEveryDigestInThisTest = true;
    await run(runTransition(h.deps(), { target: 'slim', kind: 'transition' }));
    // Simulate someone changing environment-control out of band.
    const key = 'environment-control/dev.json';
    const object = h.store.objects.get(key);
    if (!object) throw new Error('missing control');
    h.store.objects.set(key, { ...object, body: object.body.replace('"slim"', '"dead"') });
    const report = await Effect.runPromise(buildStatus(h.deps(), 'dev'));
    expect(report.drift.some((d) => d.startsWith('desired dead but'))).toBe(true);
  });
});
