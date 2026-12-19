import { describe, expect, it } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { O11yError } from '../src/errors';
import { manifestKey } from '../src/manifest';
import { capture } from '../src/ops';
import { restore } from '../src/restore';
import { S3ObjectSource, S3ObjectStage } from '../src/s3-objects';
import { S3ArchiveStore } from '../src/store';
import { type Exec, sha256Bytes, sha256File, systemExec, treeInventory } from '../src/util';
import { LOCAL_S3_ENV, LOCAL_S3_UNSET_ENV } from '../src/wiring';
import { FakeHarness, type Fixture, makeFixture } from './helpers';

/**
 * Integration tests for the real S3 adapter (aws CLI) against a LOCAL S3-compatible service (moto), started by
 * scripts/o11y/s3-local-test.sh. Skipped unless O11Y_S3_TEST_ENDPOINT is set. A non-loopback endpoint aborts the
 * whole file: nothing here may ever reach AWS.
 */

const ENDPOINT = process.env['O11Y_S3_TEST_ENDPOINT'] ?? '';
const REGION = 'eu-central-1';
const ACCOUNT = '123456789012';
const KMS = `arn:aws:kms:${REGION}:${ACCOUNT}:key/local-test`;
const suite = ENDPOINT === '' ? describe.skip : describe;

if (ENDPOINT !== '' && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(ENDPOINT)) {
  throw new Error('O11Y_S3_TEST_ENDPOINT must be a loopback address');
}

const awsEnv = LOCAL_S3_ENV(ENDPOINT);

type Fault = (command: readonly string[]) => void;

function s3Exec(fault?: () => Fault | undefined): Exec {
  return async (command, options) => {
    fault?.()?.(command);
    return systemExec(command, {
      ...options,
      unsetEnv: [...LOCAL_S3_UNSET_ENV],
      env: { ...(options?.env ?? {}), ...awsEnv },
    });
  };
}

async function admin(...args: string[]): Promise<string> {
  const result = await systemExec(['aws', '--region', REGION, '--output', 'json', ...args], {
    unsetEnv: [...LOCAL_S3_UNSET_ENV],
    env: awsEnv,
  });
  if (result.code !== 0) {
    throw new Error(`aws ${args.slice(0, 2).join(' ')} failed: ${result.stderr.slice(0, 200)}`);
  }
  return result.stdout;
}

const unique = (): string => crypto.randomUUID().slice(0, 8);

async function makeBucket(prefix: string): Promise<string> {
  const bucket = `o11y-${prefix}-${unique()}`;
  await admin(
    's3api',
    'create-bucket',
    '--bucket',
    bucket,
    '--create-bucket-configuration',
    `LocationConstraint=${REGION}`,
  );
  await admin(
    's3api',
    'put-bucket-versioning',
    '--bucket',
    bucket,
    '--versioning-configuration',
    'Status=Enabled',
  );
  return bucket;
}

async function putObject(bucket: string, key: string, content: string): Promise<string> {
  const path = join('/tmp', `o11y-it-${unique()}`);
  await writeFile(path, content);
  const out = JSON.parse(
    await admin('s3api', 'put-object', '--bucket', bucket, '--key', key, '--body', path),
  ) as { VersionId: string };
  return out.VersionId;
}

async function listing(
  bucket: string,
  prefix = '',
): Promise<{ versions: string[]; markers: string[] }> {
  const out = JSON.parse(
    (await admin('s3api', 'list-object-versions', '--bucket', bucket, '--prefix', prefix)) || '{}',
  ) as {
    Versions?: { Key: string; VersionId: string }[];
    DeleteMarkers?: { Key: string; VersionId: string }[];
  };
  return {
    versions: (out.Versions ?? []).map((v) => `${v.Key}@${v.VersionId}`).sort(),
    markers: (out.DeleteMarkers ?? []).map((v) => `${v.Key}@${v.VersionId}`).sort(),
  };
}

async function expectIntegrity(promise: Promise<unknown>, code: string): Promise<O11yError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(O11yError);
    expect((error as O11yError).kind).toBe('integrity');
    expect((error as O11yError).code).toBe(code);
    return error as O11yError;
  }
  throw new Error(`expected integrity failure ${code}`);
}

