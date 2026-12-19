import { Effect, Result } from 'effect';
import { getControl } from './control';
import { readJournal } from './journal';
import { readLock } from './lock';
import type { AwsRead, Inventory, O11yController, ObjectStore } from './ports';
import { deadInvariant } from './transition';
import type { CloudError, Environment, Mode } from './types';

/**
 * Read-only status. Works while a mutation is in progress and never takes
 * the lock. Desired state (environment-control) and observed state (live AWS
 * inventory) are reported separately and never inferred from each other.
 */

export interface BillableItem {
  readonly resource: string;
  readonly count: number;
  readonly note: string;
}

export interface StatusReport {
  readonly environment: Environment;
  readonly desired: {
    mode: Mode;
    generation: number;
    operation_id: string | null;
    updated_at: string;
  };
  readonly observed: {
    mode: Mode | 'mixed';
    appInstances: number;
    o11yHost: string;
    services: readonly { name: string; desired: number; running: number }[];
    ingress: 'none' | 'traefik' | 'alb';
    deadInvariant: string;
    database: Inventory['database'];
  };
  readonly lock: {
    state: string;
    operation_id: string | null;
    fencing_generation: number;
    heartbeat_at: string | null;
  } | null;
  readonly operation: {
    id: string;
    phase: string;
    outcome: string;
    rollback_pending: boolean;
    failure: string | null;
  } | null;
  readonly drift: readonly string[];
  readonly billable: readonly BillableItem[];
  readonly warnings: readonly string[];
}

export function observedMode(inventory: Inventory): Mode | 'mixed' {
  const app = inventory.instances.filter(
    (i) => i.role === 'app' && ['pending', 'running'].includes(i.state),
  ).length;
  if (app === 0 && inventory.loadBalancers.length === 0) return 'dead';
  if (inventory.loadBalancers.length > 0 && app >= 2) return 'live';
  if (inventory.loadBalancers.length === 0 && app === 1) return 'slim';
  return 'mixed';
}

export function billableItems(inventory: Inventory): BillableItem[] {
  const items: BillableItem[] = [];
  const add = (resource: string, count: number, note: string) => {
    if (count > 0) items.push({ resource, count, note });
  };
  const running = inventory.instances.filter((i) => i.state === 'running');
  const stopped = inventory.instances.filter((i) => i.state === 'stopped');
  add('EC2 instances (running)', running.length, 'compute, root EBS, and any public IPv4 per hour');
  add('EC2 instances (stopped)', stopped.length, 'no compute charge; attached EBS still billed');
  add(
    'Public IPv4 addresses',
    inventory.publicIpv4,
    'billed per address-hour, including Elastic IPs',
  );
  add('Elastic IPs', inventory.elasticIps.length, 'billed while allocated');
  add('NAT gateways', inventory.natGateways.length, 'hourly plus per-GB processing');
  add('Load balancers', inventory.loadBalancers.length, 'hourly plus LCU');
  add('Interface endpoints', inventory.interfaceEndpoints.length, 'per AZ-hour plus per-GB');
  if (inventory.database) {
    add(
      'Aurora cluster',
      1,
      'storage, I/O (standard), backups beyond free retention, and compute unless paused at 0 ACU',
    );
    if (inventory.database.minCapacity > 0) {
      add(
        'Aurora minimum capacity',
        inventory.database.minCapacity,
        'ACUs billed continuously (auto-pause disabled)',
      );
    }
  }
  add('EBS volumes', inventory.volumes.length, 'GB-month whether attached or not');
  add('EBS/RDS snapshots', inventory.snapshots, 'GB-month of changed blocks');
  add('S3 buckets', inventory.buckets.length, 'storage incl. noncurrent versions, requests');
  add('SQS queues', inventory.queues.length, 'requests only (long polling consumers also count)');
  add('Secrets Manager secrets', inventory.secrets, 'per secret-month');
  add('KMS customer keys', inventory.kmsKeys, 'per key-month plus requests');
  add('ECR repositories', inventory.ecrRepositories, 'image storage GB-month');
  add('CloudWatch log groups', inventory.logGroups, 'ingestion and storage');
  return items;
}

