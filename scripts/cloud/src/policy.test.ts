import { describe, expect, test } from 'bun:test';
import { evaluatePlan, type PolicyContext } from './policy';

const ctx: PolicyContext = {
  environment: 'dev',
  accountId: '111111111111',
  root: 'app-runtime',
  mode: 'slim',
};

function plan(
  ...changes: { type: string; actions: string[]; after?: unknown; address?: string }[]
) {
  return {
    resource_changes: changes.map((c, i) => ({
      address: c.address ?? `${c.type}.r${i}`,
      type: c.type,
      change: { actions: c.actions, before: null, after: c.after ?? null },
    })),
  };
}

function rules(planJson: unknown, context: PolicyContext = ctx) {
  return evaluatePlan(planJson, context).map((v) => v.rule);
}

const ingress = (after: Record<string, unknown>) => ({
  type: 'aws_vpc_security_group_ingress_rule',
  actions: ['create'],
  after: { ip_protocol: 'tcp', ...after },
});

describe('plan policy', () => {
  test('allows public 80 and 443 only', () => {
    expect(rules(plan(ingress({ cidr_ipv4: '0.0.0.0/0', from_port: 443, to_port: 443 })))).toEqual(
      [],
    );
    expect(rules(plan(ingress({ cidr_ipv4: '0.0.0.0/0', from_port: 80, to_port: 80 })))).toEqual(
      [],
    );
  });

  test('rejects public database, gRPC, health, and SSH ports', () => {
    for (const port of [5432, 50051, 7070, 3001]) {
      expect(
        rules(plan(ingress({ cidr_ipv4: '0.0.0.0/0', from_port: port, to_port: port }))),
      ).toContain('public-ingress');
    }
    expect(rules(plan(ingress({ cidr_ipv6: '::/0', from_port: 50051, to_port: 50051 })))).toContain(
      'public-ingress',
    );
    expect(rules(plan(ingress({ cidr_ipv4: '10.0.0.0/8', from_port: 22, to_port: 22 })))).toContain(
      'ssh-ingress',
    );
    expect(
      rules(plan(ingress({ cidr_ipv4: '0.0.0.0/0', from_port: 0, to_port: 65535 }))),
    ).toContain('public-ingress');
  });

  test('rejects unrestricted internal ingress', () => {
    expect(
      rules(
        plan(
          ingress({ cidr_ipv4: '10.20.0.0/16', ip_protocol: '-1', from_port: null, to_port: null }),
        ),
      ),
    ).toContain('unrestricted-internal-ingress');
    expect(
      rules(
        plan(ingress({ referenced_security_group_id: 'sg-1', from_port: 5432, to_port: 5432 })),
      ),
    ).toEqual([]);
  });

  test('rejects a public or unprotected database', () => {
    expect(
      rules(
        plan({
          type: 'aws_rds_cluster_instance',
          actions: ['create'],
          after: { publicly_accessible: true },
        }),
      ),
    ).toContain('public-database');
    const cluster = (after: Record<string, unknown>) => ({
      type: 'aws_rds_cluster',
      actions: ['update'],
      after: {
        deletion_protection: true,
        storage_encrypted: true,
        serverlessv2_scaling_configuration: [{ max_capacity: 4 }],
        ...after,
      },
    });
    expect(rules(plan(cluster({})))).toEqual([]);
    expect(rules(plan(cluster({ deletion_protection: false })))).toContain(
      'database-deletion-protection',
    );
    expect(
      rules(plan(cluster({ serverlessv2_scaling_configuration: [{ max_capacity: 128 }] }))),
    ).toContain('unbounded-scale');
  });

  test('rejects unbounded scaling', () => {
    expect(
      rules(plan({ type: 'aws_autoscaling_group', actions: ['create'], after: { max_size: 100 } })),
    ).toContain('unbounded-scale');
    expect(
      rules(
        plan({
          type: 'aws_appautoscaling_target',
          actions: ['create'],
          after: { max_capacity: 50 },
        }),
      ),
    ).toContain('unbounded-scale');
    expect(
      rules(
        plan({
          type: 'aws_lambda_event_source_mapping',
          actions: ['create'],
          after: { scaling_config: [] },
        }),
      ),
    ).toContain('unbounded-scale');
    expect(
      rules(
        plan({
          type: 'aws_lambda_function',
          actions: ['create'],
          after: { reserved_concurrent_executions: -1 },
        }),
      ),
    ).toContain('unbounded-scale');
  });

  test('rejects long-lived credentials and secrets in state', () => {
    expect(rules(plan({ type: 'aws_iam_access_key', actions: ['create'], after: {} }))).toContain(
      'long-lived-credentials',
    );
    expect(rules(plan({ type: 'aws_iam_user', actions: ['create'], after: {} }))).toContain(
      'long-lived-credentials',
    );
    expect(rules(plan({ type: 'aws_key_pair', actions: ['create'], after: {} }))).toContain(
      'long-lived-credentials',
    );
    expect(
      rules(plan({ type: 'aws_secretsmanager_secret_version', actions: ['create'], after: {} })),
    ).toContain('secret-in-state');
    expect(rules(plan({ type: 'random_password', actions: ['create'], after: {} }))).toContain(
      'secret-in-state',
    );
    expect(
      rules(
        plan({ type: 'aws_ssm_parameter', actions: ['create'], after: { type: 'SecureString' } }),
      ),
    ).toContain('secret-in-state');
  });

  test('rejects dangerous deletion', () => {
    for (const type of [
      'aws_rds_cluster',
      'aws_s3_bucket',
      'aws_kms_key',
      'aws_sqs_queue',
      'aws_ebs_volume',
    ]) {
      expect(rules(plan({ type, actions: ['delete'] }))).toContain('protected-delete');
    }
    expect(
      rules(plan({ type: 'aws_s3_bucket', actions: ['delete', 'create'], after: {} })),
    ).toContain('protected-delete');
    // Runtime resources may be removed by a runtime root.
    expect(rules(plan({ type: 'aws_autoscaling_group', actions: ['delete'] }))).toEqual([]);
    // Persistent roots never delete anything in a transition.
    expect(
      rules(plan({ type: 'aws_route_table', actions: ['delete'] }), {
        ...ctx,
        root: 'app-persistent',
      }),
    ).toContain('persistent-delete');
  });

  test('rejects cross-account, cross-region, and cross-environment references', () => {
    const arn = (value: string) =>
      plan({ type: 'aws_iam_role_policy', actions: ['create'], after: { policy: value } });
    expect(rules(arn('arn:aws:sqs:eu-central-1:222222222222:forumkit-prod-solver'))).toContain(
      'cross-account',
    );
    expect(rules(arn('arn:aws:sqs:us-east-1:111111111111:forumkit-dev-solver'))).toContain(
      'wrong-region',
    );
    expect(rules(arn('arn:aws:s3:::forumkit-prod-job-data-222222222222'))).toContain(
      'cross-environment',
    );
    expect(rules(arn('arn:aws:sqs:eu-central-1:111111111111:forumkit-dev-solver'))).toEqual([]);
    expect(rules(arn('arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore'))).toEqual([]);
  });

  test('rejects NAT outside live and paid endpoints in dead', () => {
    expect(rules(plan({ type: 'aws_nat_gateway', actions: ['create'], after: {} }))).toContain(
      'nat-outside-live',
    );
    expect(
      rules(plan({ type: 'aws_nat_gateway', actions: ['create'], after: {} }), {
        ...ctx,
        mode: 'live',
      }),
    ).toEqual([]);
    expect(
      rules(
        plan({
          type: 'aws_vpc_endpoint',
          actions: ['create'],
          after: { vpc_endpoint_type: 'Interface' },
        }),
        {
          ...ctx,
          mode: 'dead',
        },
      ),
    ).toContain('paid-endpoint-in-dead');
  });

  test('violation messages never echo attribute values', () => {
    const violations = evaluatePlan(
      plan({
        type: 'aws_ssm_parameter',
        actions: ['create'],
        after: { type: 'SecureString', value: 'hunter2-secret' },
      }),
      ctx,
    );
    expect(JSON.stringify(violations)).not.toContain('hunter2');
  });
});