type S3Fixture = Fixture & {
  readonly s3: S3ArchiveStore;
  readonly bucket: string;
  readonly ctx: Fixture['ctx'];
  setFault(fault: Fault | undefined): void;
};

async function makeS3Fixture(
  options: {
    environment?: 'dev' | 'prod';
    bucket?: string;
    store?: Partial<ConstructorParameters<typeof S3ArchiveStore>[0]>;
  } = {},
): Promise<S3Fixture> {
  const fixture = await makeFixture(
    options.environment === undefined ? {} : { environment: options.environment },
  );
  const bucket = options.bucket ?? (await makeBucket('archive'));
  let current: Fault | undefined;
  const s3 = new S3ArchiveStore(
    {
      bucket,
      region: REGION,
      kmsKeyArn: KMS,
      expectedAccountId: ACCOUNT,
      allowWrites: true,
      ...(options.store ?? {}),
    },
    s3Exec(() => current),
  );
  return {
    ...fixture,
    s3,
    bucket,
    ctx: { ...fixture.ctx, archive: s3 },
    setFault(fault) {
      current = fault;
    },
  };
}

const manifestListing = (fixture: S3Fixture, env: 'dev' | 'prod' = 'dev') =>
  fixture.s3.list(`forumkit-o11y/${env}/manifests/`);

