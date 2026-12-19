import { Effect } from 'effect';
import type { EnvironmentConfig } from '../config';
import type { AwsRead, Inventory, ObjectStore, StoredObject, WriteCondition } from '../ports';
import { type CloudError, type Environment, fail, REGION } from '../types';
import { exec, privateTempDir, safeError } from './process';

/**
 * AWS CLI adapters. Validated offline only through unit tests of the
 * controller with fakes; these command lines have not been run against AWS
 * in this milestone. Every call pins --region eu-central-1.
 */

const AWS = Bun.env['FORUMKIT_AWS_BIN'] ?? 'aws';

function aws(args: readonly string[]) {
  return exec([AWS, ...args, '--region', REGION, '--output', 'json']);
}

function awsJson<T>(args: readonly string[]): Effect.Effect<T, CloudError> {
  return Effect.gen(function* () {
    const result = yield* aws(args);
    if (result.code !== 0) {
      return yield* Effect.fail(
        fail('aws-failed', `aws ${args[0]} ${args[1]}: ${safeError(result.stderr)}`),
      );
    }
    return (result.stdout.trim() ? JSON.parse(result.stdout) : {}) as T;
  });
}

function isMissing(stderr: string) {
  return /NoSuchKey|Not Found|\(404\)/.test(stderr);
}

function isPrecondition(stderr: string) {
  return /PreconditionFailed|\(412\)|ConditionalRequestConflict|\(409\)/.test(stderr);
}

export function s3Store(config: EnvironmentConfig): ObjectStore {
  const bucket = config.stateBucket;
  const conditionArgs = (condition: WriteCondition) =>
    'ifNoneMatch' in condition ? ['--if-none-match', '*'] : ['--if-match', condition.ifMatch];
  const encryption = [
    '--server-side-encryption',
    'aws:kms',
    '--ssekms-key-id',
    config.stateKmsKeyArn,
  ];

  const putPath = (key: string, path: string, condition: WriteCondition) =>
    Effect.gen(function* () {
      const result = yield* aws([
        's3api',
        'put-object',
        '--bucket',
        bucket,
        '--key',
        key,
        '--body',
        path,
        ...encryption,
        ...conditionArgs(condition),
      ]);
      if (result.code !== 0) {
        if (isPrecondition(result.stderr))
          return yield* Effect.fail(fail('precondition-failed', `${key} changed`));
        return yield* Effect.fail(fail('aws-failed', `put ${key}: ${safeError(result.stderr)}`));
      }
      return (JSON.parse(result.stdout) as { ETag: string }).ETag;
    });

  const getPath = (key: string, path: string) =>
    Effect.gen(function* () {
      const result = yield* aws(['s3api', 'get-object', '--bucket', bucket, '--key', key, path]);
      if (result.code !== 0) {
        if (isMissing(result.stderr)) return null;
        return yield* Effect.fail(fail('aws-failed', `get ${key}: ${safeError(result.stderr)}`));
      }
      return (JSON.parse(result.stdout) as { ETag: string }).ETag;
    });

  return {
    get: (key) =>
      Effect.gen(function* () {
        const dir = yield* privateTempDir('forumkit-s3');
        const path = `${dir}/object`;
        const etag = yield* getPath(key, path);
        if (etag === null) return null;
        const body = yield* Effect.promise(() => Bun.file(path).text());
        yield* Effect.promise(() => Bun.$`rm -rf ${dir}`.quiet());
        return { body, etag } satisfies StoredObject;
      }),
    put: (key, body, condition) =>
      Effect.gen(function* () {
        const dir = yield* privateTempDir('forumkit-s3');
        const path = `${dir}/object`;
        yield* Effect.promise(() => Bun.write(path, body));
        const etag = yield* putPath(key, path, condition).pipe(
          Effect.ensuring(Effect.promise(() => Bun.$`rm -rf ${dir}`.quiet())),
        );
        return etag;
      }),
    list: (prefix) =>
      Effect.gen(function* () {
        const out = yield* awsJson<{ Contents?: { Key: string }[] }>([
          's3api',
          'list-objects-v2',
          '--bucket',
          bucket,
          '--prefix',
          prefix,
        ]);
        return (out.Contents ?? []).map((c) => c.Key);
      }),
    putFile: putPath,
    getFile: (key, path) => Effect.map(getPath(key, path), (etag) => etag !== null),
  };
}

interface Tag {
  Key: string;
  Value: string;
}

