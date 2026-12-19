import { Effect } from 'effect';
import { type EnvironmentConfig, repositoryRoot } from '../config';
import {
  assetsIntact,
  changedSince,
  controllerFreezeArgs,
  interpretControllerResult,
  manifestKey,
  manifestPrefix,
  type ParsedManifest,
  parseManifestForCloud,
  RETRYABLE_O11Y_COMMANDS,
} from '../contract';
import type { O11yController, O11yManifest, O11yObservation } from '../ports';
import { type CloudError, fail, REGION } from '../types';
import { exec, privateTempDir, safeError } from './process';

/**
 * Adapter to FK-003C's `scripts/o11y/controller` (lifecycle contract v1,
 * docs/lifecycle-contract.md).
 *
 * - Inspection is done by Cloud with read-only AWS calls, so it works while
 *   the host is stopped or absent. The controller adds only
 *   `inProgressFreeze`, and only when the host is running.
 * - `freeze` and the byte-level `verify-manifest` run the controller on the
 *   host. In AWS the transport is SSM Run Command. FK-003C's controller
 *   currently answers production with exit 3 `prod_execution_pending`; that is
 *   reported as `o11y-unavailable`, so a data-bearing or running host can
 *   never be frozen and the transition fails closed.
 * - Instance and volume IDs are passed to the controller as
 *   `O11Y_INSTANCE_ID` / `O11Y_VOLUME_IDS`, so manifests carry the host
 *   identity that Cloud compares with EC2.
 * - A mutation whose outcome is unknown (cancelled, timed out, no final
 *   status) is `o11y-recovery-required`. It is never re-sent.
 *
 * Not exercised against AWS. `adapters/o11y.test.ts` runs it against a fake
 * `aws` binary and recorded controller output.
 */

const SSM_CONTROLLER = '/opt/forumkit-o11y/scripts/o11y/controller';
const FREEZE_TIMEOUT_SECONDS = 3600;
const READ_TIMEOUT_SECONDS = 300;
const MAX_MANIFESTS = 20;

const awsBin = () => Bun.env['FORUMKIT_AWS_BIN'] ?? 'aws';
const pollMs = () => Number(Bun.env['FORUMKIT_SSM_POLL_MS'] ?? '5000');

function aws(args: readonly string[]) {
  return Effect.gen(function* () {
    const result = yield* exec([awsBin(), ...args, '--region', REGION, '--output', 'json']);
    if (result.code !== 0) return yield* Effect.fail(fail('aws-failed', safeError(result.stderr)));
    return JSON.parse(result.stdout || '{}') as Record<string, unknown>;
  });
}

const shellQuote = (s: string) => `'${s.replaceAll("'", `'"'"'`)}'`;

export interface HostIdentity {
  readonly instanceId: string;
  readonly volumeIds: readonly string[];
}

type Verb = 'inspect' | 'freeze' | 'verify-manifest';

/** Runs one controller command and returns its result document. */
export type Transport = (
  verb: Verb,
  args: readonly string[],
  host: HostIdentity,
  options: { readonly timeoutSeconds: number },
) => Effect.Effect<unknown, CloudError>;

const INSTANCE_ID = /^i-[0-9a-f]{8,17}$/;
const VOLUME_ID = /^vol-[0-9a-f]{8,17}$/;

function hostEnvironment(host: HostIdentity): Record<string, string> {
  if (!INSTANCE_ID.test(host.instanceId) || !host.volumeIds.every((v) => VOLUME_ID.test(v))) {
    throw fail('contract-violation', 'Host identity is not a valid instance and volume ID set.');
  }
  return { O11Y_INSTANCE_ID: host.instanceId, O11Y_VOLUME_IDS: host.volumeIds.join(',') };
}

// Statuses after which SSM guarantees the command never ran.
const NOT_DELIVERED = new Set([
  'Undeliverable',
  'DeliveryTimedOut',
  'InvalidPlatform',
  'AccessDenied',
]);
const IN_FLIGHT = new Set(['Pending', 'InProgress', 'Delayed']);

