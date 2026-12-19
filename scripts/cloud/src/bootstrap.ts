import { Effect } from 'effect';
import { awsRead, s3Store } from './adapters/aws-cli';
import { exec, privateTempDir, safeError } from './adapters/process';
import { gitSource } from './adapters/source';
import { loadEnvironment, opentofuRoot } from './config';
import { canonicalJson, sha256, writeJsonObject } from './json-store';
import { evaluatePlan } from './policy';
import { type CloudError, type Environment, fail, REGION } from './types';

/**
 * `just cloud-bootstrap <env>`.
 *
 * First run (no state bucket yet): copies infrastructure/opentofu into an
 * owner-only temporary directory, adds a local-backend override there (never
 * in the repository), plans, and stops with a digest. Rerunning with
 * `--approve <digest> --plan-dir <dir>` applies exactly that saved plan,
 * migrates the local state into the new S3 backend, verifies the remote copy
 * (serial and lineage), writes an audit record, and only then deletes the
 * local state.
 *
 * Later runs: plan against the remote backend and apply the approved digest.
 * Bootstrap changes the account's own guard rails, so it always needs an
 * explicit digest approval and production additionally needs a break-glass
 * reason that is recorded in the audit log. It never runs `destroy`.
 */

const TOFU = Bun.env['FORUMKIT_TOFU'] ?? 'tofu';
const AWS = Bun.env['FORUMKIT_AWS_BIN'] ?? 'aws';

interface Options {
  readonly approve: string | undefined;
  readonly planDir: string | undefined;
  readonly breakGlassReason: string | undefined;
}

function tofu(dir: string, args: readonly string[]) {
  return Effect.gen(function* () {
    const result = yield* exec([TOFU, `-chdir=${dir}`, ...args], {
      errorCode: 'tofu-failed',
      env: { TF_WORKSPACE: undefined, TF_CLI_ARGS: undefined },
    });
    if (result.code !== 0 && result.code !== 2) {
      const line = result.stderr.split('\n').find((l) => l.includes('Error:')) ?? 'OpenTofu failed';
      return yield* Effect.fail(fail('tofu-failed', `${args[0]}: ${line.trim().slice(0, 300)}`));
    }
    return result;
  });
}

