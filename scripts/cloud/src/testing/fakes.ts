import { Effect } from 'effect';
import type { DeploymentFile, EnvironmentConfig } from '../config';
import { canonicalJson, sha256 } from '../json-store';
import type {
  AwsRead,
  CallerIdentity,
  Clock,
  Inventory,
  O11yController,
  O11yManifest,
  O11yObservation,
  ObjectStore,
  PlanResult,
  Tofu,
  WriteCondition,
} from '../ports';
import type { Deps } from '../transition';
import { type CloudError, type Environment, fail, type Root } from '../types';

/** In-memory test doubles. No AWS credentials, network, or OpenTofu binary. */

export const DEV_ACCOUNT = '111111111111';
export const PROD_ACCOUNT = '222222222222';

export function testDeployment(): DeploymentFile {
  return {
    schema: 1,
    images: {
      web: { digest: `sha256:${'1'.repeat(64)}` },
      identity: { digest: `sha256:${'2'.repeat(64)}` },
      core: { digest: `sha256:${'3'.repeat(64)}` },
    },
    secret_arns: {},
    database_ca_bundle_parameter_arn: null,
    public_hostname: 'forum.example.org',
    acm_certificate_arn: null,
    identity_public_callback: false,
    slim_jobs_enabled: false,
    o11y_in_slim: false,
  };
}

export function testConfig(environment: Environment = 'dev'): EnvironmentConfig {
  const accountId = environment === 'dev' ? DEV_ACCOUNT : PROD_ACCOUNT;
  const base = `arn:aws:iam::${accountId}:role/forumkit-${environment}`;
  return {
    environment,
    directory: environment === 'dev' ? 'development' : 'production',
    accountId,
    region: 'eu-central-1',
    stateBucket: `forumkit-${environment}-tfstate-${accountId}`,
    stateKmsKeyArn: `arn:aws:kms:eu-central-1:${accountId}:key/test`,
    roles: { plan: `${base}-plan`, apply: `${base}-apply`, approver: `${base}-approver` },
    requiresProtectedApproval: environment === 'prod',
    deployment: testDeployment(),
  };
}

// ---------------------------------------------------------------- Store

export class FakeStore implements ObjectStore {
  readonly objects = new Map<string, { body: string; etag: string }>();
  readonly files: Map<string, string>;
  writes = 0;
  private counter = 0;
  /** Simulate S3 being unavailable for one key prefix. */
  failPutPrefix: string | null = null;

  constructor(files: Map<string, string>) {
    this.files = files;
  }

  get(key: string) {
    return Effect.succeed(this.objects.get(key) ?? null);
  }

  put(key: string, body: string, condition: WriteCondition): Effect.Effect<string, CloudError> {
    return Effect.suspend(() => {
      if (this.failPutPrefix && key.startsWith(this.failPutPrefix)) {
        return Effect.fail(fail('aws-failed', 'Simulated S3 failure.'));
      }
      const current = this.objects.get(key);
      if ('ifNoneMatch' in condition && current) {
        return Effect.fail(fail('precondition-failed', `${key} already exists`));
      }
      if ('ifMatch' in condition && current?.etag !== condition.ifMatch) {
        return Effect.fail(fail('precondition-failed', `${key} changed`));
      }
      this.counter += 1;
      this.writes += 1;
      const etag = `"etag-${this.counter}"`;
      this.objects.set(key, { body, etag });
      return Effect.succeed(etag);
    });
  }

  list(prefix: string) {
    return Effect.succeed([...this.objects.keys()].filter((k) => k.startsWith(prefix)));
  }

  putFile(key: string, path: string, condition: WriteCondition) {
    return this.put(key, this.files.get(path) ?? '', condition);
  }

  getFile(key: string, path: string) {
    return Effect.sync(() => {
      const object = this.objects.get(key);
      if (!object) return false;
      this.files.set(path, object.body);
      return true;
    });
  }

  json<T>(key: string): T | null {
    const object = this.objects.get(key);
    return object ? (JSON.parse(object.body) as T) : null;
  }
}

// ---------------------------------------------------------------- OpenTofu

interface FakeResource {
  readonly address: string;
  readonly type: string;
  readonly after: Record<string, unknown>;
}

