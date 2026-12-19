import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Result } from 'effect';
import type { O11yController } from '../ports';
import { run, testConfig } from '../testing/fakes';
import { sealedManifest } from '../testing/manifest-fixture';
import type { CloudError } from '../types';
import { o11yController } from './o11y';

// The adapter runs against a fake `aws` binary; no network, no credentials.
const INSTANCE = 'i-0123456789abcdef0';
const VOLUME = 'vol-0123456789abcdef0';
const MANIFEST_KEY = 'forumkit-o11y/dev/manifests/b-1.json';
const OWNER = { operation_id: 'op-1', execution_id: 'e-1', fencing_generation: 3 };

const PROD_PENDING = JSON.stringify({
  error: 'prod_execution_pending',
  kind: 'precondition',
  message: 'production execution of the observability controller is not enabled in FK-003C',
});

interface Invocation {
  Status: string;
  ResponseCode?: number;
  StandardOutputContent?: string;
  StandardErrorContent?: string;
}

let dir: string;
let scenarioPath: string;
let logPath: string;
const saved: Record<string, string | undefined> = {};

function scenario(overrides: Record<string, unknown> = {}) {
  const base = {
    instances: [
      { InstanceId: INSTANCE, State: { Name: 'running' }, LaunchTime: '2026-12-19T09:00:00.000Z' },
    ],
    volumes: [
      {
        VolumeId: VOLUME,
        Tags: [{ Key: 'ForumKitO11yState', Value: 'initialized' }],
        Attachments: [{ AttachTime: '2026-12-19T09:00:01.000Z' }],
      },
    ],
    manifests: {},
    invocations: [
      { Status: 'Success', ResponseCode: 0, StandardOutputContent: '{}\n' },
    ] as Invocation[],
    ...overrides,
  };
  writeFileSync(scenarioPath, JSON.stringify(base));
}

const calls = () => readFileSync(logPath, 'utf8').split('\n').filter(Boolean);
const sends = () => calls().filter((c) => c.startsWith('ssm send-command'));

async function controller(): Promise<O11yController> {
  const result = await run(o11yController(testConfig('dev')));
  if (!Result.isSuccess(result)) throw new Error('adapter construction failed');
  return result.success;
}

