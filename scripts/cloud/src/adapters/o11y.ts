import { Effect } from 'effect';
import type { EnvironmentConfig } from '../config';
import {
  assetsIntact,
  changedSince,
  interpretO11yResult,
  manifestPrefix,
  nestedFreezeArgs,
  type ParsedManifest,
  parseManifestForCloud,
} from '../contract';
import type { O11yController, O11yManifest, O11yObservation } from '../ports';
import { type CloudError, fail, type OwnerHandle, REGION } from '../types';
import { exec, safeError } from './process';

/**
 * FK-003C adapter for lifecycle contract v1 (docs/lifecycle-contract.md).
 *
 * - Inspection is done by Cloud with read-only AWS calls, so it works when
 *   the host is stopped or absent. Manifests are read from the archive
 *   (backups) bucket and checked with parseManifestForCloud.
 * - `status` and nested `freeze` run on the host through SSM Run Command
 *   (`/usr/local/bin/forumkit-o11y <env> <command> ...`). The exit code and
 *   the final stdout envelope must agree; otherwise Cloud fails closed.
 * - A command whose outcome is unknown (SSM delivery failure, timeout,
 *   cancellation) is reported as recovery-required: Cloud does not roll
 *   back or retry a mutation it cannot see the result of.
 *
 * Not yet exercised against AWS.
 */

const AWS = Bun.env['FORUMKIT_AWS_BIN'] ?? 'aws';
const HOST_COMMAND = '/usr/local/bin/forumkit-o11y';
const FREEZE_TIMEOUT_SECONDS = 3600;
const STATUS_TIMEOUT_SECONDS = 120;
const POLL_MS = 5000;
const MAX_MANIFESTS = 20;

function aws(args: readonly string[]) {
  return Effect.gen(function* () {
    const result = yield* exec([AWS, ...args, '--region', REGION, '--output', 'json']);
    if (result.code !== 0) return yield* Effect.fail(fail('aws-failed', safeError(result.stderr)));
    return JSON.parse(result.stdout || '{}') as Record<string, unknown>;
  });
}

const shellQuote = (s: string) => `'${s.replaceAll("'", `'"'"'`)}'`;

/** Runs one FK-003C command on the host and interprets the contract result. */
function onHost(
  instanceId: string,
  argv: readonly string[],
  timeoutSeconds: number,
  retryable: boolean,
): Effect.Effect<unknown, CloudError> {
  const attempt = Effect.gen(function* () {
    const sent = yield* aws([
      'ssm',
      'send-command',
      '--instance-ids',
      instanceId,
      '--document-name',
      'AWS-RunShellScript',
      '--timeout-seconds',
      '60',
      '--parameters',
      JSON.stringify({
        commands: [[HOST_COMMAND, ...argv].map(shellQuote).join(' ')],
        executionTimeout: [String(timeoutSeconds)],
      }),
    ]);
    const commandId = (sent['Command'] as { CommandId?: string } | undefined)?.CommandId;
    if (!commandId) return yield* Effect.fail(fail('aws-failed', 'SSM returned no command ID.'));
    const deadline = Date.now() + (timeoutSeconds + 120) * 1000;
    while (Date.now() < deadline) {
      yield* Effect.sleep(`${POLL_MS} millis`);
      const invocation = yield* Effect.orElseSucceed(
        aws([
          'ssm',
          'get-command-invocation',
          '--command-id',
          commandId,
          '--instance-id',
          instanceId,
        ]),
        () => ({}) as Record<string, unknown>,
      );
      const status = invocation['Status'];
      if (status === 'Pending' || status === 'InProgress' || status === 'Delayed' || !status)
        continue;
      if (status === 'Success' || status === 'Failed') {
        const code = Number(invocation['ResponseCode']);
        const stdout = String(invocation['StandardOutputContent'] ?? '');
        return yield* Effect.try({
          try: () => interpretO11yResult(code, stdout),
          catch: (e) => e as CloudError,
        });
      }
      return yield* Effect.fail(
        fail(
          'o11y-recovery-required',
          `SSM command ${commandId} ended as ${String(status)}; outcome unknown.`,
        ),
      );
    }
    return yield* Effect.fail(
      fail(
        'o11y-recovery-required',
        `SSM command ${commandId} did not finish in time; outcome unknown.`,
      ),
    );
  });
  // Only read-only commands are retried, and only on transport errors.
  return retryable
    ? attempt.pipe(
        Effect.catchIf(
          (e: CloudError) => e.code === 'aws-failed',
          () => Effect.flatMap(Effect.sleep('2 seconds'), () => attempt),
        ),
      )
    : attempt;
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
    const result = yield* exec([
      AWS,
      's3api',
      'get-object',
      '--region',
      REGION,
      '--bucket',
      bucketName(config, 'backups'),
      '--key',
      key,
      ...(versionId ? ['--version-id', versionId] : []),
      '/dev/stdout',
    ]);
    if (result.code !== 0) return yield* Effect.fail(fail('aws-failed', safeError(result.stderr)));
    // get-object writes the body to /dev/stdout followed by its JSON metadata.
    const body = result.stdout.slice(0, result.stdout.lastIndexOf('\n{'));
    return parseManifestForCloud(body, config.environment);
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

export function o11yController(config: EnvironmentConfig): Effect.Effect<O11yController, never> {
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
      let inProgressFreeze: O11yObservation['inProgressFreeze'] = null;
      if (instance?.state === 'running') {
        const status = (yield* onHost(
          instance.id,
          [env, 'status'],
          STATUS_TIMEOUT_SECONDS,
          true,
        )) as {
          in_progress_operation?: string | null;
        };
        if (status.in_progress_operation)
          inProgressFreeze = { operationId: status.in_progress_operation, parentOperationId: null };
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

  const freeze = (_environment: unknown, owner: OwnerHandle) =>
    Effect.gen(function* () {
      const { instance } = yield* describe;
      if (instance?.state !== 'running')
        return yield* Effect.fail(fail('o11y-rejected', 'The observability host is not running.'));
      const result = (yield* onHost(
        instance.id,
        nestedFreezeArgs(
          env,
          `${owner.operation_id}-o11y-freeze`,
          owner,
          `cloud:${owner.operation_id}:g${owner.fencing_generation}`,
        ),
        FREEZE_TIMEOUT_SECONDS,
        false,
      )) as {
        backup_id?: string;
        manifest_key?: string;
        manifest_version_id?: string;
        manifest_sha256?: string;
      };
      if (!result.manifest_key || !result.manifest_version_id || !result.manifest_sha256)
        return yield* Effect.fail(
          fail('contract-violation', 'The freeze result is missing its manifest reference.'),
        );
      const manifest = yield* readManifest(config, result.manifest_key, result.manifest_version_id);
      if (!manifest || manifest.id !== result.backup_id)
        return yield* Effect.fail(
          fail('o11y-failed', 'The freeze manifest could not be read back.'),
        );
      manifests.set(manifest.id, manifest);
      return toPort(manifest);
    });

  const verifyManifest = (_environment: unknown, manifest: O11yManifest) =>
    Effect.gen(function* () {
      const parsed = manifests.get(manifest.id);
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
      return assetsIntact(parsed, heads);
    });

  return Effect.succeed({ inspect, freeze, verifyManifest });
}
