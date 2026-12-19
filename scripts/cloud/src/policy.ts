import type { Environment, Mode, Root } from './types';

/**
 * Policy checks over `tofu show -json <planfile>`. They run before any
 * approval or apply, in addition to the variable validations and
 * preconditions inside the modules. Violations stop the operation.
 *
 * Messages name resource addresses and rule IDs only, never attribute values,
 * so plan contents are not echoed into logs.
 */

export interface PolicyContext {
  readonly environment: Environment;
  readonly accountId: string;
  readonly root: Root;
  readonly mode: Mode | null;
}

export interface Violation {
  readonly rule: string;
  readonly address: string;
  readonly message: string;
}

interface ResourceChange {
  readonly address: string;
  readonly type: string;
  readonly mode?: string;
  readonly change: {
    readonly actions: readonly string[];
    readonly before: unknown;
    readonly after: unknown;
  };
}

const PERSISTENT_ROOTS: readonly Root[] = ['app-persistent', 'o11y-persistent'];

const PROTECTED_TYPES = new Set([
  'aws_rds_cluster',
  'aws_rds_cluster_instance',
  'aws_db_cluster_snapshot',
  'aws_s3_bucket',
  'aws_s3_bucket_versioning',
  'aws_kms_key',
  'aws_sqs_queue',
  'aws_ecr_repository',
  'aws_ebs_volume',
  'aws_ebs_snapshot',
  'aws_secretsmanager_secret',
  'aws_route53_zone',
  'aws_vpc',
  'aws_subnet',
  'aws_cloudwatch_log_group',
  'aws_iam_openid_connect_provider',
]);

const CREDENTIAL_TYPES = new Set([
  'aws_iam_user',
  'aws_iam_access_key',
  'aws_iam_user_login_profile',
  'aws_iam_service_specific_credential',
  'aws_iam_user_ssh_key',
  'aws_key_pair',
]);

const SECRET_MATERIAL_TYPES = new Set([
  'aws_secretsmanager_secret_version',
  'random_password',
  'random_string',
  'tls_private_key',
]);

const PUBLIC_PORTS = new Set([80, 443]);

const SCALE_CAPS = {
  asgMax: 12,
  serviceMax: 10,
  auroraMaxAcu: 16,
  lambdaConcurrency: 10,
} as const;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function* strings(value: unknown): Generator<string> {
  if (typeof value === 'string') yield value;
  else if (Array.isArray(value)) for (const v of value) yield* strings(v);
  else if (value !== null && typeof value === 'object')
    for (const v of Object.values(value as Record<string, unknown>)) yield* strings(v);
}

export function resourceChanges(planJson: unknown): readonly ResourceChange[] {
  const changes = record(planJson)['resource_changes'];
  return Array.isArray(changes)
    ? (changes as ResourceChange[]).filter((c) => c.mode !== 'data')
    : [];
}

export function isDelete(change: ResourceChange): boolean {
  return change.change.actions.includes('delete');
}

export function isCreate(change: ResourceChange): boolean {
  return change.change.actions.includes('create');
}