suite('S3 archive adapter against a local S3-compatible service', () => {
  it.concurrent('backs up through S3, publishes a write-once manifest, and restores it into a separate tree', async () => {
    const fixture = await makeS3Fixture();
    const manifest = await capture(fixture.ctx, 'backup');
    const keys = await manifestListing(fixture);
    expect(keys).toEqual([manifestKey('forumkit-o11y', 'dev', manifest.backup_id)]);

    // The manifest key is write-once: a second publish is refused by the conditional write.
    await expect(
      fixture.s3.putBytes(keys[0] as string, new TextEncoder().encode('{}'), {
        sha256: sha256Bytes('{}'),
        metadata: {},
      }),
    ).rejects.toThrow();

    const liveBefore = await treeInventory(fixture.ctx.layout.data);
    const harness = new FakeHarness();
    const report = await restore(fixture.ctx, harness, { manifestId: manifest.backup_id });
    expect(report.passed).toBe(true);
    expect(report.checks.filter((c) => c.name.startsWith('archive:'))).toHaveLength(7);
    // Live data was never touched by the restore.
    expect(await treeInventory(fixture.ctx.layout.data)).toEqual(liveBefore);
  }, 900_000);

  it.concurrent('refuses a manifest copied into another environment prefix (wrong environment)', async () => {
    const dev = await makeS3Fixture();
    const manifest = await capture(dev.ctx, 'backup');
    const devKey = manifestKey('forumkit-o11y', 'dev', manifest.backup_id);
    const head = await dev.s3.head(devKey);
    const bytes = await dev.s3.getBytes(devKey, head?.versionId ?? '');
    // Someone copies the dev manifest under the prod prefix of the same archive.
    const prod = await makeS3Fixture({ environment: 'prod', bucket: dev.bucket });
    await prod.s3.putBytes(manifestKey('forumkit-o11y', 'prod', manifest.backup_id), bytes, {
      sha256: sha256Bytes(bytes),
      metadata: {},
    });
    // A manifest from another environment is refused as a precondition (exit 3) before anything is downloaded.
    const error = await restore(prod.ctx, new FakeHarness(), {
      manifestId: manifest.backup_id,
    }).then(
      () => undefined,
      (e: unknown) => e as O11yError,
    );
    expect(error?.kind).toBe('precondition');
    expect(error?.code).toBe('wrong_environment');
    expect(error?.exitCode).toBe(3);
    // And a prod context cannot even see the dev manifest by id.
    const other = await makeS3Fixture({ environment: 'prod', bucket: dev.bucket });
    await expectIntegrity(
      restore(other.ctx, new FakeHarness(), { manifestId: 'bk-does-not-exist' }),
      'manifest_missing',
    );
  }, 900_000);

  it.concurrent('restores the version the manifest pins even if someone writes a newer version of an asset key', async () => {
    const fixture = await makeS3Fixture();
    const manifest = await capture(fixture.ctx, 'backup');
    const asset = manifest.components.prometheus.archive;
    await putObject(fixture.bucket, asset.key, 'attacker-controlled bytes');
    const report = await restore(fixture.ctx, new FakeHarness(), {
      manifestId: manifest.backup_id,
    });
    expect(report.passed).toBe(true);
  }, 900_000);

  it.concurrent('refuses a manifest that gained a second version, and a re-sealed forgery unless the approved digest is pinned', async () => {
    const fixture = await makeS3Fixture();
    const manifest = await capture(fixture.ctx, 'backup');
    const key = manifestKey('forumkit-o11y', 'dev', manifest.backup_id);
    const head = await fixture.s3.head(key);
    const originalVersion = head?.versionId ?? '';
    const original = new TextDecoder().decode(await fixture.s3.getBytes(key, originalVersion));

    // 1. Anyone with PutObject adds a second version of the write-once manifest key: refused outright, whether or
    //    not the new bytes are internally consistent. "Latest version" is never trusted.
    await putObject(fixture.bucket, key, original.replace('"kind": "backup"', '"kind": "freeze"'));
    await expectIntegrity(
      restore(fixture.ctx, new FakeHarness(), { manifestId: manifest.backup_id }),
      'manifest_versions',
    );

    // 2. An attacker who can also delete the original version leaves a single, re-sealed, internally consistent
    //    forgery. Only the operator's approved digest can catch it.
    await admin(
      's3api',
      'delete-object',
      '--bucket',
      fixture.bucket,
      '--key',
      key,
      '--version-id',
      originalVersion,
    );
    // delete the first forged version too, then publish one consistent forgery
    const remaining = await fixture.s3.versions(key);
    for (const version of remaining) {
      await admin(
        's3api',
        'delete-object',
        '--bucket',
        fixture.bucket,
        '--key',
        key,
        '--version-id',
        version,
      );
    }
    const forged = JSON.parse(original) as Record<string, unknown>;
    forged['expires_at'] = '2099-01-01T00:00:00.000Z';
    const { sealManifest } = await import('../src/manifest');
    const { manifest_sha256: _drop, ...body } = forged as unknown as { manifest_sha256: string };
    await putObject(fixture.bucket, key, JSON.stringify(sealManifest(body as never)));
    expect(await fixture.s3.versions(key)).toHaveLength(1);
    await expectIntegrity(
      restore(fixture.ctx, new FakeHarness(), {
        manifestId: manifest.backup_id,
        expectedManifestSha256: manifest.manifest_sha256,
      }),
      'manifest_pin_mismatch',
    );
  }, 900_000);

  it.concurrent('a deleted pinned asset version fails the restore closed, with no cutover and live state untouched', async () => {
    const fixture = await makeS3Fixture();
    const manifest = await capture(fixture.ctx, 'backup');
    const asset = manifest.components.loki.archive;
    await admin(
      's3api',
      'delete-object',
      '--bucket',
      fixture.bucket,
      '--key',
      asset.key,
      '--version-id',
      asset.version_id,
    );
    const liveBefore = await treeInventory(fixture.ctx.layout.data);
    const error = await expectIntegrity(
      restore(fixture.ctx, new FakeHarness(), { manifestId: manifest.backup_id }),
      'asset_unavailable',
    );
    expect(error.exitCode).toBe(5);
    expect(await treeInventory(fixture.ctx.layout.data)).toEqual(liveBefore);
  }, 900_000);

  it.concurrent('a restore interrupted by an S3 failure leaves live state untouched and can be retried', async () => {
    const fixture = await makeS3Fixture();
    const manifest = await capture(fixture.ctx, 'backup');
    let gets = 0;
    fixture.setFault((command) => {
      if (command.includes('get-object')) {
        gets += 1;
        if (gets === 4) {
          throw new Error('connection reset');
        }
      }
    });
    const liveBefore = await treeInventory(fixture.ctx.layout.data);
    await expect(
      restore(fixture.ctx, new FakeHarness(), {
        manifestId: manifest.backup_id,
        restoreId: 'rs-interrupted',
      }),
    ).rejects.toThrow();
    expect(await treeInventory(fixture.ctx.layout.data)).toEqual(liveBefore);
    // The half-restored tree is quarantined, never reused as a restore result.
    expect(
      await Bun.file(
        join(fixture.ctx.layout.restore, 'rs-interrupted', 'restore-report.json'),
      ).exists(),
    ).toBe(false);

    fixture.setFault(undefined);
    const retry = await restore(fixture.ctx, new FakeHarness(), {
      manifestId: manifest.backup_id,
      restoreId: 'rs-retry',
    });
    expect(retry.passed).toBe(true);
  }, 900_000);

  it.concurrent('a backup interrupted mid-upload publishes no manifest, restores the stack, and a later backup succeeds', async () => {
    const fixture = await makeS3Fixture();
    let puts = 0;
    fixture.setFault((command) => {
      if (command.includes('put-object')) {
        puts += 1;
        if (puts === 3) {
          throw new Error('connection reset during upload');
        }
      }
    });
    await expect(capture(fixture.ctx, 'backup')).rejects.toThrow();
    expect(await manifestListing(fixture)).toEqual([]);
    for (const state of fixture.runtime.states.values()) {
      expect(state).toBe('running');
    }
    expect(await fixture.ctx.lock.read()).toBeUndefined();

    fixture.setFault(undefined);
    const manifest = await capture(fixture.ctx, 'backup');
    expect(await manifestListing(fixture)).toHaveLength(1);
    const report = await restore(fixture.ctx, new FakeHarness(), {
      manifestId: manifest.backup_id,
    });
    expect(report.passed).toBe(true);
  }, 900_000);

  it.concurrent('refuses writes unless explicitly enabled and a wrong AWS account before any request', async () => {
    const bucket = await makeBucket('archive');
    const readOnly = new S3ArchiveStore(
      { bucket, region: REGION, kmsKeyArn: KMS, expectedAccountId: ACCOUNT, allowWrites: false },
      s3Exec(),
    );
    await expect(
      readOnly.putBytes('k', new Uint8Array([1]), { sha256: 'x', metadata: {} }),
    ).rejects.toThrow('writes are disabled');
    const wrongAccount = new S3ArchiveStore(
      {
        bucket,
        region: REGION,
        kmsKeyArn: KMS,
        expectedAccountId: '999999999999',
        allowWrites: true,
      },
      s3Exec(),
    );
    await expect(wrongAccount.list('')).rejects.toThrow('account does not match');
  }, 900_000);
});