function appRuntimeResources(vars: Record<string, unknown>): FakeResource[] {
  const mode = vars['mode'];
  const ingress = vars['ingress_enabled'] === true;
  const jobs = vars['jobs_enabled'] === true;
  const out: FakeResource[] = [
    {
      address: 'aws_service_discovery_http_namespace.services',
      type: 'aws_service_discovery_http_namespace',
      after: {},
    },
    { address: 'module.capacity.aws_ecs_cluster.this', type: 'aws_ecs_cluster', after: {} },
  ];
  if (mode === 'dead') return out;
  const pool = mode === 'slim' ? 'primary' : 'baseline';
  const count = mode === 'slim' ? 1 : 2;
  out.push({
    address: `module.capacity.aws_autoscaling_group.pool["${pool}"]`,
    type: 'aws_autoscaling_group',
    after: { max_size: mode === 'slim' ? 1 : 4, min_size: count },
  });
  for (const s of ['web', 'identity', 'core']) {
    out.push({
      address: `module.application.aws_ecs_service.service["${s}"]`,
      type: 'aws_ecs_service',
      after: { desired_count: count, mode },
    });
  }
  if (mode === 'live') {
    out.push({
      address: 'module.application.aws_lb.public[0]',
      type: 'aws_lb',
      after: { internal: false },
    });
    out.push({
      address: 'module.egress.aws_nat_gateway.this["0"]',
      type: 'aws_nat_gateway',
      after: {},
    });
  }
  if (ingress) {
    for (const port of [80, 443]) {
      out.push({
        address: `module.application.aws_vpc_security_group_ingress_rule.${mode === 'slim' ? 'slim_public' : 'alb_public'}["${port}"]`,
        type: 'aws_vpc_security_group_ingress_rule',
        after: { cidr_ipv4: '0.0.0.0/0', from_port: port, to_port: port, ip_protocol: 'tcp' },
      });
    }
    if (mode === 'slim') {
      out.push({
        address: 'module.application.aws_ecs_service.traefik[0]',
        type: 'aws_ecs_service',
        after: {},
      });
    } else {
      out.push({
        address: 'module.application.aws_lb_listener.https[0]',
        type: 'aws_lb_listener',
        after: {},
      });
    }
  }
  if (jobs) {
    out.push({
      address: 'module.workers.marker["consumers"]',
      type: 'terraform_data',
      after: { enabled: true },
    });
  }
  return out;
}

function resourcesFor(root: Root, vars: Record<string, unknown>): FakeResource[] {
  switch (root) {
    case 'app-runtime':
      return appRuntimeResources(vars);
    case 'app-persistent':
      return [
        {
          address: 'module.database.aws_rds_cluster.this',
          type: 'aws_rds_cluster',
          after: {
            deletion_protection: true,
            storage_encrypted: true,
            serverlessv2_scaling_configuration: [
              { min_capacity: vars['aurora_warm'] ? 0.5 : 0, max_capacity: 4 },
            ],
          },
        },
      ];
    case 'o11y-runtime': {
      const state = vars['host_state'];
      const out: FakeResource[] = [
        {
          address: 'module.host.aws_security_group.collector',
          type: 'aws_security_group',
          after: {},
        },
      ];
      if (state !== 'absent') {
        out.push({ address: 'module.host.aws_instance.host[0]', type: 'aws_instance', after: {} });
        out.push({
          address: 'module.host.aws_ec2_instance_state.host[0]',
          type: 'aws_ec2_instance_state',
          after: { state },
        });
      }
      return out;
    }
    case 'o11y-persistent':
      return [];
  }
}

interface RootState {
  serial: number;
  lineage: string;
  resources: Map<string, FakeResource>;
  vars: Record<string, unknown>;
}

export class FakeTofu implements Tofu {
  readonly states = new Map<Root, RootState>();
  readonly files: Map<string, string>;
  readonly applied: { root: Root; vars: Record<string, unknown> }[] = [];
  created = 0;
  deleted = 0;
  plans = 0;
  /** Return an error to fail (or simulate an interruption of) the next matching apply. */
  failApply: ((root: Root, vars: Record<string, unknown>) => CloudError | null) | null = null;
  /** Inject extra planned resources (for policy tests). */
  extraChanges: ((root: Root) => unknown[]) | null = null;

  constructor(files: Map<string, string>) {
    this.files = files;
  }

  private state(root: Root): RootState {
    let s = this.states.get(root);
    if (!s) {
      s = { serial: 0, lineage: `lineage-${root}`, resources: new Map(), vars: {} };
      this.states.set(root, s);
    }
    return s;
  }

  vars(root: Root): Record<string, unknown> {
    return this.state(root).vars;
  }

