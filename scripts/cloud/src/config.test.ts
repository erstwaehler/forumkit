import { describe, expect, test } from 'bun:test';
import { Glob } from 'bun';
import { Effect, Result } from 'effect';
import { type AccountsFile, opentofuRoot, resolveEnvironment, rootVariables } from './config';
import { testDeployment } from './testing/fakes';

function accounts(dev: string | null, prod: string | null, region = 'eu-central-1'): AccountsFile {
  return {
    schema: 1,
    region,
    environments: {
      dev: { account_id: dev, state_kms_key_arn: null, directory: 'development' },
      prod: { account_id: prod, state_kms_key_arn: null, directory: 'production' },
    },
  };
}

describe('account allow-list', () => {
  test('fails closed when the account is not configured', async () => {
    const result = await Effect.runPromise(
      Effect.result(resolveEnvironment('dev', accounts(null, null), testDeployment())),
    );
    expect(Result.isFailure(result) && result.failure.code).toBe('config');
  });

  test('rejects shared accounts and other regions', async () => {
    const shared = await Effect.runPromise(
      Effect.result(
        resolveEnvironment('dev', accounts('111111111111', '111111111111'), testDeployment()),
      ),
    );
    expect(Result.isFailure(shared) && shared.failure.code).toBe('config');
    const region = await Effect.runPromise(
      Effect.result(
        resolveEnvironment(
          'dev',
          accounts('111111111111', '222222222222', 'eu-west-1'),
          testDeployment(),
        ),
      ),
    );
    expect(Result.isFailure(region) && region.failure.code).toBe('wrong-region');
  });

  test('derives distinct backend buckets and roles per environment', async () => {
    const all = accounts('111111111111', '222222222222');
    const dev = await Effect.runPromise(resolveEnvironment('dev', all, testDeployment()));
    const prod = await Effect.runPromise(resolveEnvironment('prod', all, testDeployment()));
    expect(dev.stateBucket).not.toBe(prod.stateBucket);
    expect(dev.roles.apply).toBe('arn:aws:iam::111111111111:role/forumkit-dev-apply');
    expect(prod.roles.apply).toBe('arn:aws:iam::222222222222:role/forumkit-prod-apply');
    expect(prod.requiresProtectedApproval).toBe(true);
    expect(dev.requiresProtectedApproval).toBe(false);
  });

  test('root variables carry references only, never secret values', async () => {
    const config = await Effect.runPromise(
      resolveEnvironment('dev', accounts('111111111111', '222222222222'), testDeployment()),
    );
    const vars = rootVariables(config, 'app-runtime', {
      app: { mode: 'slim', ingress: false, jobs: false },
    });
    expect(vars['expected_environment']).toBe('dev');
    expect(vars['account_id']).toBe('111111111111');
    expect(JSON.stringify(vars)).not.toMatch(/password|BEGIN|postgres:\/\//i);
  });
});

describe('committed configuration', () => {
  test('no account ID or deployment reference is committed yet', async () => {
    const file = (await Bun.file(`${opentofuRoot}/accounts.json`).json()) as AccountsFile;
    expect(file.environments.dev.account_id).toBeNull();
    expect(file.environments.prod.account_id).toBeNull();
  });

  test('Development and Production roots differ only in settings.tf', async () => {
    for (const root of ['app-persistent', 'app-runtime', 'o11y-persistent', 'o11y-runtime']) {
      const dev = `${opentofuRoot}/environments/development/eu-central-1/${root}`;
      const prod = `${opentofuRoot}/environments/production/eu-central-1/${root}`;
      const devFiles = [...new Glob('*.tf').scanSync(dev)].sort();
      const prodFiles = [...new Glob('*.tf').scanSync(prod)].sort();
      expect(prodFiles).toEqual(devFiles);
      for (const name of devFiles) {
        const a = await Bun.file(`${dev}/${name}`).text();
        const b = await Bun.file(`${prod}/${name}`).text();
        if (name === 'settings.tf') expect(a).not.toBe(b);
        else expect({ root, name, same: a === b }).toEqual({ root, name, same: true });
      }
    }
  });

  test('every root commits the same multi-platform provider lockfile', async () => {
    const roots = [
      ...[
        ...new Glob('environments/*/eu-central-1/*/.terraform.lock.hcl').scanSync({
          cwd: opentofuRoot,
          dot: true,
        }),
      ],
      ...[
        ...new Glob('bootstrap/*/.terraform.lock.hcl').scanSync({ cwd: opentofuRoot, dot: true }),
      ],
    ];
    expect(roots).toHaveLength(10);
    const contents = await Promise.all(roots.map((r) => Bun.file(`${opentofuRoot}/${r}`).text()));
    for (const c of contents) {
      expect(c).toBe(contents[0] ?? '');
      expect(c.match(/"h1:/g)?.length ?? 0).toBeGreaterThanOrEqual(4);
    }
  });

  test('no root uses workspaces or a non-S3 backend', async () => {
    for (const path of new Glob('**/*.tf').scanSync(opentofuRoot)) {
      const text = await Bun.file(`${opentofuRoot}/${path}`).text();
      expect({ path, workspace: text.includes('terraform.workspace') }).toEqual({
        path,
        workspace: false,
      });
      const backend = /backend\s+"([a-z0-9]+)"/.exec(text);
      if (backend) expect({ path, backend: backend[1] }).toEqual({ path, backend: 's3' });
    }
  });
});
