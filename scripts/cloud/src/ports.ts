import type { Effect } from 'effect';
import type { CloudError, Environment, HostState, Mode, OwnerHandle, Root } from './types';

/**
 * Narrow interfaces to the outside world. Production adapters call the AWS
 * CLI and OpenTofu; tests use in-memory fakes, so no test needs credentials.
 */

export interface StoredObject {
  readonly body: string;
  readonly etag: string;
}

export type WriteCondition = { readonly ifNoneMatch: '*' } | { readonly ifMatch: string };

/** Versioned, KMS-encrypted bootstrap bucket with S3 conditional writes. */
export interface ObjectStore {
  get(key: string): Effect.Effect<StoredObject | null, CloudError>;
  /** Fails with code `precondition-failed` when the condition does not hold. */
  put(key: string, body: string, condition: WriteCondition): Effect.Effect<string, CloudError>;
  list(prefix: string): Effect.Effect<readonly string[], CloudError>;
  /** Upload a local file (for example a saved plan) without reading it into logs. */
  putFile(key: string, path: string, condition: WriteCondition): Effect.Effect<string, CloudError>;
  /** Download to a local path; returns false when the key does not exist. */
  getFile(key: string, path: string): Effect.Effect<boolean, CloudError>;
}

export interface CallerIdentity {
  readonly account: string;
  readonly arn: string;
}

export interface PlanResult {
  readonly hasChanges: boolean;
  /** Absolute path to the saved binary plan (outside the repository). */
  readonly planFile: string;
  /** `tofu show -json` of the plan. Kept in memory; never logged. */
  readonly planJson: unknown;
  readonly stateSerial: number;
  readonly stateLineage: string;
}

export interface Tofu {
  plan(
    root: Root,
    variables: Record<string, unknown>,
    options: { readonly destroy?: boolean },
  ): Effect.Effect<PlanResult, CloudError>;
  /** Applies exactly this saved plan file. */
  apply(root: Root, planFile: string): Effect.Effect<void, CloudError>;
  fileDigest(planFile: string): Effect.Effect<string, CloudError>;
  currentState(root: Root): Effect.Effect<{ serial: number; lineage: string }, CloudError>;
}

export interface Inventory {
  readonly instances: readonly {
    id: string;
    state: string;
    role: 'app' | 'o11y' | 'other';
    lifecycle: string;
  }[];
  readonly autoScalingGroups: readonly { name: string; desired: number; max: number }[];
  readonly services: readonly {
    name: string;
    desired: number;
    running: number;
    healthy: boolean;
  }[];
  readonly loadBalancers: readonly string[];
  readonly natGateways: readonly string[];
  readonly elasticIps: readonly string[];
  readonly interfaceEndpoints: readonly string[];
  readonly database: {
    readonly status: string;
    readonly minCapacity: number;
    readonly maxCapacity: number;
    readonly instances: number;
    readonly engineVersion: string;
  } | null;
  readonly volumes: readonly { id: string; sizeGb: number; state: string }[];
  readonly snapshots: number;
  readonly buckets: readonly string[];
  readonly queues: readonly { name: string; visible: number; inFlight: number }[];
  readonly secrets: number;
  readonly kmsKeys: number;
  readonly ecrRepositories: number;
  readonly logGroups: number;
  readonly publicIpv4: number;
}

export interface AwsRead {
  callerIdentity(): Effect.Effect<CallerIdentity, CloudError>;
  inventory(environment: Environment): Effect.Effect<Inventory, CloudError>;
  /** True when DescribeDBEngineVersions reports a 0 ACU minimum for the version. */
  auroraSupportsZeroCapacity(engineVersion: string): Effect.Effect<boolean, CloudError>;
}

export interface O11yManifest {
  readonly id: string;
  readonly operationId: string;
  readonly instanceId: string;
  readonly volumeIds: readonly string[];
  readonly complete: boolean;
  readonly verified: boolean;
}

export interface O11yObservation {
  readonly host: HostState;
  readonly instanceId: string | null;
  readonly volumeIds: readonly string[];
  /** ForumKitO11yState tag on the persistent data volume. */
  readonly dataVolumeState: 'empty' | 'initialized' | 'unknown';
  /** Object versions currently in the Loki and Tempo buckets. */
  readonly telemetryObjects: number;
  readonly manifests: readonly O11yManifest[];
  /** Freeze operation recorded by FK-003C that has not completed. */
  readonly inProgressFreeze: {
    readonly operationId: string;
    readonly parentOperationId: string | null;
  } | null;
  /** True when audit history shows a start or volume reattachment after the latest manifest. */
  readonly startedSinceLatestManifest: boolean;
}

/** Interface to FK-003C. FK-003A never implements monitoring software. */
export interface O11yController {
  inspect(environment: Environment): Effect.Effect<O11yObservation, CloudError>;
  /** Nested freeze. Validates but never acquires or releases the Cloud lock. */
  freeze(environment: Environment, owner: OwnerHandle): Effect.Effect<O11yManifest, CloudError>;
  verifyManifest(
    environment: Environment,
    manifest: O11yManifest,
  ): Effect.Effect<boolean, CloudError>;
}

export interface ApprovalRequest {
  readonly environment: Environment;
  readonly operationId: string;
  readonly digest: string;
  readonly root: Root;
  readonly stage: string;
}

export interface Approvals {
  /** Succeeds only when this exact digest is approved for this operation. */
  check(request: ApprovalRequest): Effect.Effect<void, CloudError>;
}

export interface SourceInfo {
  readonly commit: string;
  readonly clean: boolean;
}

export interface Clock {
  now(): Date;
  sleep(milliseconds: number): Effect.Effect<void>;
}

export interface Logger {
  info(message: string): void;
}

export type { Mode };