export function evaluatePlan(planJson: unknown, context: PolicyContext): readonly Violation[] {
  const violations: Violation[] = [];
  const add = (rule: string, address: string, message: string) =>
    violations.push({ rule, address, message });

  for (const change of resourceChanges(planJson)) {
    const after = record(change.change.after);
    const { address, type } = change;

    if (isDelete(change) && PERSISTENT_ROOTS.includes(context.root)) {
      add(
        'persistent-delete',
        address,
        'Persistent roots never delete or replace resources in a mode transition.',
      );
    } else if (isDelete(change) && PROTECTED_TYPES.has(type)) {
      add(
        'protected-delete',
        address,
        `Deleting ${type} requires a separate reviewed data-destruction proposal.`,
      );
    }

    if (CREDENTIAL_TYPES.has(type) && isCreate(change)) {
      add(
        'long-lived-credentials',
        address,
        'Long-lived users, access keys, and SSH key pairs are not allowed.',
      );
    }

    if (SECRET_MATERIAL_TYPES.has(type) && isCreate(change)) {
      add(
        'secret-in-state',
        address,
        'Secret material must be provisioned out of band, never through OpenTofu state.',
      );
    }
    if (type === 'aws_ssm_parameter' && after['type'] === 'SecureString') {
      add(
        'secret-in-state',
        address,
        'SecureString values must not be managed through OpenTofu state.',
      );
    }

    if (type === 'aws_rds_cluster_instance' && after['publicly_accessible'] === true) {
      add('public-database', address, 'Database instances must not be publicly accessible.');
    }
    if (type === 'aws_rds_cluster' && change.change.after !== null) {
      if (after['deletion_protection'] !== true) {
        add(
          'database-deletion-protection',
          address,
          'Aurora deletion protection must stay enabled.',
        );
      }
      if (after['storage_encrypted'] !== true) {
        add('database-encryption', address, 'Aurora storage must be encrypted.');
      }
      const scaling = record(
        (after['serverlessv2_scaling_configuration'] as unknown[] | undefined)?.[0],
      );
      const max = num(scaling['max_capacity']);
      if (max === null || max > SCALE_CAPS.auroraMaxAcu) {
        add(
          'unbounded-scale',
          address,
          `Aurora needs an explicit max capacity <= ${SCALE_CAPS.auroraMaxAcu} ACU.`,
        );
      }
    }

    if (type === 'aws_vpc_security_group_ingress_rule' && change.change.after !== null) {
      const open = after['cidr_ipv4'] === '0.0.0.0/0' || after['cidr_ipv6'] === '::/0';
      const from = num(after['from_port']);
      const to = num(after['to_port']);
      const protocol = after['ip_protocol'];
      if (open && (protocol === '-1' || from === null || from !== to || !PUBLIC_PORTS.has(from))) {
        add(
          'public-ingress',
          address,
          'Only single ports 80 and 443 may be open to the internet (no database, gRPC, health, or SSH ports).',
        );
      }
      if (from !== null && to !== null && from <= 22 && to >= 22) {
        add('ssh-ingress', address, 'SSH ingress is not allowed; use SSM Session Manager.');
      }
      if (
        !open &&
        after['referenced_security_group_id'] == null &&
        after['prefix_list_id'] == null &&
        (protocol === '-1' || (from === 0 && to === 65535))
      ) {
        add(
          'unrestricted-internal-ingress',
          address,
          'Internal ingress must name a source group and port.',
        );
      }
    }
    if (type === 'aws_security_group' && change.change.after !== null) {
      const inline = after['ingress'];
      if (Array.isArray(inline) && inline.length > 0) {
        add(
          'inline-ingress',
          address,
          'Use explicit ingress rule resources, not inline ingress blocks.',
        );
      }
    }

    if (type === 'aws_autoscaling_group' && change.change.after !== null) {
      const max = num(after['max_size']);
      if (max === null || max > SCALE_CAPS.asgMax) {
        add(
          'unbounded-scale',
          address,
          `Auto Scaling groups need max_size <= ${SCALE_CAPS.asgMax}.`,
        );
      }
    }
    if (type === 'aws_appautoscaling_target' && change.change.after !== null) {
      const max = num(after['max_capacity']);
      if (max === null || max > SCALE_CAPS.serviceMax) {
        add(
          'unbounded-scale',
          address,
          `ECS services need max_capacity <= ${SCALE_CAPS.serviceMax}.`,
        );
      }
    }
    if (type === 'aws_lambda_event_source_mapping' && change.change.after !== null) {
      const scaling = record((after['scaling_config'] as unknown[] | undefined)?.[0]);
      const max = num(scaling['maximum_concurrency']);
      if (max === null || max > SCALE_CAPS.lambdaConcurrency) {
        add(
          'unbounded-scale',
          address,
          `Queue consumers need maximum_concurrency <= ${SCALE_CAPS.lambdaConcurrency}.`,
        );
      }
    }
    if (type === 'aws_lambda_function' && change.change.after !== null) {
      const reserved = num(after['reserved_concurrent_executions']);
      if (reserved === null || reserved < 1 || reserved > SCALE_CAPS.lambdaConcurrency) {
        add('unbounded-scale', address, 'Worker functions need bounded reserved concurrency.');
      }
    }

    if (type === 'aws_nat_gateway' && isCreate(change) && context.mode !== 'live') {
      add('nat-outside-live', address, 'NAT gateways are only allowed in live mode.');
    }
    if (
      type === 'aws_vpc_endpoint' &&
      isCreate(change) &&
      after['vpc_endpoint_type'] === 'Interface' &&
      context.mode === 'dead'
    ) {
      add('paid-endpoint-in-dead', address, 'dead mode must not create paid interface endpoints.');
    }
    if (type === 'aws_instance' && after['associate_public_ip_address'] === true) {
      add('public-instance', address, 'Standalone instances must not have public IPs.');
    }

    for (const value of strings(change.change.after)) {
      const match = /^arn:aws:[a-z0-9-]+:([a-z0-9-]*):([0-9]{12}):/.exec(value);
      if (match) {
        const [, region, account] = match;
        if (account !== context.accountId) {
          add('cross-account', address, 'References an ARN in a different AWS account.');
          break;
        }
        if (region && region !== 'eu-central-1') {
          add('wrong-region', address, 'References an ARN outside eu-central-1.');
          break;
        }
      }
      if (/forumkit[-/](dev|prod)[-/]/.test(value)) {
        const other = context.environment === 'dev' ? 'prod' : 'dev';
        if (new RegExp(`forumkit[-/]${other}[-/]`).test(value)) {
          add(
            'cross-environment',
            address,
            `References a ${other} resource name from ${context.environment}.`,
          );
          break;
        }
      }
    }
  }

  return violations;
}

export function summarizeChanges(planJson: unknown): {
  create: number;
  update: number;
  delete: number;
} {
  let create = 0;
  let update = 0;
  let del = 0;
  for (const change of resourceChanges(planJson)) {
    if (change.change.actions.includes('create')) create += 1;
    if (change.change.actions.includes('update')) update += 1;
    if (change.change.actions.includes('delete')) del += 1;
  }
  return { create, update, delete: del };
}