  plan(root: Root, variables: Record<string, unknown>): Effect.Effect<PlanResult, CloudError> {
    return Effect.sync(() => {
      this.plans += 1;
      const state = this.state(root);
      const desired = new Map(resourcesFor(root, variables).map((r) => [r.address, r]));
      const changes: unknown[] = [];
      for (const [address, r] of desired) {
        const current = state.resources.get(address);
        if (!current)
          changes.push({
            address,
            type: r.type,
            change: { actions: ['create'], before: null, after: r.after },
          });
        else if (canonicalJson(current.after) !== canonicalJson(r.after))
          changes.push({
            address,
            type: r.type,
            change: { actions: ['update'], before: current.after, after: r.after },
          });
      }
      for (const [address, r] of state.resources) {
        if (!desired.has(address))
          changes.push({
            address,
            type: r.type,
            change: { actions: ['delete'], before: r.after, after: null },
          });
      }
      if (this.extraChanges) changes.push(...this.extraChanges(root));
      const planFile = `/virtual/plans/${root}-${this.plans}.tfplan`;
      this.files.set(
        planFile,
        JSON.stringify({
          root,
          serial: state.serial,
          lineage: state.lineage,
          variables,
          n: this.plans,
        }),
      );
      return {
        hasChanges: changes.length > 0,
        planFile,
        planJson: { format_version: '1.2', resource_changes: changes },
        stateSerial: state.serial,
        stateLineage: state.lineage,
      };
    });
  }

  apply(root: Root, planFile: string): Effect.Effect<void, CloudError> {
    return Effect.suspend(() => {
      const raw = this.files.get(planFile);
      if (!raw) return Effect.fail(fail('tofu-failed', 'Plan file missing.'));
      const plan = JSON.parse(raw) as {
        root: Root;
        serial: number;
        variables: Record<string, unknown>;
      };
      const state = this.state(root);
      if (plan.root !== root || plan.serial !== state.serial) {
        return Effect.fail(fail('tofu-failed', 'Saved plan is stale.'));
      }
      const injected = this.failApply?.(root, plan.variables) ?? null;
      if (injected) return Effect.fail(injected);
      const desired = new Map(resourcesFor(root, plan.variables).map((r) => [r.address, r]));
      for (const address of desired.keys()) if (!state.resources.has(address)) this.created += 1;
      for (const address of state.resources.keys()) if (!desired.has(address)) this.deleted += 1;
      state.resources = desired;
      state.vars = plan.variables;
      state.serial += 1;
      this.applied.push({ root, vars: plan.variables });
      return Effect.void;
    });
  }

  fileDigest(planFile: string) {
    return Effect.succeed(sha256(this.files.get(planFile) ?? ''));
  }

  currentState(root: Root) {
    const s = this.state(root);
    return Effect.succeed({ serial: s.serial, lineage: s.lineage });
  }

  has(root: Root, addressPrefix: string): boolean {
    return [...this.state(root).resources.keys()].some((a) => a.startsWith(addressPrefix));
  }
}

// ---------------------------------------------------------------- AWS

export class FakeAws implements AwsRead {
  identity: CallerIdentity;
  queueInFlight = 0;
  unhealthy = false;
  supportsZero = true;
  readonly tofu: FakeTofu;
  readonly o11y: FakeO11y;

  constructor(tofu: FakeTofu, o11y: FakeO11y, identity: CallerIdentity) {
    this.tofu = tofu;
    this.o11y = o11y;
    this.identity = identity;
  }

  callerIdentity() {
    return Effect.succeed(this.identity);
  }

  auroraSupportsZeroCapacity() {
    return Effect.succeed(this.supportsZero);
  }

  inventory(): Effect.Effect<Inventory, CloudError> {
    return Effect.sync(() => {
      const runtime = this.tofu.vars('app-runtime');
      const mode = runtime['mode'] ?? 'dead';
      const running = mode !== 'dead';
      const count = mode === 'live' ? 2 : 1;
      const instances: {
        id: string;
        state: string;
        role: 'app' | 'o11y' | 'other';
        lifecycle: string;
      }[] = [];
      if (running)
        for (let i = 0; i < count; i += 1)
          instances.push({ id: `i-app${i}`, state: 'running', role: 'app', lifecycle: 'runtime' });
      if (this.o11y.observation.host !== 'absent') {
        instances.push({
          id: 'i-o11y',
          state: this.o11y.observation.host,
          role: 'o11y',
          lifecycle: 'runtime',
        });
      }
      return {
        instances,
        autoScalingGroups: running ? [{ name: 'asg', desired: count, max: count * 2 }] : [],
        services: running
          ? ['web', 'identity', 'core'].map((name) => ({
              name,
              desired: count,
              running: this.unhealthy ? 0 : count,
              healthy: !this.unhealthy,
            }))
          : [],
        loadBalancers: mode === 'live' ? ['alb'] : [],
        natGateways: mode === 'live' ? ['nat'] : [],
        elasticIps: mode === 'live' ? ['eip'] : [],
        interfaceEndpoints: [],
        database: {
          status: 'available',
          minCapacity: runtime['mode'] === 'live' ? 0.5 : 0,
          maxCapacity: 4,
          instances: 1,
          engineVersion: '17.7',
        },
        volumes: [{ id: 'vol-o11y', sizeGb: 30, state: 'in-use' }],
        snapshots: 2,
        buckets: ['forumkit-dev-job-data', 'forumkit-dev-artifacts'],
        queues: [
          { name: 'forumkit-dev-solver', visible: 0, inFlight: this.queueInFlight },
          { name: 'forumkit-dev-mail', visible: 0, inFlight: 0 },
        ],
        secrets: 4,
        kmsKeys: 2,
        ecrRepositories: 5,
        logGroups: 6,
        publicIpv4: mode === 'slim' ? 1 : mode === 'live' ? 1 : 0,
      };
    });
  }
}