async function code<A>(effect: Effect.Effect<A, CloudError>): Promise<string> {
  const result = await run(effect);
  return Result.isFailure(result) ? result.failure.code : 'no-error';
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fk-o11y-adapter-'));
  scenarioPath = join(dir, 'scenario.json');
  logPath = join(dir, 'calls.log');
  writeFileSync(logPath, '');
  const bin = join(dir, 'aws');
  writeFileSync(
    bin,
    `#!/usr/bin/env bash\nexport FAKE_AWS_SCENARIO='${scenarioPath}' FAKE_AWS_LOG='${logPath}'\nexec bun '${join(import.meta.dir, '..', 'testing', 'fake-aws.ts')}' "$@"\n`,
  );
  chmodSync(bin, 0o755);
  for (const key of ['FORUMKIT_AWS_BIN', 'FORUMKIT_SSM_POLL_MS', 'FORUMKIT_O11Y_TRANSPORT'])
    saved[key] = Bun.env[key];
  Bun.env['FORUMKIT_AWS_BIN'] = bin;
  Bun.env['FORUMKIT_SSM_POLL_MS'] = '1';
  delete Bun.env['FORUMKIT_O11Y_TRANSPORT'];
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete Bun.env[key];
    else Bun.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('controller prod_execution_pending is unavailable, not a failure of inspection', () => {
  const pending: Invocation = {
    Status: 'Failed',
    ResponseCode: 3,
    StandardErrorContent: `${PROD_PENDING}\n`,
  };

  test('inspect of a running host still answers from read-only AWS calls', async () => {
    scenario({ invocations: [pending] });
    const o = await Effect.runPromise((await controller()).inspect('dev'));
    expect(o.host).toBe('running');
    expect(o.instanceId).toBe(INSTANCE);
    expect(o.volumeIds).toEqual([VOLUME]);
    expect(o.dataVolumeState).toBe('initialized');
    expect(o.inProgressFreeze).toBeNull();
  });

  test('freeze and verification fail closed as o11y-unavailable and send the command once', async () => {
    scenario({ invocations: [pending], manifests: { [MANIFEST_KEY]: sealedManifest() } });
    const c = await controller();
    expect(await code(c.freeze('dev', OWNER))).toBe('o11y-unavailable');
    expect(sends().length).toBe(1);
    const manifest = (await Effect.runPromise(c.inspect('dev'))).manifests[0];
    if (!manifest) throw new Error('manifest expected');
    // Cloud-side checks pass, but the byte-level step needs the controller: not verified.
    expect(await code(c.verifyManifest('dev', manifest))).toBe('o11y-unavailable');
  });
});

describe('freeze over SSM', () => {
  const frozen = (id = 'b-1'): Invocation => ({
    Status: 'Success',
    ResponseCode: 0,
    StandardOutputContent: `${JSON.stringify({
      id,
      operationId: 'freeze-op-1',
      instanceId: INSTANCE,
      volumeIds: [VOLUME],
      complete: true,
      verified: true,
    })}\n`,
  });

  test('sends the parent handle and host identity, then trusts the archive, not the reply', async () => {
    scenario({ invocations: [frozen()], manifests: { [MANIFEST_KEY]: sealedManifest() } });
    const manifest = await Effect.runPromise((await controller()).freeze('dev', OWNER));
    expect(manifest).toEqual({
      id: 'b-1',
      operationId: 'op-1',
      instanceId: INSTANCE,
      volumeIds: [VOLUME],
      complete: true,
      verified: true,
    });
    const [sent] = sends();
    const parameters = JSON.parse(sent?.slice('ssm send-command '.length) ?? '{}') as {
      commands: string[];
      executionTimeout: string[];
    };
    const command = parameters.commands[0] ?? '';
    expect(command).toContain(`O11Y_INSTANCE_ID='${INSTANCE}'`);
    expect(command).toContain(`O11Y_VOLUME_IDS='${VOLUME}'`);
    expect(command).toContain("/opt/forumkit-o11y/scripts/o11y/controller freeze '--env' 'dev'");
    expect(command).toContain(
      "'--operation-id' 'op-1' '--execution-id' 'e-1' '--fencing-generation' '3'",
    );
    expect(parameters.executionTimeout).toEqual(['3600']);
    expect(command).not.toMatch(/token|secret|password/i);
  });

  test('a manifest that does not describe the running host is rejected', async () => {
    scenario({
      invocations: [frozen()],
      manifests: {
        [MANIFEST_KEY]: sealedManifest({
          host: { instance_id: 'i-0aaaaaaaaaaaaaaaa', volumes: [{ id: VOLUME, role: 'data' }] },
        }),
      },
    });
    expect(await code((await controller()).freeze('dev', OWNER))).toBe('o11y-failed');
  });

  test('a manifest missing from the archive is a failure, even if the controller said success', async () => {
    scenario({ invocations: [frozen()], manifests: {} });
    expect(await code((await controller()).freeze('dev', OWNER))).toBe('aws-failed');
  });

  test('a freeze reply without a manifest ID is a contract violation', async () => {
    scenario({
      invocations: [{ Status: 'Success', ResponseCode: 0, StandardOutputContent: '{}\n' }],
    });
    expect(await code((await controller()).freeze('dev', OWNER))).toBe('contract-violation');
  });

  test.each([
    ['Cancelled', 'o11y-recovery-required'],
    ['TimedOut', 'o11y-recovery-required'],
    ['Terminated', 'o11y-recovery-required'],
    ['Undeliverable', 'o11y-failed'],
    ['DeliveryTimedOut', 'o11y-failed'],
  ])('SSM status %s becomes %s and the command is never re-sent', async (status, expected) => {
    scenario({ invocations: [{ Status: 'InProgress' }, { Status: status }] });
    expect(await code((await controller()).freeze('dev', OWNER))).toBe(expected);
    expect(sends().length).toBe(1);
  });

  test('controller exit 7 keeps recovery required; exit 4 reports fenced', async () => {
    const fail = (exit: number, kind: string, error: string): Invocation => ({
      Status: 'Failed',
      ResponseCode: exit,
      StandardErrorContent: `${JSON.stringify({ error, kind, message: 'm' })}\n`,
    });
    scenario({ invocations: [fail(7, 'recoveryRequired', 'recovery_required')] });
    expect(await code((await controller()).freeze('dev', OWNER))).toBe('o11y-recovery-required');
    scenario({ invocations: [fail(4, 'lock', 'fenced')] });
    expect(await code((await controller()).freeze('dev', OWNER))).toBe('fenced');
  });

  test('a stopped or absent host cannot be frozen', async () => {
    scenario({ instances: [{ InstanceId: INSTANCE, State: { Name: 'stopped' } }] });
    expect(await code((await controller()).freeze('dev', OWNER))).toBe('o11y-rejected');
    expect(sends().length).toBe(0);
  });
});

describe('reads', () => {
  test('an unfinished freeze reported by the running host is surfaced', async () => {
    scenario({
      invocations: [
        {
          Status: 'Success',
          ResponseCode: 0,
          StandardOutputContent: `${JSON.stringify({
            inProgressFreeze: { operationId: 'freeze-op-1', parentOperationId: 'op-1' },
          })}\n`,
        },
      ],
    });
    const o = await Effect.runPromise((await controller()).inspect('dev'));
    expect(o.inProgressFreeze).toEqual({ operationId: 'freeze-op-1', parentOperationId: 'op-1' });
  });

  test('a malformed inProgressFreeze is a contract violation, not ignored', async () => {
    scenario({
      invocations: [
        {
          Status: 'Success',
          ResponseCode: 0,
          StandardOutputContent: '{"inProgressFreeze":{"operationId":5}}\n',
        },
      ],
    });
    expect(await code((await controller()).inspect('dev'))).toBe('contract-violation');
  });

  test('a transport error on a read is retried once; a mutation is not', async () => {
    scenario({
      sendFailures: 1,
      invocations: [
        {
          Status: 'Success',
          ResponseCode: 0,
          StandardOutputContent: '{"inProgressFreeze":null}\n',
        },
      ],
    });
    const o = await Effect.runPromise((await controller()).inspect('dev'));
    expect(o.inProgressFreeze).toBeNull();
    expect(sends().length).toBe(2);

    writeFileSync(logPath, '');
    scenario({ sendFailures: 1 });
    expect(await code((await controller()).freeze('dev', OWNER))).toBe('aws-failed');
    expect(sends().length).toBe(1);
  });

  test('a stopped host reports its manifests with the not-started check, without calling the controller', async () => {
    scenario({
      instances: [
        {
          InstanceId: INSTANCE,
          State: { Name: 'stopped' },
          LaunchTime: '2026-12-19T09:00:00.000Z',
        },
      ],
      manifests: { [MANIFEST_KEY]: sealedManifest() },
    });
    const c = await controller();
    const o = await Effect.runPromise(c.inspect('dev'));
    expect(o.host).toBe('stopped');
    expect(o.manifests).toHaveLength(1);
    expect(o.manifests[0]).toMatchObject({ id: 'b-1', complete: true, verified: true });
    expect(o.startedSinceLatestManifest).toBe(false);
    expect(sends().length).toBe(0);
    // Adopting a stopped host's manifest relies on Cloud-side checks (digest, assets, host binding).
    expect(await Effect.runPromise(c.verifyManifest('dev', o.manifests[0] as never))).toBe(true);
  });

  test('a start after the manifest blocks adoption; a missing asset version fails verification', async () => {
    scenario({
      instances: [
        {
          InstanceId: INSTANCE,
          State: { Name: 'stopped' },
          LaunchTime: '2026-12-19T11:00:00.000Z',
        },
      ],
      manifests: { [MANIFEST_KEY]: sealedManifest() },
    });
    const c = await controller();
    expect((await Effect.runPromise(c.inspect('dev'))).startedSinceLatestManifest).toBe(true);
    scenario({
      instances: [{ InstanceId: INSTANCE, State: { Name: 'stopped' } }],
      manifests: { [MANIFEST_KEY]: sealedManifest() },
      headSize: 11,
    });
    const o = await Effect.runPromise((await controller()).inspect('dev'));
    expect(
      await Effect.runPromise((await controller()).verifyManifest('dev', o.manifests[0] as never)),
    ).toBe(false);
  });
});

describe('transport selection', () => {
  test('the local transport is refused outside Development', async () => {
    Bun.env['FORUMKIT_O11Y_TRANSPORT'] = 'local';
    expect(await code(o11yController(testConfig('prod')))).toBe('config');
    expect(await code(o11yController(testConfig('dev')))).toBe('no-error');
  });

  test('invalid host identifiers are never placed in a shell command', async () => {
    scenario({ instances: [{ InstanceId: "i-0'; rm -rf /", State: { Name: 'running' } }] });
    expect(await code((await controller()).freeze('dev', OWNER))).toBe('contract-violation');
    expect(sends().length).toBe(0);
  });
});
