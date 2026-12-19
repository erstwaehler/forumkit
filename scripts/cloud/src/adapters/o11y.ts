import { Effect } from 'effect';
import { type EnvironmentConfig, repositoryRoot } from '../config';
import { unavailableO11y } from '../o11y';
import type { O11yController, O11yManifest, O11yObservation } from '../ports';
import { type CloudError, fail, REGION } from '../types';
import { exec, safeError } from './process';

/**
 * Adapter to the FK-003C observability controller.
 *
 * Contract (proposed for FK-003C, see docs/interfaces.md):
 *   scripts/o11y/controller inspect --env <env> --json
 *   scripts/o11y/controller freeze --env <env> --operation-id <id>
 *       --execution-id <id> --fencing-generation <n> --json
 *   scripts/o11y/controller verify-manifest --env <env> --manifest-id <id> --json
 *
 * Until it exists, inspection falls back to read-only AWS calls and every
 * freeze fails closed. The fallback cannot read FK-003C manifests, so any
 * manifest it finds is treated as unverified, which blocks adoption.
 */

const CONTROLLER = `${repositoryRoot}/scripts/o11y/controller`;
const AWS = Bun.env['FORUMKIT_AWS_BIN'] ?? 'aws';

function controllerJson<T>(args: readonly string[]): Effect.Effect<T, CloudError> {
  return Effect.gen(function* () {
    const result = yield* exec([CONTROLLER, ...args], { errorCode: 'o11y-failed' });
    if (result.code !== 0) return yield* Effect.fail(fail('o11y-failed', safeError(result.stderr)));
    return JSON.parse(result.stdout) as T;
  });
}

function awsCount(args: readonly string[], path: (json: Record<string, unknown>) => number) {
  return Effect.gen(function* () {
    const result = yield* exec([AWS, ...args, '--region', REGION, '--output', 'json']);
    if (result.code !== 0) return yield* Effect.fail(fail('aws-failed', safeError(result.stderr)));
    return path(JSON.parse(result.stdout || '{}') as Record<string, unknown>);
  });
}

function fallbackInspect(config: EnvironmentConfig): O11yController['inspect'] {
  const env = config.environment;
  const buckets = (name: string) => `forumkit-${env}-o11y-${name}-${config.accountId}`;
  return () =>
    Effect.gen(function* () {
      const described = yield* exec([
        AWS,
        'ec2',
        'describe-instances',
        '--region',
        REGION,
        '--output',
        'json',
        '--filters',
        `Name=tag:Name,Values=forumkit-${env}-o11y-host`,
        'Name=instance-state-name,Values=pending,running,stopping,stopped',
      ]);
      if (described.code !== 0)
        return yield* Effect.fail(fail('aws-failed', safeError(described.stderr)));
      const instance = (
        JSON.parse(described.stdout) as {
          Reservations?: {
            Instances: {
              InstanceId: string;
              State: { Name: string };
              BlockDeviceMappings?: { Ebs?: { VolumeId: string } }[];
            }[];
          }[];
        }
      ).Reservations?.flatMap((r) => r.Instances)[0];
      const volumes = yield* exec([
        AWS,
        'ec2',
        'describe-volumes',
        '--region',
        REGION,
        '--output',
        'json',
        '--filters',
        `Name=tag:Name,Values=forumkit-${env}-o11y-data`,
      ]);
      if (volumes.code !== 0)
        return yield* Effect.fail(fail('aws-failed', safeError(volumes.stderr)));
      const volume = (
        JSON.parse(volumes.stdout) as {
          Volumes?: { VolumeId: string; Tags?: { Key: string; Value: string }[] }[];
        }
      ).Volumes?.[0];
      const stateTag = volume?.Tags?.find((t) => t.Key === 'ForumKitO11yState')?.Value;
      let telemetryObjects = 0;
      for (const name of ['loki', 'tempo']) {
        telemetryObjects += yield* awsCount(
          ['s3api', 'list-object-versions', '--bucket', buckets(name), '--max-items', '1'],
          (j) =>
            ((j['Versions'] as unknown[] | undefined)?.length ?? 0) +
            ((j['DeleteMarkers'] as unknown[] | undefined)?.length ?? 0),
        );
      }
      const manifestCount = yield* awsCount(
        [
          's3api',
          'list-objects-v2',
          '--bucket',
          buckets('backups'),
          '--prefix',
          'manifests/',
          '--max-items',
          '1',
        ],
        (j) => (j['Contents'] as unknown[] | undefined)?.length ?? 0,
      );
      const state = instance?.State.Name;
      const observation: O11yObservation = {
        host: !instance
          ? 'absent'
          : state === 'running' || state === 'pending'
            ? 'running'
            : 'stopped',
        instanceId: instance?.InstanceId ?? null,
        volumeIds: volume ? [volume.VolumeId] : [],
        dataVolumeState:
          stateTag === 'empty' ? 'empty' : stateTag === 'initialized' ? 'initialized' : 'unknown',
        telemetryObjects,
        manifests:
          manifestCount > 0
            ? [
                {
                  id: 'unreadable',
                  operationId: '',
                  instanceId: '',
                  volumeIds: [],
                  complete: false,
                  verified: false,
                },
              ]
            : [],
        inProgressFreeze: null,
        startedSinceLatestManifest: true,
      };
      return observation;
    });
}

export function o11yController(config: EnvironmentConfig): Effect.Effect<O11yController, never> {
  return Effect.promise(async () => {
    const present = await Bun.file(CONTROLLER).exists();
    if (!present) return unavailableO11y(fallbackInspect(config));
    const env = config.environment;
    const controller: O11yController = {
      inspect: () => controllerJson<O11yObservation>(['inspect', '--env', env, '--json']),
      freeze: (_environment, owner) =>
        controllerJson<O11yManifest>([
          'freeze',
          '--env',
          env,
          '--operation-id',
          owner.operation_id,
          '--execution-id',
          owner.execution_id,
          '--fencing-generation',
          String(owner.fencing_generation),
          '--json',
        ]),
      verifyManifest: (_environment, manifest) =>
        Effect.map(
          controllerJson<{ verified: boolean }>([
            'verify-manifest',
            '--env',
            env,
            '--manifest-id',
            manifest.id,
            '--json',
          ]),
          (r) => r.verified === true,
        ),
    };
    return controller;
  });
}
