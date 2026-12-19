import { Effect } from 'effect';
import {
  CloudError,
  type Environment,
  fail,
  type HostState,
  type Mode,
  REGION,
  type Root,
} from './types';

export const repositoryRoot = `${import.meta.dir}/../../..`;
export const opentofuRoot = `${repositoryRoot}/infrastructure/opentofu`;

export interface AccountsFile {
  readonly schema: 1;
  readonly region: string;
  readonly environments: Record<
    Environment,
    {
      readonly account_id: string | null;
      readonly state_kms_key_arn: string | null;
      readonly directory: 'development' | 'production';
    }
  >;
}

/** Non-secret runtime inputs: image digests, secret ARNs, hostnames. */
export interface DeploymentFile {
  readonly schema: 1;
  readonly images: Record<string, { repository?: string; digest: string }>;
  readonly secret_arns: Record<string, string>;
  readonly database_ca_bundle_parameter_arn: string | null;
  readonly public_hostname: string | null;
  readonly acm_certificate_arn: string | null;
  readonly identity_public_callback: boolean;
  readonly slim_jobs_enabled: boolean;
  readonly o11y_in_slim: boolean;
}

export interface EnvironmentConfig {
  readonly environment: Environment;
  readonly directory: 'development' | 'production';
  readonly accountId: string;
  readonly region: typeof REGION;
  readonly stateBucket: string;
  readonly stateKmsKeyArn: string;
  readonly roles: { readonly plan: string; readonly apply: string; readonly approver: string };
  readonly requiresProtectedApproval: boolean;
  readonly deployment: DeploymentFile;
}

const ACCOUNT_ID = /^[0-9]{12}$/;

export function resolveEnvironment(
  environment: Environment,
  accounts: AccountsFile,
  deployment: DeploymentFile,
): Effect.Effect<EnvironmentConfig, CloudError> {
  return Effect.gen(function* () {
    if (accounts.schema !== 1)
      return yield* Effect.fail(fail('config', 'Unsupported accounts.json schema.'));
    if (accounts.region !== REGION) {
      return yield* Effect.fail(fail('wrong-region', `Only ${REGION} is allowed.`));
    }
    const entry = accounts.environments[environment];
    if (!entry?.account_id || !ACCOUNT_ID.test(entry.account_id)) {
      return yield* Effect.fail(
        fail(
          'config',
          `The ${environment} account ID is not configured in infrastructure/opentofu/accounts.json. ` +
            'Refusing to run without an explicit account allow-list.',
        ),
      );
    }
    const other = environment === 'dev' ? 'prod' : 'dev';
    if (accounts.environments[other]?.account_id === entry.account_id) {
      return yield* Effect.fail(
        fail('config', 'Development and Production must use distinct AWS accounts.'),
      );
    }
    const accountId = entry.account_id;
    const roleBase = `arn:aws:iam::${accountId}:role/forumkit-${environment}`;
    return {
      environment,
      directory: entry.directory,
      accountId,
      region: REGION,
      stateBucket: `forumkit-${environment}-tfstate-${accountId}`,
      stateKmsKeyArn:
        entry.state_kms_key_arn ??
        `arn:aws:kms:${REGION}:${accountId}:alias/forumkit-${environment}-tfstate`,
      roles: {
        plan: `${roleBase}-plan`,
        apply: `${roleBase}-apply`,
        approver: `${roleBase}-approver`,
      },
      requiresProtectedApproval: environment === 'prod',
      deployment,
    };
  });
}

export function readJson<T>(path: string): Effect.Effect<T, CloudError> {
  return Effect.tryPromise({
    try: async () => (await Bun.file(path).json()) as T,
    catch: () => fail('config', `Could not read ${path.replace(repositoryRoot, '.')}.`),
  });
}

export function loadEnvironment(
  environment: Environment,
): Effect.Effect<EnvironmentConfig, CloudError> {
  return Effect.gen(function* () {
    const accounts = yield* readJson<AccountsFile>(`${opentofuRoot}/accounts.json`);
    const directory = accounts.environments[environment]?.directory;
    const deployment = yield* readJson<DeploymentFile>(
      `${opentofuRoot}/environments/${directory}/deployment.json`,
    );
    return yield* resolveEnvironment(environment, accounts, deployment);
  });
}

export function rootDirectory(config: EnvironmentConfig, root: Root): string {
  return `${opentofuRoot}/environments/${config.directory}/${REGION}/${root}`;
}

export function stateKey(config: EnvironmentConfig, root: Root): string {
  return `${config.environment}/${REGION}/${root}/terraform.tfstate`;
}

/** Backend settings passed as -backend-config. Bound to the verified account. */
export function backendConfig(config: EnvironmentConfig, root: Root): Record<string, string> {
  return {
    bucket: config.stateBucket,
    key: stateKey(config, root),
    region: config.region,
    kms_key_id: config.stateKmsKeyArn,
  };
}

export interface StageInputs {
  readonly mode: Mode;
  readonly ingress: boolean;
  readonly jobs: boolean;
}

/** OpenTofu variables for one root. Never contains secret values. */
export function rootVariables(
  config: EnvironmentConfig,
  root: Root,
  inputs: { app?: StageInputs; aurora_warm?: boolean; host_state?: HostState; cloud_mode?: Mode },
): Record<string, unknown> {
  const base = {
    account_id: config.accountId,
    expected_environment: config.environment,
    region: config.region,
  };
  switch (root) {
    case 'app-persistent':
      return { ...base, aurora_warm: inputs.aurora_warm ?? false };
    case 'app-runtime': {
      const app = inputs.app;
      if (!app) throw new CloudError({ code: 'usage', message: 'app-runtime needs stage inputs.' });
      const d = config.deployment;
      return {
        ...base,
        mode: app.mode,
        ingress_enabled: app.ingress,
        jobs_enabled: app.jobs,
        o11y_egress: app.mode === 'slim' && d.o11y_in_slim,
        images: d.images,
        secret_arns: d.secret_arns,
        database_ca_bundle_parameter_arn: d.database_ca_bundle_parameter_arn,
        public_hostname: d.public_hostname,
        acm_certificate_arn: d.acm_certificate_arn,
        identity_public_callback: d.identity_public_callback,
      };
    }
    case 'o11y-runtime':
      return {
        ...base,
        host_state: inputs.host_state ?? 'absent',
        cloud_mode: inputs.cloud_mode ?? 'dead',
      };
    case 'o11y-persistent':
      return base;
  }
}

/** Queue consumers run in live, and in slim only when explicitly enabled. */
export function jobsFor(config: EnvironmentConfig, mode: Mode): boolean {
  return mode === 'live' || (mode === 'slim' && config.deployment.slim_jobs_enabled);
}
