import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { inspect } from '../src/controller';
import type { O11yError } from '../src/errors';
import { manifestKey } from '../src/manifest';
import { capture } from '../src/ops';
import { restore } from '../src/restore';
import { FakeHarness, makeFixture } from './helpers';

describe('manifests are write-once: a second version of the key is never trusted', () => {
  async function withExtraVersion() {
    const fixture = await makeFixture();
    const manifest = await capture(fixture.ctx, 'backup');
    const key = manifestKey('forumkit-o11y', 'dev', manifest.backup_id);
    expect(await fixture.archive.versions(key)).toHaveLength(1);
    // A second version appears under the manifest key (as a stray PutObject on a versioned bucket would create).
    const directory = join(fixture.ctx.layout.archive, 'objects', encodeURIComponent(key));
    await Bun.write(join(directory, 'v-intruder.meta.json'), '{}');
    return { fixture, manifest, key };
  }

  it('restore refuses it with an integrity error before reading any asset', async () => {
    const { fixture, manifest } = await withExtraVersion();
    const error = await restore(fixture.ctx, new FakeHarness(), {
      manifestId: manifest.backup_id,
    }).then(
      () => undefined,
      (e: unknown) => e as O11yError,
    );
    expect(error?.kind).toBe('integrity');
    expect(error?.code).toBe('manifest_versions');
    expect(error?.exitCode).toBe(5);
  });

  it('inspect reports it as neither complete nor verified, so Cloud can never adopt it', async () => {
    const { fixture, manifest } = await withExtraVersion();
    const observation = await inspect(fixture.ctx);
    expect(observation.manifests.find((m) => m.id === manifest.backup_id)).toEqual({
      id: manifest.backup_id,
      operationId: '',
      instanceId: '',
      volumeIds: [],
      complete: false,
      verified: false,
    });
  });

  it('a normal published manifest has exactly one version and still restores', async () => {
    const fixture = await makeFixture();
    const manifest = await capture(fixture.ctx, 'backup');
    const report = await restore(fixture.ctx, new FakeHarness(), {
      manifestId: manifest.backup_id,
    });
    expect(report.passed).toBe(true);
  });
});