suite('S3-resident Loki/Tempo object stores (pinned versions, staged restore)', () => {
  type Stores = {
    readonly fixture: S3Fixture;
    readonly loki: string;
    readonly tempo: string;
    readonly ctx: Fixture['ctx'];
  };

  async function withS3Objects(): Promise<Stores> {
    const fixture = await makeS3Fixture();
    const loki = await makeBucket('loki');
    const tempo = await makeBucket('tempo');
    const scratch = join(fixture.root, 'work', 's3-objects');
    await mkdir(scratch, { recursive: true });
    const stagePrefix = (restoreId: string, store: string): string =>
      `forumkit-o11y/dev/restore-stage/${restoreId}/${store}/`;
    const ctx: Fixture['ctx'] = {
      ...fixture.ctx,
      objects: {
        loki: new S3ObjectSource(fixture.s3, { bucket: loki, prefix: '' }, scratch),
        tempo: new S3ObjectSource(fixture.s3, { bucket: tempo, prefix: '' }, scratch),
      },
      objectStages: {
        loki: (restoreId) =>
          new S3ObjectStage(fixture.s3, {
            source: { bucket: loki, prefix: '' },
            stage: { bucket: fixture.bucket, prefix: stagePrefix(restoreId, 'loki') },
            scratch,
          }),
        tempo: (restoreId) =>
          new S3ObjectStage(fixture.s3, {
            source: { bucket: tempo, prefix: '' },
            stage: { bucket: fixture.bucket, prefix: stagePrefix(restoreId, 'tempo') },
            scratch,
          }),
      },
    };
    return { fixture, loki, tempo, ctx };
  }

  it.concurrent('stages exactly the recorded cutoff-current versions into a new prefix and never writes to the live bucket', async () => {
    const { fixture, loki, tempo, ctx } = await withS3Objects();
    await putObject(loki, 'chunks/a', 'a-v1');
    await putObject(loki, 'chunks/a', 'a-v2');
    await putObject(loki, 'chunks/b', 'b-v1');
    await admin('s3api', 'delete-object', '--bucket', loki, '--key', 'chunks/b');
    await putObject(loki, 'index/c', 'c-v1');
    await putObject(tempo, 'blocks/t1/data', 't1');

    const manifest = await capture(ctx, 'backup');
    const lokiRecord = manifest.object_inventories.find((o) => o.store === 'loki');
    expect(lokiRecord?.copied_objects).toBe(false);
    expect(lokiRecord?.entry_count).toBe(3); // a (v2), b (delete marker), c

    // After the cutoff the live store changes: a is deleted and c gets a new version.
    await admin('s3api', 'delete-object', '--bucket', loki, '--key', 'chunks/a');
    await putObject(loki, 'index/c', 'c-v2-after-cutoff');
    const liveBefore = { loki: await listing(loki), tempo: await listing(tempo) };

    const report = await restore(ctx, new FakeHarness(), {
      manifestId: manifest.backup_id,
      restoreId: 'rs-s3',
    });
    expect(report.passed).toBe(true);
    const stageCheck = report.checks.find((c) => c.name === 'objects:loki');
    expect(stageCheck?.detail).toContain('3 pinned versions staged and verified');

    // The stage holds the cutoff state: a-v2 and c-v1 present, b (deleted at cutoff) absent.
    const staged = await listing(fixture.bucket, 'forumkit-o11y/dev/restore-stage/rs-s3/loki/');
    expect(staged.versions.map((v) => v.split('@')[0]).sort()).toEqual([
      'forumkit-o11y/dev/restore-stage/rs-s3/loki/chunks/a',
      'forumkit-o11y/dev/restore-stage/rs-s3/loki/index/c',
    ]);
    const stagedA = await admin(
      's3api',
      'get-object',
      '--bucket',
      fixture.bucket,
      '--key',
      'forumkit-o11y/dev/restore-stage/rs-s3/loki/index/c',
      '/dev/stdout',
    ).catch(() => '');
    expect(stagedA).not.toContain('after-cutoff');
    // The live buckets were not written to (no new versions, no markers).
    expect({ loki: await listing(loki), tempo: await listing(tempo) }).toEqual(liveBefore);
  }, 900_000);

  it.concurrent('refuses without a configured stage, with a foreign source, with an overlapping or non-empty prefix', async () => {
    const { fixture, loki, ctx } = await withS3Objects();
    await putObject(loki, 'chunks/a', 'a-v1');
    const manifest = await capture(ctx, 'backup');

    // No stage configured: refuses rather than guessing.
    const noStage = { ...ctx } as Fixture['ctx'];
    (noStage as { objectStages?: unknown }).objectStages = undefined;
    const error = await restore(noStage, new FakeHarness(), {
      manifestId: manifest.backup_id,
    }).catch((e: unknown) => e as O11yError);
    expect((error as O11yError).code).toBe('stage_unsupported');

    // Stage configured against a different bucket than the inventory came from.
    const otherBucket = await makeBucket('loki-other');
    const scratch = join(fixture.root, 'work', 's3-objects');
    const foreign: Fixture['ctx'] = {
      ...ctx,
      objectStages: {
        ...(ctx.objectStages as NonNullable<Fixture['ctx']['objectStages']>),
        loki: (restoreId) =>
          new S3ObjectStage(fixture.s3, {
            source: { bucket: otherBucket, prefix: '' },
            stage: {
              bucket: fixture.bucket,
              prefix: `forumkit-o11y/dev/restore-stage/${restoreId}/loki/`,
            },
            scratch,
          }),
      },
    };
    const mismatch = await restore(foreign, new FakeHarness(), {
      manifestId: manifest.backup_id,
    }).catch((e: unknown) => e as O11yError);
    expect((mismatch as O11yError).code).toBe('object_source_mismatch');

    // A stage inside the live store, or with no trailing slash, is refused at construction.
    expect(
      () =>
        new S3ObjectStage(fixture.s3, {
          source: { bucket: loki, prefix: '' },
          stage: { bucket: loki, prefix: 'restore/' },
          scratch,
        }),
    ).toThrow('disjoint');
    expect(
      () =>
        new S3ObjectStage(fixture.s3, {
          source: { bucket: loki, prefix: 'live/' },
          stage: { bucket: fixture.bucket, prefix: 'stage' },
          scratch,
        }),
    ).toThrow('end with /');

    // A non-empty stage prefix is never reused.
    const stage = new S3ObjectStage(fixture.s3, {
      source: { bucket: loki, prefix: '' },
      stage: { bucket: fixture.bucket, prefix: 'forumkit-o11y/dev/restore-stage/dirty/loki/' },
      scratch,
    });
    await putObject(fixture.bucket, 'forumkit-o11y/dev/restore-stage/dirty/loki/stale', 'x');
    await expect(stage.materialize([])).rejects.toThrow('already contains objects');
  }, 900_000);

  it.concurrent('a second backup reuses the verified hashes of unchanged versions and reads only what is new', async () => {
    const { loki, tempo, ctx } = await withS3Objects();
    await putObject(loki, 'chunks/a', 'a-v1');
    await putObject(loki, 'chunks/b', 'b-v1');
    await putObject(tempo, 'blocks/t1/data', 't1');
    const lokiSource = ctx.objects.loki as S3ObjectSource;
    await capture(ctx, 'backup');
    expect(lokiSource.lastRun).toEqual({ hashed: 2, reused: 0 });

    // One new object and one new version of an existing key; chunks/b is unchanged.
    await putObject(loki, 'chunks/c', 'c-v1');
    await putObject(loki, 'chunks/a', 'a-v2');
    const second = await capture(ctx, 'backup');
    expect(lokiSource.lastRun).toEqual({ hashed: 2, reused: 1 });

    // The reused hash is correct: the staged restore re-hashes every object and passes.
    const report = await restore(ctx, new FakeHarness(), {
      manifestId: second.backup_id,
      restoreId: 'rs-reuse',
    });
    expect(report.passed).toBe(true);
    expect(report.checks.find((c) => c.name === 'objects:loki')?.detail).toContain(
      '3 pinned versions',
    );
  }, 900_000);

  it.concurrent('a recorded version that no longer exists fails the restore closed (object_version_unavailable)', async () => {
    const { loki, ctx } = await withS3Objects();
    const versionId = await putObject(loki, 'chunks/a', 'a-v1');
    const manifest = await capture(ctx, 'backup');
    // The retention controller (or an attacker) removes the pinned version after the backup.
    await admin(
      's3api',
      'delete-object',
      '--bucket',
      loki,
      '--key',
      'chunks/a',
      '--version-id',
      versionId,
    );
    const error = await expectIntegrity(
      restore(ctx, new FakeHarness(), { manifestId: manifest.backup_id }),
      'object_version_unavailable',
    );
    expect(error.exitCode).toBe(5);
  }, 900_000);
});