export function buildStatus(
  deps: { store: ObjectStore; aws: AwsRead; o11y: O11yController },
  environment: Environment,
): Effect.Effect<StatusReport, CloudError> {
  return Effect.gen(function* () {
    const control = yield* getControl(deps.store, environment);
    const lock = yield* readLock(deps, environment);
    const operationId = lock?.record.operation_id ?? control.record.operation_id;
    const journal = operationId ? yield* readJournal(deps.store, environment, operationId) : null;
    const inventory = yield* deps.aws.inventory(environment);
    const o11y = yield* Effect.result(deps.o11y.inspect(environment));
    const warnings: string[] = [];
    if (Result.isFailure(o11y))
      warnings.push(`observability state unavailable: ${o11y.failure.code}`);

    const observed = observedMode(inventory);
    const desired = control.record.desired_mode;
    const drift: string[] = [];
    const invariant = deadInvariant(inventory);
    if (desired === 'dead' && invariant !== null) drift.push(`desired dead but ${invariant}`);
    if (observed !== desired) drift.push(`desired ${desired}, observed ${observed}`);
    if (lock?.record.state === 'held')
      warnings.push('a mutation is in progress or was interrupted');
    if (journal?.journal.outcome === 'recovery_required')
      warnings.push('recovery required: run cloud-recover');
    if (inventory.database && inventory.database.minCapacity === 0 && desired !== 'live') {
      warnings.push('Aurora may pause at 0 ACU only while no client holds a connection');
    }

    const ingress =
      inventory.loadBalancers.length > 0
        ? 'alb'
        : inventory.publicIpv4 > 0 && observed === 'slim'
          ? 'traefik'
          : 'none';

    return {
      environment,
      desired: {
        mode: desired,
        generation: control.record.generation,
        operation_id: control.record.operation_id,
        updated_at: control.record.updated_at,
      },
      observed: {
        mode: observed,
        appInstances: inventory.instances.filter((i) => i.role === 'app' && i.state === 'running')
          .length,
        o11yHost: Result.isSuccess(o11y) ? o11y.success.host : 'unknown',
        services: inventory.services.map((s) => ({
          name: s.name,
          desired: s.desired,
          running: s.running,
        })),
        ingress,
        deadInvariant: invariant ?? 'holds',
        database: inventory.database,
      },
      lock: lock
        ? {
            state: lock.record.state,
            operation_id: lock.record.operation_id,
            fencing_generation: lock.record.fencing_generation,
            heartbeat_at: lock.record.heartbeat_at,
          }
        : null,
      operation: journal
        ? {
            id: journal.journal.operation_id,
            phase: journal.journal.phase,
            outcome: journal.journal.outcome,
            rollback_pending: journal.journal.rollback_pending,
            failure: journal.journal.failure
              ? `${journal.journal.failure.code} at ${journal.journal.failure.phase}`
              : null,
          }
        : null,
      drift,
      billable: billableItems(inventory),
      warnings,
    };
  });
}

export function formatStatus(report: StatusReport): string {
  const lines = [
    `Environment     ${report.environment}`,
    `Desired mode    ${report.desired.mode} (generation ${report.desired.generation}${report.desired.operation_id ? `, operation ${report.desired.operation_id}` : ''})`,
    `Observed mode   ${report.observed.mode} (${report.observed.appInstances} app host(s), ingress ${report.observed.ingress}, observability ${report.observed.o11yHost})`,
    `Dead invariant  ${report.observed.deadInvariant}`,
  ];
  if (report.observed.database) {
    const d = report.observed.database;
    lines.push(
      `Aurora          ${d.status}, ${d.minCapacity}-${d.maxCapacity} ACU, engine ${d.engineVersion}`,
    );
  }
  for (const s of report.observed.services)
    lines.push(`  service ${s.name.padEnd(9)} ${s.running}/${s.desired}`);
  if (report.lock) {
    lines.push(
      `Lock            ${report.lock.state}${report.lock.operation_id ? ` by ${report.lock.operation_id}` : ''} (generation ${report.lock.fencing_generation})`,
    );
  }
  if (report.operation) {
    lines.push(
      `Operation       ${report.operation.id}: ${report.operation.outcome} at ${report.operation.phase}${report.operation.rollback_pending ? ' (rollback pending)' : ''}${report.operation.failure ? `, failed: ${report.operation.failure}` : ''}`,
    );
  }
  for (const d of report.drift) lines.push(`Drift           ${d}`);
  for (const w of report.warnings) lines.push(`Warning         ${w}`);
  lines.push('Resources that can still incur charges:');
  for (const b of report.billable)
    lines.push(`  ${String(b.count).padStart(3)}  ${b.resource} - ${b.note}`);
  lines.push(
    'This is not a cost estimate and never implies a zero bill. See infrastructure/opentofu/docs/cost-model.md.',
  );
  return lines.join('\n');
}