/** SSM Run Command transport (production path, untested against AWS). */
export function ssmTransport(): Transport {
  return (verb, args, host, options) => {
    const attempt = Effect.gen(function* () {
      const env = yield* Effect.try({
        try: () => hostEnvironment(host),
        catch: (e) => e as CloudError,
      });
      const assignments = Object.entries(env).map(([k, v]) => `${k}=${shellQuote(v)}`);
      const command = ['env', ...assignments, SSM_CONTROLLER, verb, ...args.map(shellQuote)].join(
        ' ',
      );
      const sent = yield* aws([
        'ssm',
        'send-command',
        '--instance-ids',
        host.instanceId,
        '--document-name',
        'AWS-RunShellScript',
        '--timeout-seconds',
        '60',
        '--parameters',
        JSON.stringify({
          commands: [command],
          executionTimeout: [String(options.timeoutSeconds)],
        }),
      ]);
      const commandId = (sent['Command'] as { CommandId?: string } | undefined)?.CommandId;
      if (!commandId) return yield* Effect.fail(fail('aws-failed', 'SSM returned no command ID.'));
      const mutation = verb === 'freeze';
      const unknown = (why: string) =>
        mutation
          ? fail('o11y-recovery-required', `SSM command ${commandId} ${why}; outcome unknown.`)
          : fail('aws-failed', `SSM command ${commandId} ${why}.`);
      const deadline = Date.now() + (options.timeoutSeconds + 120) * 1000;
      while (Date.now() < deadline) {
        yield* Effect.sleep(`${pollMs()} millis`);
        const invocation = yield* Effect.orElseSucceed(
          aws([
            'ssm',
            'get-command-invocation',
            '--command-id',
            commandId,
            '--instance-id',
            host.instanceId,
          ]),
          () => ({}) as Record<string, unknown>,
        );
        const status = String(invocation['Status'] ?? '');
        if (status === '' || IN_FLIGHT.has(status)) continue;
        if (status === 'Success' || status === 'Failed') {
          return yield* Effect.try({
            try: () =>
              interpretControllerResult(
                Number(invocation['ResponseCode']),
                String(invocation['StandardOutputContent'] ?? ''),
                String(invocation['StandardErrorContent'] ?? ''),
              ),
            catch: (e) => e as CloudError,
          });
        }
        if (NOT_DELIVERED.has(status))
          return yield* Effect.fail(
            fail('o11y-failed', `SSM did not deliver the command (${status}).`),
          );
        return yield* Effect.fail(unknown(`ended as ${status}`));
      }
      return yield* Effect.fail(unknown('did not finish in time'));
    });
    // Only read-only verbs are re-sent, and only after a transport error.
    return RETRYABLE_O11Y_COMMANDS.has(verb)
      ? attempt.pipe(
          Effect.catchIf(
            (e: CloudError) => e.code === 'aws-failed',
            () => Effect.flatMap(Effect.sleep('2 seconds'), () => attempt),
          ),
        )
      : attempt;
  };
}

/**
 * Runs the controller on this machine. For offline tests against the real
 * FK-003C controller and for its local development stack only: it is selected
 * by `FORUMKIT_O11Y_TRANSPORT=local` and refused outside Development.
 */
export function localTransport(controllerPath: string): Transport {
  return (verb, args, host) =>
    Effect.gen(function* () {
      const env = yield* Effect.try({
        try: () => hostEnvironment(host),
        catch: (e) => e as CloudError,
      });
      const result = yield* exec([controllerPath, verb, ...args], {
        env,
        errorCode: 'o11y-failed',
      });
      return yield* Effect.try({
        try: () => interpretControllerResult(result.code, result.stdout, result.stderr),
        catch: (e) => e as CloudError,
      });
    });
}

function chooseTransport(config: EnvironmentConfig): Transport {
  if (Bun.env['FORUMKIT_O11Y_TRANSPORT'] === 'local') {
    if (config.environment !== 'dev') {
      throw fail('config', 'The local observability transport is only allowed for Development.');
    }
    return localTransport(
      Bun.env['FORUMKIT_O11Y_CONTROLLER'] ?? `${repositoryRoot}/scripts/o11y/controller`,
    );
  }
  return ssmTransport();
}

interface InstanceView {
  readonly id: string;
  readonly state: string;
  readonly launchTime: string | null;
}

function bucketName(config: EnvironmentConfig, name: string) {
  return `forumkit-${config.environment}-o11y-${name}-${config.accountId}`;
}

function readManifest(
  config: EnvironmentConfig,
  key: string,
  versionId?: string,
): Effect.Effect<ParsedManifest | null, CloudError> {
  return Effect.gen(function* () {
    // Download to an owner-only file; never parse `get-object` stdout.
    const dir = yield* privateTempDir('forumkit-manifest');
    const file = `${dir}/manifest.json`;
    const result = yield* exec([
      awsBin(),
      's3api',
      'get-object',
      '--region',
      REGION,
      '--bucket',
      bucketName(config, 'backups'),
      '--key',
      key,
      ...(versionId ? ['--version-id', versionId] : []),
      file,
    ]);
    try {
      if (result.code !== 0)
        return yield* Effect.fail(fail('aws-failed', safeError(result.stderr)));
      const body = yield* Effect.tryPromise({
        try: () => Bun.file(file).text(),
        catch: () => fail('aws-failed', 'Could not read the downloaded manifest.'),
      });
      return parseManifestForCloud(body, config.environment);
    } finally {
      Bun.spawnSync(['rm', '-rf', dir]);
    }
  });
}