export function awsRead(config: EnvironmentConfig): AwsRead {
  const env = config.environment;
  const tagFilters = ['Name=tag:Project,Values=forumkit', `Name=tag:Environment,Values=${env}`];
  return {
    callerIdentity: () =>
      Effect.map(
        awsJson<{ Account: string; Arn: string }>(['sts', 'get-caller-identity']),
        (r) => ({
          account: r.Account,
          arn: r.Arn,
        }),
      ),

    auroraSupportsZeroCapacity: (engineVersion) =>
      Effect.map(
        awsJson<{
          DBEngineVersions?: { ServerlessV2FeaturesSupport?: { MinCapacity?: number } }[];
        }>([
          'rds',
          'describe-db-engine-versions',
          '--engine',
          'aurora-postgresql',
          '--engine-version',
          engineVersion,
        ]),
        (r) =>
          (r.DBEngineVersions ?? []).some((v) => v.ServerlessV2FeaturesSupport?.MinCapacity === 0),
      ),

    inventory: (environment: Environment) =>
      Effect.gen(function* () {
        if (environment !== env)
          return yield* Effect.fail(fail('wrong-account', 'Inventory environment mismatch.'));
        const instances = yield* awsJson<{
          Reservations?: {
            Instances: {
              InstanceId: string;
              State: { Name: string };
              PublicIpAddress?: string;
              Tags?: Tag[];
            }[];
          }[];
        }>([
          'ec2',
          'describe-instances',
          '--filters',
          ...tagFilters,
          'Name=instance-state-name,Values=pending,running,stopping,stopped',
        ]);
        const flat = (instances.Reservations ?? []).flatMap((r) => r.Instances);
        const tag = (tags: Tag[] | undefined, key: string) =>
          tags?.find((t) => t.Key === key)?.Value ?? '';

        const asgs = yield* awsJson<{
          AutoScalingGroups?: {
            AutoScalingGroupName: string;
            DesiredCapacity: number;
            MaxSize: number;
          }[];
        }>([
          'autoscaling',
          'describe-auto-scaling-groups',
          '--filters',
          `Name=tag:Environment,Values=${env}`,
          'Name=tag:Project,Values=forumkit',
        ]);

        const cluster = `forumkit-${env}`;
        const serviceArns = yield* Effect.result(
          awsJson<{ serviceArns?: string[] }>(['ecs', 'list-services', '--cluster', cluster]),
        );
        const arns = serviceArns._tag === 'Success' ? (serviceArns.success.serviceArns ?? []) : [];
        const services =
          arns.length === 0
            ? {
                services: [] as {
                  serviceName: string;
                  desiredCount: number;
                  runningCount: number;
                  deployments?: { rolloutState?: string }[];
                }[],
              }
            : yield* awsJson<{
                services: {
                  serviceName: string;
                  desiredCount: number;
                  runningCount: number;
                  deployments?: { rolloutState?: string }[];
                }[];
              }>(['ecs', 'describe-services', '--cluster', cluster, '--services', ...arns]);

        const lbs = yield* awsJson<{
          LoadBalancers?: { LoadBalancerArn: string; LoadBalancerName: string }[];
        }>(['elbv2', 'describe-load-balancers']);
        const nats = yield* awsJson<{ NatGateways?: { NatGatewayId: string }[] }>([
          'ec2',
          'describe-nat-gateways',
          '--filter',
          ...tagFilters,
          'Name=state,Values=pending,available',
        ]);
        const eips = yield* awsJson<{ Addresses?: { AllocationId: string }[] }>([
          'ec2',
          'describe-addresses',
          '--filters',
          ...tagFilters,
        ]);
        const endpoints = yield* awsJson<{ VpcEndpoints?: { VpcEndpointId: string }[] }>([
          'ec2',
          'describe-vpc-endpoints',
          '--filters',
          ...tagFilters,
          'Name=vpc-endpoint-type,Values=Interface',
        ]);
        const clusters = yield* Effect.result(
          awsJson<{
            DBClusters?: {
              Status: string;
              EngineVersion: string;
              DBClusterMembers?: unknown[];
              ServerlessV2ScalingConfiguration?: { MinCapacity: number; MaxCapacity: number };
            }[];
          }>(['rds', 'describe-db-clusters', '--db-cluster-identifier', `forumkit-${env}`]),
        );
        const db = clusters._tag === 'Success' ? clusters.success.DBClusters?.[0] : undefined;
        const volumes = yield* awsJson<{
          Volumes?: { VolumeId: string; Size: number; State: string }[];
        }>(['ec2', 'describe-volumes', '--filters', ...tagFilters]);
        const snapshots = yield* awsJson<{ Snapshots?: unknown[] }>([
          'ec2',
          'describe-snapshots',
          '--owner-ids',
          'self',
          '--filters',
          ...tagFilters,
        ]);
        const dbSnapshots = yield* awsJson<{ DBClusterSnapshots?: unknown[] }>([
          'rds',
          'describe-db-cluster-snapshots',
          '--db-cluster-identifier',
          `forumkit-${env}`,
        ]).pipe(Effect.orElseSucceed(() => ({ DBClusterSnapshots: [] })));
        const buckets = yield* awsJson<{ Buckets?: { Name: string }[] }>(['s3api', 'list-buckets']);
        const queueUrls = yield* awsJson<{ QueueUrls?: string[] }>([
          'sqs',
          'list-queues',
          '--queue-name-prefix',
          `forumkit-${env}-`,
        ]);
        const queues: { name: string; visible: number; inFlight: number }[] = [];
        for (const url of queueUrls.QueueUrls ?? []) {
          const attrs = yield* awsJson<{ Attributes?: Record<string, string> }>([
            'sqs',
            'get-queue-attributes',
            '--queue-url',
            url,
            '--attribute-names',
            'ApproximateNumberOfMessages',
            'ApproximateNumberOfMessagesNotVisible',
          ]);
          queues.push({
            name: url.split('/').pop() ?? url,
            visible: Number(attrs.Attributes?.['ApproximateNumberOfMessages'] ?? 0),
            inFlight: Number(attrs.Attributes?.['ApproximateNumberOfMessagesNotVisible'] ?? 0),
          });
        }
        const secrets = yield* awsJson<{ SecretList?: unknown[] }>([
          'secretsmanager',
          'list-secrets',
          '--filters',
          `Key=name,Values=forumkit/${env}/`,
        ]);
        const aliases = yield* awsJson<{ Aliases?: { AliasName: string }[] }>([
          'kms',
          'list-aliases',
        ]);
        const repos = yield* awsJson<{ repositories?: { repositoryName: string }[] }>([
          'ecr',
          'describe-repositories',
        ]);
        const logs = yield* awsJson<{ logGroups?: unknown[] }>([
          'logs',
          'describe-log-groups',
          '--log-group-name-prefix',
          `/forumkit/${env}/`,
        ]);

        const inventory: Inventory = {
          instances: flat.map((i) => ({
            id: i.InstanceId,
            state: i.State.Name,
            role: tag(i.Tags, 'Pool')
              ? 'app'
              : tag(i.Tags, 'Name').includes('-o11y-')
                ? 'o11y'
                : 'other',
            lifecycle: tag(i.Tags, 'Lifecycle'),
          })),
          autoScalingGroups: (asgs.AutoScalingGroups ?? []).map((g) => ({
            name: g.AutoScalingGroupName,
            desired: g.DesiredCapacity,
            max: g.MaxSize,
          })),
          services: services.services.map((s) => ({
            name: s.serviceName,
            desired: s.desiredCount,
            running: s.runningCount,
            healthy:
              s.runningCount >= s.desiredCount &&
              (s.deployments ?? []).every((d) => d.rolloutState !== 'FAILED'),
          })),
          loadBalancers: (lbs.LoadBalancers ?? [])
            .filter((l) => l.LoadBalancerName.startsWith(`forumkit-${env}-`))
            .map((l) => l.LoadBalancerArn),
          natGateways: (nats.NatGateways ?? []).map((n) => n.NatGatewayId),
          elasticIps: (eips.Addresses ?? []).map((a) => a.AllocationId),
          interfaceEndpoints: (endpoints.VpcEndpoints ?? []).map((e) => e.VpcEndpointId),
          database: db
            ? {
                status: db.Status,
                minCapacity: db.ServerlessV2ScalingConfiguration?.MinCapacity ?? 0,
                maxCapacity: db.ServerlessV2ScalingConfiguration?.MaxCapacity ?? 0,
                instances: db.DBClusterMembers?.length ?? 0,
                engineVersion: db.EngineVersion,
              }
            : null,
          volumes: (volumes.Volumes ?? []).map((v) => ({
            id: v.VolumeId,
            sizeGb: v.Size,
            state: v.State,
          })),
          snapshots:
            (snapshots.Snapshots ?? []).length + (dbSnapshots.DBClusterSnapshots ?? []).length,
          buckets: (buckets.Buckets ?? [])
            .map((b) => b.Name)
            .filter((n) => n.startsWith(`forumkit-${env}-`)),
          queues,
          secrets: (secrets.SecretList ?? []).length,
          kmsKeys: (aliases.Aliases ?? []).filter((a) =>
            a.AliasName.startsWith(`alias/forumkit-${env}-`),
          ).length,
          ecrRepositories: (repos.repositories ?? []).filter((r) =>
            r.repositoryName.startsWith(`forumkit/${env}/`),
          ).length,
          logGroups: (logs.logGroups ?? []).length,
          // Approximation: instance public IPv4 plus Elastic IPs. ALB and NAT
          // public addresses are reported through their own line items.
          publicIpv4: flat.filter((i) => i.PublicIpAddress && i.State.Name === 'running').length,
        };
        return inventory;
      }),
  };
}
