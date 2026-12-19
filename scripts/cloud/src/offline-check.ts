import { Glob } from 'bun';
import { Effect, Result } from 'effect';
import { exec } from './adapters/process';
import { opentofuRoot } from './config';
import { type CloudError, fail } from './types';

/**
 * Offline OpenTofu checks: fmt, init without a backend, validate, and
 * `tofu test` with mocked providers, for every module and root.
 *
 * AWS credentials and profiles are removed from the environment and EC2
 * metadata lookups are disabled, so a check can never reach an account. The
 * only network access is the provider download from the OpenTofu registry,
 * verified against the committed lockfile hashes.
 */

const TOFU = Bun.env['FORUMKIT_TOFU'] ?? 'tofu';

const offlineEnv: Record<string, string | undefined> = {
  AWS_EC2_METADATA_DISABLED: 'true',
  AWS_CONFIG_FILE: '/dev/null',
  AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
  TF_WORKSPACE: undefined,
  TF_CLI_ARGS: undefined,
};
for (const key of Object.keys(Bun.env)) {
  if (key.startsWith('AWS_') && !(key in offlineEnv)) offlineEnv[key] = undefined;
}

function tofu(dir: string, args: readonly string[]) {
  return exec([TOFU, `-chdir=${dir}`, ...args, '-no-color'], {
    env: offlineEnv,
    errorCode: 'tofu-failed',
  });
}

function step(
  label: string,
  dir: string,
  args: readonly string[],
): Effect.Effect<string, CloudError> {
  return Effect.gen(function* () {
    const result = yield* tofu(dir, args);
    if (result.code !== 0) {
      const detail = `${result.stdout}\n${result.stderr}`
        .split('\n')
        .filter((l) => /Error|fail|error/i.test(l))
        .slice(0, 12);
      return yield* Effect.fail(
        fail(
          'tofu-failed',
          `${label}: ${dir.replace(`${opentofuRoot}/`, '')}\n${detail.join('\n')}`,
        ),
      );
    }
    const summary = result.stdout.split('\n').find((l) => /^(Success!|Failure!)/.test(l));
    return summary ? `${label}: ${summary}` : `${label}: ok`;
  });
}

const program = Effect.gen(function* () {
  const lines: string[] = [];
  yield* step('fmt', opentofuRoot, ['fmt', '-check', '-recursive']);
  lines.push('fmt -check -recursive: ok');

  const modules = [...new Glob('modules/*/versions.tf').scanSync(opentofuRoot)]
    .map((p) => p.replace('/versions.tf', ''))
    .sort();
  const roots = [
    ...new Glob('bootstrap/*/versions.tf').scanSync(opentofuRoot),
    ...new Glob('environments/*/eu-central-1/*/versions.tf').scanSync(opentofuRoot),
  ]
    .map((p) => p.replace('/versions.tf', ''))
    .sort();

  for (const relative of [...modules, ...roots]) {
    const dir = `${opentofuRoot}/${relative}`;
    const isRoot = !relative.startsWith('modules/');
    yield* step('init', dir, [
      'init',
      '-backend=false',
      '-input=false',
      ...(isRoot ? ['-lockfile=readonly'] : []),
    ]);
    const validate = yield* step('validate', dir, ['validate']);
    const hasTests = [...new Glob('tests/*.tftest.hcl').scanSync(dir)].length > 0;
    const test = hasTests ? yield* step('test', dir, ['test']) : 'test: none';
    // Only roots commit a lockfile; module lockfiles are transient test artifacts.
    if (!isRoot) yield* exec(['rm', '-f', `${dir}/.terraform.lock.hcl`]);
    lines.push(
      `${relative.padEnd(52)} ${validate.replace('validate: ', '')} | ${test.replace('test: ', '')}`,
    );
  }
  return lines.join('\n');
});

if (import.meta.main) {
  const result = await Effect.runPromise(Effect.result(program));
  if (Result.isSuccess(result)) console.log(result.success);
  else {
    console.error(result.failure.message);
    process.exit(1);
  }
}