function toPort(m: ParsedManifest): O11yManifest {
  return {
    id: m.id,
    operationId: m.operationId,
    instanceId: m.instanceId,
    volumeIds: m.volumeIds,
    complete: m.complete,
    verified: m.verified,
  };
}

function inProgressFrom(document: unknown): O11yObservation['inProgressFreeze'] {
  const value = (document as { inProgressFreeze?: unknown } | null)?.inProgressFreeze;
  if (value === null || value === undefined) return null;
  const v = value as { operationId?: unknown; parentOperationId?: unknown };
  if (
    typeof v.operationId !== 'string' ||
    !(v.parentOperationId === null || typeof v.parentOperationId === 'string')
  ) {
    throw fail('contract-violation', 'The controller reported a malformed inProgressFreeze.');
  }
  return { operationId: v.operationId, parentOperationId: v.parentOperationId };
}

export function o11yController(
  config: EnvironmentConfig,
  transport?: Transport,
): Effect.Effect<O11yController, CloudError> {
  return Effect.try({
    try: () => transport ?? chooseTransport(config),
    catch: (e) => e as CloudError,
  }).pipe(Effect.map((t) => buildController(config, t)));
}

function buildController(config: EnvironmentConfig, transport: Transport): O11yController {
  const env = config.environment;
  const manifests = new Map<string, ParsedManifest>();

  const describe = Effect.gen(function* () {
    const described = yield* aws([
      'ec2',
      'describe-instances',
      '--filters',
      `Name=tag:Name,Values=forumkit-${env}-o11y-host`,
      'Name=instance-state-name,Values=pending,running,stopping,stopped',
    ]);
    const instance = (
      described['Reservations'] as
        | { Instances: { InstanceId: string; State: { Name: string }; LaunchTime?: string }[] }[]
        | undefined
    )?.flatMap((r) => r.Instances)[0];
    const view: InstanceView | null = instance
      ? {
          id: instance.InstanceId,
          state: instance.State.Name,
          launchTime: instance.LaunchTime ?? null,
        }
      : null;
    const volumes = yield* aws([
      'ec2',
      'describe-volumes',
      '--filters',
      `Name=tag:Name,Values=forumkit-${env}-o11y-data`,
    ]);
    const volume = (
      volumes['Volumes'] as
        | {
            VolumeId: string;
            Tags?: { Key: string; Value: string }[];
            Attachments?: { AttachTime?: string }[];
          }[]
        | undefined
    )?.[0];
    return { instance: view, volume };
  });

  const hostOf = (
    instance: InstanceView,
    volume: { VolumeId: string } | undefined,
  ): HostIdentity => ({
    instanceId: instance.id,
    volumeIds: volume ? [volume.VolumeId] : [],
  });

  const inspect: O11yController['inspect'] = () =>
    Effect.gen(function* () {
      const { instance, volume } = yield* describe;
      let telemetryObjects = 0;
      for (const name of ['loki', 'tempo']) {
        const listed = yield* aws([
          's3api',
          'list-object-versions',
          '--bucket',
          bucketName(config, name),
          '--max-items',
          '1',
        ]);
        telemetryObjects +=
          ((listed['Versions'] as unknown[] | undefined)?.length ?? 0) +
          ((listed['DeleteMarkers'] as unknown[] | undefined)?.length ?? 0);
      }
      const listed = yield* aws([
        's3api',
        'list-objects-v2',
        '--bucket',
        bucketName(config, 'backups'),
        '--prefix',
        manifestPrefix(env),
      ]);
      const keys = (
        (listed['Contents'] as { Key: string; LastModified: string }[] | undefined) ?? []
      )
        .sort((a, b) => a.LastModified.localeCompare(b.LastModified))
        .slice(-MAX_MANIFESTS);
      const parsed: ParsedManifest[] = [];
      for (const { Key } of keys) {
        const m = yield* readManifest(config, Key);
        // An unreadable object still counts as data: it blocks the no-data skip.
        const entry = m ?? {
          id: Key,
          operationId: '',
          instanceId: '',
          volumeIds: [],
          complete: false,
          verified: false,
          assets: [],
          completedAt: '',
        };
        manifests.set(entry.id, entry);
        parsed.push(entry);
      }
      const latest = [...parsed].reverse().find((m) => m.complete && m.verified);

      // Only a running host can know about an unfinished freeze. If the controller is not available,
      // a running host is still frozen through `freeze`, which then fails closed.
      let inProgressFreeze: O11yObservation['inProgressFreeze'] = null;
      if (instance?.state === 'running') {
        const document = yield* transport(
          'inspect',
          ['--env', env, '--json'],
          hostOf(instance, volume),
          {
            timeoutSeconds: READ_TIMEOUT_SECONDS,
          },
        ).pipe(
          Effect.catchIf(
            (e) => e.code === 'o11y-unavailable',
            () => Effect.succeed(null),
          ),
        );
        inProgressFreeze = yield* Effect.try({
          try: () => inProgressFrom(document),
          catch: (e) => e as CloudError,
        });
      }
      const stateTag = volume?.Tags?.find((t) => t.Key === 'ForumKitO11yState')?.Value;
      const observation: O11yObservation = {
        host: !instance
          ? 'absent'
          : instance.state === 'running' || instance.state === 'pending'
            ? 'running'
            : 'stopped',
        instanceId: instance?.id ?? null,
        volumeIds: volume ? [volume.VolumeId] : [],
        dataVolumeState:
          stateTag === 'empty' ? 'empty' : stateTag === 'initialized' ? 'initialized' : 'unknown',
        telemetryObjects,
        manifests: parsed.map(toPort),
        inProgressFreeze,
        startedSinceLatestManifest: latest
          ? changedSince(
              latest.completedAt,
              instance?.launchTime ?? null,
              (volume?.Attachments ?? []).map((a) => a.AttachTime ?? ''),
            )
          : true,
      };
      return observation;
    });

  const freeze: O11yController['freeze'] = (_environment, owner) =>
    Effect.gen(function* () {
      const { instance, volume } = yield* describe;
      if (instance?.state !== 'running')
        return yield* Effect.fail(fail('o11y-rejected', 'The observability host is not running.'));
      const host = hostOf(instance, volume);
      const document = (yield* transport('freeze', controllerFreezeArgs(env, owner), host, {
        timeoutSeconds: FREEZE_TIMEOUT_SECONDS,
      })) as { id?: unknown } | null;
      if (!document || typeof document.id !== 'string' || document.id === '')
        return yield* Effect.fail(
          fail('contract-violation', 'The freeze result has no manifest ID.'),
        );
      // Cloud trusts the archive, not the controller's own statement: read the manifest back and
      // require it to describe this host.
      const manifest = yield* readManifest(config, manifestKey(env, document.id));
      if (!manifest || manifest.id !== document.id || !manifest.complete || !manifest.verified)
        return yield* Effect.fail(
          fail(
            'o11y-failed',
            'The freeze manifest could not be read back as complete and verified.',
          ),
        );
      const attached = [...host.volumeIds].sort();
      const recorded = [...manifest.volumeIds].sort();
      if (
        manifest.instanceId !== host.instanceId ||
        attached.length !== recorded.length ||
        !attached.every((v, i) => v === recorded[i])
      )
        return yield* Effect.fail(
          fail('o11y-failed', 'The freeze manifest does not describe the running host and volume.'),
        );
      manifests.set(manifest.id, manifest);
      return toPort(manifest);
    });

  const verifyManifest: O11yController['verifyManifest'] = (_environment, manifest) =>
    Effect.gen(function* () {
      let parsed = manifests.get(manifest.id) ?? null;
      if (!parsed) {
        parsed = yield* readManifest(config, manifestKey(env, manifest.id));
        if (parsed) manifests.set(parsed.id, parsed);
      }
      if (!parsed?.verified || !parsed.complete) return false;
      const heads = new Map<string, { versionId: string; size: number } | null>();
      for (const asset of parsed.assets) {
        const head = yield* Effect.orElseSucceed(
          aws([
            's3api',
            'head-object',
            '--bucket',
            bucketName(config, 'backups'),
            '--key',
            asset.key,
            '--version-id',
            asset.version_id,
          ]),
          () => null,
        );
        heads.set(
          `${asset.key}#${asset.version_id}`,
          head
            ? { versionId: String(head['VersionId']), size: Number(head['ContentLength']) }
            : null,
        );
      }
      if (!assetsIntact(parsed, heads)) return false;

      // Byte-level verification (download and re-hash) is FK-003C's `verify-manifest`. It needs the
      // controller on a machine with archive access, so it runs when the host is still running (right after
      // a freeze). Adopting a stopped host's manifest has only the checks above until that step exists.
      const { instance, volume } = yield* describe;
      if (instance?.state === 'running') {
        const document = (yield* transport(
          'verify-manifest',
          ['--env', env, '--manifest-id', manifest.id, '--json'],
          hostOf(instance, volume),
          { timeoutSeconds: READ_TIMEOUT_SECONDS },
        )) as { verified?: unknown } | null;
        return document?.verified === true;
      }
      return true;
    });

  return { inspect, freeze, verifyManifest };
}