// ---------------------------------------------------------------- O11y

export class FakeO11y implements O11yController {
  observation: O11yObservation = {
    host: 'absent',
    instanceId: null,
    volumeIds: [],
    dataVolumeState: 'empty',
    telemetryObjects: 0,
    manifests: [],
    inProgressFreeze: null,
    startedSinceLatestManifest: false,
  };
  freezeError: CloudError | null = null;
  verifyResult = true;
  freezes: { operation_id: string; fencing_generation: number }[] = [];

  inspect() {
    return Effect.sync(() => this.observation);
  }

  freeze(
    _environment: Environment,
    owner: { operation_id: string; execution_id: string; fencing_generation: number },
  ) {
    return Effect.suspend(() => {
      this.freezes.push({
        operation_id: owner.operation_id,
        fencing_generation: owner.fencing_generation,
      });
      if (this.freezeError) return Effect.fail(this.freezeError);
      const manifest: O11yManifest = {
        id: `manifest-${owner.operation_id}`,
        operationId: owner.operation_id,
        instanceId: this.observation.instanceId ?? 'i-o11y',
        volumeIds: this.observation.volumeIds,
        complete: true,
        verified: true,
      };
      this.observation = {
        ...this.observation,
        host: 'stopped',
        manifests: [...this.observation.manifests, manifest],
        inProgressFreeze: null,
      };
      return Effect.succeed(manifest);
    });
  }

  verifyManifest() {
    return Effect.sync(() => this.verifyResult);
  }

  running(): void {
    this.observation = {
      ...this.observation,
      host: 'running',
      instanceId: 'i-o11y',
      volumeIds: ['vol-o11y'],
      dataVolumeState: 'initialized',
      telemetryObjects: 42,
    };
  }
}

// ---------------------------------------------------------------- Clock and harness

export class FakeClock implements Clock {
  time: number;
  constructor(start = Date.parse('2026-12-17T10:00:00Z')) {
    this.time = start;
  }
  now() {
    return new Date(this.time);
  }
  sleep(milliseconds: number) {
    return Effect.sync(() => {
      this.time += milliseconds;
    });
  }
  advance(seconds: number) {
    this.time += seconds * 1000;
  }
}

export interface Harness {
  readonly files: Map<string, string>;
  readonly store: FakeStore;
  readonly tofu: FakeTofu;
  readonly aws: FakeAws;
  readonly o11y: FakeO11y;
  readonly clock: FakeClock;
  readonly logs: string[];
  approved: string[];
  /** Test-double only: stands in for a reviewer approving each printed digest. */
  approveEveryDigestInThisTest: boolean;
  deps(overrides?: Partial<Deps>): Deps;
}

export function harness(environment: Environment = 'dev'): Harness {
  const files = new Map<string, string>();
  const store = new FakeStore(files);
  const tofu = new FakeTofu(files);
  const o11y = new FakeO11y();
  const config = testConfig(environment);
  const aws = new FakeAws(tofu, o11y, {
    account: config.accountId,
    arn: `arn:aws:sts::${config.accountId}:assumed-role/forumkit-${environment}-apply/test-session`,
  });
  const clock = new FakeClock();
  const logs: string[] = [];
  let ops = 0;
  let execs = 0;
  const h: Harness = {
    files,
    store,
    tofu,
    aws,
    o11y,
    clock,
    logs,
    approved: [],
    approveEveryDigestInThisTest: false,
    deps(overrides = {}) {
      return {
        config,
        store,
        tofu,
        aws,
        o11y,
        approvals: {
          check: (request) =>
            h.approved.includes(request.digest) || h.approveEveryDigestInThisTest
              ? Effect.void
              : Effect.fail(fail('approval-required', `approve ${request.digest}`)),
        },
        clock,
        log: { info: (line) => logs.push(line) },
        source: { commit: 'a'.repeat(40), clean: true },
        ids: {
          operation: () => {
            ops += 1;
            return `op-${ops}`;
          },
          execution: () => {
            execs += 1;
            return `exec-${execs}`;
          },
        },
        owner: 'test-operator',
        drain: { timeoutMs: 60_000, pollMs: 5_000 },
        planDirectory: '/virtual/restore',
        ...overrides,
      };
    },
  };
  return h;
}

export function run<A>(effect: Effect.Effect<A, CloudError>) {
  return Effect.runPromise(Effect.result(effect));
}