export function runBootstrap(
  environment: Environment,
  options: Options,
): Effect.Effect<string, CloudError> {
  return Effect.gen(function* () {
    const config = yield* loadEnvironment(environment);
    const aws = awsRead(config);
    const identity = yield* aws.callerIdentity();
    if (identity.account !== config.accountId) {
      return yield* Effect.fail(
        fail('wrong-account', 'Credentials belong to a different account than the allow-list.'),
      );
    }
    if (identity.arn.includes(':user/') || identity.arn.endsWith(':root')) {
      return yield* Effect.fail(
        fail(
          'wrong-role',
          'Bootstrap must use short-lived role credentials, never an IAM user or the root user.',
        ),
      );
    }
    if (environment === 'prod' && (options.breakGlassReason ?? '').trim().length < 10) {
      return yield* Effect.fail(
        fail('approval-required', 'Production bootstrap requires --break-glass-reason.'),
      );
    }
    const source = yield* gitSource();
    if (!source.clean)
      return yield* Effect.fail(fail('dirty-source', 'Commit changes before bootstrapping.'));

    const head = yield* exec([
      AWS,
      's3api',
      'head-bucket',
      '--bucket',
      config.stateBucket,
      '--region',
      REGION,
    ]);
    const firstRun = head.code !== 0;

    const work = options.planDir ?? (yield* privateTempDir(`forumkit-bootstrap-${environment}`));
    const copy = `${work}/opentofu`;
    const root = `${copy}/bootstrap/${config.directory}`;
    if (!options.planDir) {
      const copied = yield* exec(['cp', '-R', opentofuRoot, copy]);
      if (copied.code !== 0)
        return yield* Effect.fail(fail('config', 'Could not copy the OpenTofu sources.'));
      yield* exec(['rm', '-rf', `${root}/.terraform`]);
      if (firstRun) {
        yield* Effect.promise(() =>
          Bun.write(
            `${root}/backend_override.tf`,
            `terraform {\n  backend "local" {\n    path = "${work}/bootstrap.tfstate"\n  }\n}\n`,
            { mode: 0o600 },
          ),
        );
        yield* tofu(root, ['init', '-input=false', '-lockfile=readonly']);
      } else {
        yield* tofu(root, [
          'init',
          '-input=false',
          '-reconfigure',
          '-lockfile=readonly',
          `-backend-config=bucket=${config.stateBucket}`,
          `-backend-config=key=bootstrap/${REGION}/terraform.tfstate`,
          `-backend-config=region=${REGION}`,
          `-backend-config=kms_key_id=${config.stateKmsKeyArn}`,
        ]);
      }
      const varFile = `${work}/bootstrap.tfvars.json`;
      yield* Effect.promise(() =>
        Bun.write(
          varFile,
          JSON.stringify({
            account_id: config.accountId,
            expected_environment: environment,
            region: REGION,
          }),
          { mode: 0o600 },
        ),
      );
      const plan = yield* tofu(root, [
        'plan',
        '-input=false',
        '-detailed-exitcode',
        `-var-file=${varFile}`,
        `-out=${work}/bootstrap.tfplan`,
      ]);
      if (plan.code === 0) return 'Bootstrap is up to date; no changes.';
    }

    const show = yield* tofu(root, ['show', '-json', `${work}/bootstrap.tfplan`]);
    const planJson = JSON.parse(show.stdout) as unknown;
    const violations = evaluatePlan(planJson, {
      environment,
      accountId: config.accountId,
      root: 'app-persistent', // bootstrap is treated as persistent: no deletes
      mode: null,
    });
    if (violations.length > 0) {
      return yield* Effect.fail(
        fail(
          'policy-violation',
          violations.map((v) => `[${v.rule}] ${v.address}: ${v.message}`).join('\n'),
        ),
      );
    }
    const planSha = new Bun.CryptoHasher('sha256')
      .update(yield* Effect.promise(() => Bun.file(`${work}/bootstrap.tfplan`).arrayBuffer()))
      .digest('hex');
    const digest = sha256(
      canonicalJson({
        kind: 'bootstrap',
        environment,
        account_id: config.accountId,
        region: REGION,
        source_commit: source.commit,
        first_run: firstRun,
        plan_file_sha256: planSha,
      }),
    );
    if (options.approve !== digest) {
      return `Bootstrap plan for ${environment} is ready (first run: ${firstRun}).\nReview it with: tofu -chdir=${root} show ${work}/bootstrap.tfplan\nApprove with: just cloud-bootstrap ${environment} --approve ${digest} --plan-dir ${work}`;
    }

    yield* tofu(root, ['apply', '-input=false', `${work}/bootstrap.tfplan`]);

    if (firstRun) {
      const local = JSON.parse(
        yield* Effect.promise(() => Bun.file(`${work}/bootstrap.tfstate`).text()),
      ) as {
        serial: number;
        lineage: string;
      };
      yield* exec(['rm', '-f', `${root}/backend_override.tf`]);
      yield* tofu(root, [
        'init',
        '-input=false',
        '-migrate-state',
        '-force-copy',
        '-lockfile=readonly',
        `-backend-config=bucket=${config.stateBucket}`,
        `-backend-config=key=bootstrap/${REGION}/terraform.tfstate`,
        `-backend-config=region=${REGION}`,
        `-backend-config=kms_key_id=${config.stateKmsKeyArn}`,
      ]);
      const pulled = yield* tofu(root, ['state', 'pull']);
      const remote = JSON.parse(pulled.stdout) as { serial: number; lineage: string };
      if (remote.lineage !== local.lineage || remote.serial < local.serial) {
        return yield* Effect.fail(
          fail(
            'tofu-failed',
            `Remote bootstrap state does not match the local copy. The local state is kept at ${work}/bootstrap.tfstate for recovery.`,
          ),
        );
      }
      yield* writeJsonObject(
        s3Store(config),
        `audit/${environment}/${new Date().toISOString().replaceAll(':', '-')}-bootstrap.json`,
        {
          schema: 1,
          action: 'bootstrap-first-run',
          environment,
          actor: identity.arn,
          source_commit: source.commit,
          digest,
          state_serial: remote.serial,
          reason: options.breakGlassReason ?? null,
        },
        { ifNoneMatch: '*' },
      );
      const removed = yield* exec(['rm', '-rf', work]);
      if (removed.code !== 0) {
        return `Bootstrap migrated and verified, but could not remove ${work}: ${safeError(removed.stderr)}. Remove it manually.`;
      }
      return `Bootstrap applied, state migrated to s3://${config.stateBucket}/bootstrap/${REGION}/terraform.tfstate and verified. Local state removed.`;
    }
    yield* exec(['rm', '-rf', work]);
    return 'Bootstrap changes applied to the existing backend.';
  });
}
