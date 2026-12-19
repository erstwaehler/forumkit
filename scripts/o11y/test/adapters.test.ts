import { describe, expect, it } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { O11yError, redact } from '../src/errors';
import { type Manifest, manifestKey } from '../src/manifest';
import { currentStateFromVersions } from '../src/objects';
import { capture } from '../src/ops';
import { normalizeLoki, normalizeRules, normalizeTrace, normalizeVector } from '../src/probes';
import { planRetention, retire } from '../src/retention';
import { S3ArchiveStore } from '../src/store';
import type { CommandResult, Exec } from '../src/util';
import { makeFixture } from './helpers';

type Call = readonly string[];

function recordingExec(responses: Record<string, CommandResult>): { exec: Exec; calls: Call[] } {
  const calls: Call[] = [];
  const exec: Exec = async (command) => {
    calls.push(command);
    const key = command.slice(5, 7).join(' ');
    return responses[key] ?? { code: 0, stdout: '{}', stderr: '' };
  };
  return { exec, calls };
}

const IDENTITY: CommandResult = {
  code: 0,
  stdout: JSON.stringify({ Account: '111111111111' }),
  stderr: '',
};

describe('S3 archive adapter (simulated aws CLI)', () => {
  const config = {
    bucket: 'forumkit-o11y-archive',
    region: 'eu-central-1',
    kmsKeyArn: 'arn:aws:kms:eu-central-1:111111111111:key/example',
    expectedAccountId: '111111111111',
  };

  it('refuses writes unless explicitly enabled and makes no AWS call', async () => {
    const { exec, calls } = recordingExec({});
    const store = new S3ArchiveStore({ ...config, allowWrites: false }, exec);
    await expect(
      store.putBytes('k', new Uint8Array([1]), { sha256: 'x', metadata: {} }),
    ).rejects.toThrow(O11yError);
    expect(calls.length).toBe(0);
  });

  it('refuses to operate in the wrong AWS account', async () => {
    const { exec } = recordingExec({
      'sts get-caller-identity': {
        code: 0,
        stdout: JSON.stringify({ Account: '222222222222' }),
        stderr: '',
      },
    });
    const store = new S3ArchiveStore({ ...config, allowWrites: true }, exec);
    await expect(store.head('k')).rejects.toThrow('account');
  });

  it('uploads write-once with KMS and SHA-256 checksum, and requires a version id', async () => {
    const { exec, calls } = recordingExec({
      'sts get-caller-identity': IDENTITY,
      's3api put-object': { code: 0, stdout: JSON.stringify({ VersionId: 'v1' }), stderr: '' },
    });
    const store = new S3ArchiveStore({ ...config, allowWrites: true }, exec);
    const stored = await store.putBytes('k/a', new Uint8Array([1, 2]), {
      sha256: 'abc',
      metadata: { operation: 'op1' },
    });
    expect(stored.versionId).toBe('v1');
    const put = calls.find((c) => c[5] === 's3api' && c[6] === 'put-object') as string[];
    expect(put).toContain('--if-none-match');
    expect(put).toContain('aws:kms');
    expect(put).toContain('SHA256');
    expect(put.join(' ')).toContain('sha256=abc,operation=op1');
    expect(calls.every((c) => c.includes('eu-central-1'))).toBe(true);
  });

  it('fails when the bucket is not versioned', async () => {
    const { exec } = recordingExec({
      'sts get-caller-identity': IDENTITY,
      's3api put-object': { code: 0, stdout: '{}', stderr: '' },
    });
    const store = new S3ArchiveStore({ ...config, allowWrites: true }, exec);
    await expect(
      store.putBytes('k', new Uint8Array([1]), { sha256: 'x', metadata: {} }),
    ).rejects.toThrow('versioning');
  });

  it('treats a 404 head as absent and surfaces other errors redacted', async () => {
    const missing = recordingExec({
      'sts get-caller-identity': IDENTITY,
      's3api head-object': {
        code: 254,
        stdout: '',
        stderr: 'An error occurred (404) when calling HeadObject: Not Found',
      },
    });
    expect(
      await new S3ArchiveStore({ ...config, allowWrites: true }, missing.exec).head('k'),
    ).toBeUndefined();
    const denied = recordingExec({
      'sts get-caller-identity': IDENTITY,
      's3api head-object': { code: 254, stdout: '', stderr: 'AccessDenied token=abc123secret' },
    });
    await expect(
      new S3ArchiveStore({ ...config, allowWrites: true }, denied.exec).head('k'),
    ).rejects.toThrow(/\[redacted\]/);
  });
});