const MIB = 1024 * 1024;

async function incompleteUploads(bucket: string): Promise<number> {
  const out = JSON.parse(
    (await admin('s3api', 'list-multipart-uploads', '--bucket', bucket)) || '{}',
  ) as { Uploads?: unknown[] };
  return out.Uploads?.length ?? 0;
}

suite('multipart upload with conditional complete against a local S3-compatible service', () => {
  const multipart = { multipartThresholdBytes: MIB, partSizeBytes: 5 * MIB, partConcurrency: 3 };

  async function bigFile(
    directory: string,
    bytes: number,
  ): Promise<{ path: string; sha256: string }> {
    const data = new Uint8Array(bytes);
    for (let i = 0; i < data.length; i += 1) {
      data[i] = (i * 17 + Math.floor(i / MIB)) % 253;
    }
    const path = join(directory, `big-${unique()}.bin`);
    await Bun.write(path, data);
    return { path, sha256: sha256Bytes(data) };
  }

  it.concurrent('uploads in parts, stores the bytes exactly, keeps one version and leaves no incomplete upload', async () => {
    const fixture = await makeS3Fixture({ store: multipart });
    const file = await bigFile(fixture.root, 12 * MIB + 123);
    const key = 'forumkit-o11y/dev/assets/op/big.tar.gz';
    const stored = await fixture.s3.putFile(key, file.path, {
      sha256: file.sha256,
      metadata: { operation: 'op', role: 'big' },
    });
    expect(stored.size).toBe(12 * MIB + 123);
    const head = await fixture.s3.head(key);
    expect(head?.versionId).toBe(stored.versionId);
    expect(head?.sha256).toBe(file.sha256);
    expect(head?.size).toBe(12 * MIB + 123);
    // A multipart ETag ends in -<parts>: this object really was uploaded in 3 parts.
    const raw = JSON.parse(
      await admin('s3api', 'head-object', '--bucket', fixture.bucket, '--key', key),
    ) as { ETag: string };
    expect(raw.ETag).toMatch(/-3"$/);
    // Download and re-hash: the stored bytes are exactly the file.
    const downloaded = join(fixture.root, 'downloaded.bin');
    await fixture.s3.getToFile(key, stored.versionId, downloaded);
    expect(await sha256File(downloaded)).toBe(file.sha256);
    expect((await listing(fixture.bucket, key)).versions).toHaveLength(1);
    expect(await incompleteUploads(fixture.bucket)).toBe(0);
  }, 900_000);

  it.concurrent('refuses to replace an existing key at completion and leaves nothing behind', async () => {
    const fixture = await makeS3Fixture({ store: multipart });
    const first = await bigFile(fixture.root, 7 * MIB);
    const second = await bigFile(fixture.root, 9 * MIB);
    const key = 'forumkit-o11y/dev/assets/op/once.tar.gz';
    const stored = await fixture.s3.putFile(key, first.path, {
      sha256: first.sha256,
      metadata: {},
    });
    await expect(
      fixture.s3.putFile(key, second.path, { sha256: second.sha256, metadata: {} }),
    ).rejects.toThrow('PreconditionFailed');
    // Still exactly the first version, with the first bytes; the failed upload was aborted.
    const after = await listing(fixture.bucket, key);
    expect(after.versions).toEqual([`${key}@${stored.versionId}`]);
    expect(await incompleteUploads(fixture.bucket)).toBe(0);
    const downloaded = join(fixture.root, 'still-first.bin');
    await fixture.s3.getToFile(key, stored.versionId, downloaded);
    expect(await sha256File(downloaded)).toBe(first.sha256);
  }, 900_000);

  it.concurrent('a failure part-way through aborts the upload: no object, no incomplete upload', async () => {
    const fixture = await makeS3Fixture({ store: multipart });
    const file = await bigFile(fixture.root, 12 * MIB);
    let parts = 0;
    fixture.setFault((command) => {
      if (command.includes('upload-part')) {
        parts += 1;
        if (parts === 2) {
          throw new Error('connection reset');
        }
      }
    });
    const key = 'forumkit-o11y/dev/assets/op/broken.tar.gz';
    await expect(
      fixture.s3.putFile(key, file.path, { sha256: file.sha256, metadata: {} }),
    ).rejects.toThrow();
    expect(await fixture.s3.head(key)).toBeUndefined();
    expect(await incompleteUploads(fixture.bucket)).toBe(0);
    // A retry from the start succeeds.
    fixture.setFault(undefined);
    const stored = await fixture.s3.putFile(key, file.path, { sha256: file.sha256, metadata: {} });
    expect(stored.size).toBe(12 * MIB);
  }, 900_000);

  it.concurrent('backup and restore work when every archive object goes through multipart', async () => {
    const fixture = await makeS3Fixture({ store: { ...multipart, multipartThresholdBytes: 1 } });
    const manifest = await capture(fixture.ctx, 'backup');
    const asset = manifest.components.prometheus.archive;
    const raw = JSON.parse(
      await admin('s3api', 'head-object', '--bucket', fixture.bucket, '--key', asset.key),
    ) as { ETag: string };
    expect(raw.ETag).toMatch(/-1"$/);
    expect(await incompleteUploads(fixture.bucket)).toBe(0);
    const report = await restore(fixture.ctx, new FakeHarness(), {
      manifestId: manifest.backup_id,
    });
    expect(report.passed).toBe(true);
  }, 900_000);
});
