import { Effect } from 'effect';
import { backendConfig, type EnvironmentConfig, rootDirectory } from '../config';
import { sha256 } from '../json-store';
import type { PlanResult, Tofu } from '../ports';
import { type CloudError, fail, type Root } from '../types';
import { exec } from './process';

/**
 * OpenTofu CLI adapter. Runs the binary directly (FORUMKIT_TOFU or `tofu` on
 * PATH), never through a shell function. Variables go through an owner-only
 * JSON var file; plans are saved outside the repository; plan JSON and state
 * are parsed in memory and never printed.
 */

const TOFU = Bun.env['FORUMKIT_TOFU'] ?? 'tofu';

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

function tofuError(stderr: string): string {
  const line = stderr.split('\n').find((l) => l.includes('Error:')) ?? 'OpenTofu failed';
  return line.replace(ANSI, '').trim().slice(0, 300);
}

const scrubbedEnv = {
  TF_WORKSPACE: undefined,
  TF_CLI_ARGS: undefined,
  TF_CLI_ARGS_plan: undefined,
  TF_CLI_ARGS_apply: undefined,
  TF_LOG: undefined,
};

export function tofuCli(config: EnvironmentConfig, workDirectory: string): Tofu {
  const initialized = new Set<Root>();

  const run = (root: Root, args: readonly string[]) =>
    exec([TOFU, `-chdir=${rootDirectory(config, root)}`, ...args], {
      env: scrubbedEnv,
      errorCode: 'tofu-failed',
    });

  const init = (root: Root) =>
    Effect.gen(function* () {
      if (initialized.has(root)) return;
      const backend = Object.entries(backendConfig(config, root)).map(
        ([k, v]) => `-backend-config=${k}=${v}`,
      );
      const result = yield* run(root, [
        'init',
        '-input=false',
        '-reconfigure',
        '-lockfile=readonly',
        ...backend,
      ]);
      if (result.code !== 0)
        return yield* Effect.fail(fail('tofu-failed', `init ${root}: ${tofuError(result.stderr)}`));
      initialized.add(root);
    });

  const currentState = (root: Root) =>
    Effect.gen(function* () {
      yield* init(root);
      const result = yield* run(root, ['state', 'pull']);
      if (result.code !== 0)
        return yield* Effect.fail(
          fail('tofu-failed', `state ${root}: ${tofuError(result.stderr)}`),
        );
      if (!result.stdout.trim()) return { serial: 0, lineage: '' };
      const parsed = JSON.parse(result.stdout) as { serial?: number; lineage?: string };
      return { serial: parsed.serial ?? 0, lineage: parsed.lineage ?? '' };
    });

  const fileDigest = (path: string): Effect.Effect<string, CloudError> =>
    Effect.tryPromise({
      try: async () =>
        new Bun.CryptoHasher('sha256').update(await Bun.file(path).arrayBuffer()).digest('hex'),
      catch: () => fail('tofu-failed', 'Could not read the saved plan.'),
    });

  return {
    currentState,
    fileDigest,
    plan: (root, variables, options) =>
      Effect.gen(function* () {
        yield* init(root);
        const id = sha256(`${root}-${Date.now()}-${crypto.randomUUID()}`).slice(0, 12);
        const varFile = `${workDirectory}/${root}-${id}.tfvars.json`;
        const planFile = `${workDirectory}/${root}-${id}.tfplan`;
        yield* Effect.promise(() => Bun.write(varFile, JSON.stringify(variables), { mode: 0o600 }));
        const plan = yield* run(root, [
          'plan',
          '-input=false',
          '-lock-timeout=60s',
          '-detailed-exitcode',
          `-var-file=${varFile}`,
          `-out=${planFile}`,
          ...(options.destroy ? ['-destroy'] : []),
        ]);
        if (plan.code !== 0 && plan.code !== 2) {
          return yield* Effect.fail(fail('tofu-failed', `plan ${root}: ${tofuError(plan.stderr)}`));
        }
        const show = yield* run(root, ['show', '-json', planFile]);
        if (show.code !== 0)
          return yield* Effect.fail(fail('tofu-failed', `show ${root}: ${tofuError(show.stderr)}`));
        const state = yield* currentState(root);
        const result: PlanResult = {
          hasChanges: plan.code === 2,
          planFile,
          planJson: JSON.parse(show.stdout),
          stateSerial: state.serial,
          stateLineage: state.lineage,
        };
        return result;
      }),
    apply: (root, planFile) =>
      Effect.gen(function* () {
        yield* init(root);
        // A saved plan applies exactly what was planned and approved; OpenTofu
        // also refuses it if state changed since planning.
        const result = yield* run(root, ['apply', '-input=false', '-lock-timeout=60s', planFile]);
        if (result.code !== 0)
          return yield* Effect.fail(
            fail('tofu-failed', `apply ${root}: ${tofuError(result.stderr)}`),
          );
      }),
  };
}