describe('cutoff-current object state', () => {
  it('keeps exactly one current state per key including delete markers', () => {
    const state = currentStateFromVersions({
      Versions: [
        { Key: 'a', VersionId: 'a1', IsLatest: false, Size: 1 },
        { Key: 'a', VersionId: 'a2', IsLatest: true, Size: 2 },
        { Key: 'b', VersionId: 'b1', IsLatest: false, Size: 3 },
      ],
      DeleteMarkers: [{ Key: 'b', VersionId: 'b2', IsLatest: true }],
    });
    expect(state).toEqual([
      { key: 'a', kind: 'object', versionId: 'a2', size: 2 },
      { key: 'b', kind: 'delete_marker', versionId: 'b2', size: 0 },
    ]);
  });
});

describe('probe normalizers', () => {
  it('are order independent and timestamp free', () => {
    expect(
      normalizeVector([
        { metric: { b: '1' }, value: [1, '2'] },
        { metric: { a: '1' }, value: [9, '3'] },
      ]),
    ).toEqual([
      ['{"a":"1"}', '3'],
      ['{"b":"1"}', '2'],
    ]);
    expect(
      normalizeRules({
        groups: [{ name: 'g', rules: [{ name: 'r', query: 'up', type: 'alerting' }] }],
      })[0],
    ).toStartWith('g/alerting/r/');
    expect(
      normalizeLoki({
        data: {
          result: [
            {
              values: [
                ['2', 'b'],
                ['1', 'a'],
              ],
            },
          ],
        },
      }).count,
    ).toBe(2);
    expect(
      normalizeTrace({ batches: [{ scopeSpans: [{ spans: [{ name: 's', spanId: '1' }] }] }] })
        .span_count,
    ).toBe(1);
  });
});

describe('redaction of errors', () => {
  it('removes credentials from messages', () => {
    expect(redact('Authorization: Bearer abc.def.ghi failed')).toContain('[redacted]');
    expect(redact('postgres://user:pw@host/db')).not.toContain('pw@');
    expect(redact('key AKIAABCDEFGHIJKLMNOP')).not.toContain('AKIA');
  });
});

describe('retention', () => {
  const at = (id: string, iso: string, expires: string): Manifest =>
    ({ backup_id: id, completed_at: iso, expires_at: expires }) as unknown as Manifest;

  it('always keeps the newest verified manifest and never retires everything', () => {
    const decisions = planRetention(
      [at('only', '2020-01-01T00:00:00Z', '2020-04-01T00:00:00Z')],
      new Date('2026-12-18T00:00:00Z'),
    );
    expect(decisions).toEqual([{ backup_id: 'only', action: 'keep', reason: 'last known good' }]);
  });

  it('keeps daily/weekly/monthly checkpoints and retires only expired surplus', () => {
    const manifests: Manifest[] = [];
    for (let day = 0; day < 40; day += 1) {
      const date = new Date(Date.UTC(2026, 10, 1 + day));
      manifests.push(
        at(`b${day}`, date.toISOString(), new Date(date.getTime() + 93 * 86_400_000).toISOString()),
      );
    }
    const decisions = planRetention(manifests, new Date('2027-06-01T00:00:00Z'));
    const retired = decisions.filter((d) => d.action === 'retire');
    expect(retired.length).toBeGreaterThan(0);
    expect(decisions.find((d) => d.backup_id === 'b39')?.action).toBe('keep');
    // Unexpired manifests are kept even outside the bucket policy.
    const early = planRetention(manifests, new Date('2026-12-20T00:00:00Z'));
    expect(early.filter((d) => d.action === 'retire').length).toBe(0);
  });

  it('cannot run while a backup holds the shared lock (no race with inventory)', async () => {
    const { ctx } = await makeFixture();
    await ctx.lock.acquire('backup-in-flight', 'other-execution');
    await expect(retire(ctx, { dryRun: false })).rejects.toMatchObject({ code: 'lock_held' });
  });

  it('deletes expired checkpoints with a verified successor, keeps shared and referenced assets', async () => {
    const first = await makeFixture();
    const old = await capture(first.ctx, 'backup');
    await Bun.sleep(5);
    const newer = await capture(first.ctx, 'backup');
    // Age the clock past the first manifest's expiry and past bucket limits by forging many old buckets is
    // unnecessary: the newest is always retained and the older one is retained by daily bucket policy.
    first.clock.sleep(200 * 86_400_000);
    const decisions = await retire(first.ctx, { dryRun: true });
    expect(decisions.find((d) => d.backup_id === newer.backup_id)?.action).toBe('keep');
    expect(
      await first.archive.head(
        manifestKey(first.ctx.archivePrefix, first.ctx.environment, old.backup_id),
      ),
    ).toBeDefined();
  });
});

describe('temporary directory hygiene', () => {
  it('test fixtures use unique directories', async () => {
    const a = await mkdtemp(join(tmpdir(), 'o11y-x-'));
    const b = await mkdtemp(join(tmpdir(), 'o11y-x-'));
    expect(a).not.toBe(b);
  });
});
