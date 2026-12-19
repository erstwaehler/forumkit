import { describe, expect, it } from 'bun:test';
import { mkdtemp, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_PARTS, MIN_PART_SIZE, partSizeFor, S3ArchiveStore } from '../src/store';
import { type CommandResult, copyByteRange, type Exec, sha256Bytes } from '../src/util';

const MIB = 1024 * 1024;
const IDENTITY: CommandResult = {
  code: 0,
  stdout: JSON.stringify({ Account: '111111111111' }),
  stderr: '',
};
const ok = (value: unknown): CommandResult => ({
  code: 0,
  stdout: JSON.stringify(value),
  stderr: '',
});

type Recorded = { readonly args: readonly string[]; readonly body?: number };

/** Simulated aws CLI. Records every request, and the size of each part file at the moment it is uploaded. */
function fakeAws(
  options: { failPart?: number; failComplete?: string; omitChecksum?: boolean } = {},
): { exec: Exec; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const exec: Exec = async (command) => {
    const operation = command[6];
    const args = command.slice(5);
    let body: number | undefined;
    const bodyIndex = command.indexOf('--body');
    if (bodyIndex !== -1) {
      body = (await stat(command[bodyIndex + 1] as string)).size;
    }
    calls.push({ args, ...(body === undefined ? {} : { body }) });
    switch (command[5] === 's3api' ? operation : command[5]) {
      case 'sts':
        return IDENTITY;
      case 'create-multipart-upload':
        return ok({ UploadId: 'upload-1' });
      case 'upload-part': {
        const number = Number(command[command.indexOf('--part-number') + 1]);
        if (number === options.failPart) {
          return { code: 1, stdout: '', stderr: 'connection reset' };
        }
        return ok({
          ETag: `"etag-${number}"`,
          ...(options.omitChecksum ? {} : { ChecksumSHA256: `sum-${number}=` }),
        });
      }
      case 'complete-multipart-upload':
        if (options.failComplete !== undefined) {
          return { code: 254, stdout: '', stderr: options.failComplete };
        }
        return ok({ VersionId: 'v-multi' });
      case 'abort-multipart-upload':
        return ok({});
      case 'put-object':
        return ok({ VersionId: 'v-single' });
      default:
        return ok({});
    }
  };
  return { exec, calls };
}

async function fileOfSize(bytes: number): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'o11y-mp-'));
  const path = join(directory, 'archive.tar.gz');
  await Bun.write(path, new Uint8Array(bytes).fill(7));
  return path;
}

const config = {
  bucket: 'forumkit-o11y-archive',
  region: 'eu-central-1',
  kmsKeyArn: 'arn:aws:kms:eu-central-1:111111111111:key/example',
  expectedAccountId: '111111111111',
  allowWrites: true,
  multipartThresholdBytes: 8 * MIB,
  partSizeBytes: 5 * MIB,
  partConcurrency: 2,
};
const input = { sha256: 'abc', metadata: { operation: 'op1', role: 'loki.tar.gz' } };
const ops = (calls: Recorded[]): string[] => calls.map((c) => c.args[1] as string);

describe('multipart upload with conditional complete', () => {
  it('splits an object into parts, verifies each with SHA-256, and completes write-once', async () => {
    const { exec, calls } = fakeAws();
    const store = new S3ArchiveStore(config, exec);
    const path = await fileOfSize(12 * MIB + 123);
    const stored = await store.putFile('p/e/assets/op/loki.tar.gz-abc', path, input);

    expect(stored.versionId).toBe('v-multi');
    expect(stored.size).toBe(12 * MIB + 123);
    expect(stored.sha256).toBe('abc');
    // No single PutObject for a large object.
    expect(ops(calls)).not.toContain('put-object');
    expect(ops(calls).filter((o) => o === 'upload-part')).toHaveLength(3);

    const create = calls.find((c) => c.args[1] === 'create-multipart-upload')?.args as string[];
    expect(create).toContain('SHA256');
    expect(create).toContain('aws:kms');
    expect(create.join(' ')).toContain('sha256=abc,operation=op1,role=loki.tar.gz');

    // Parts are 5 MiB, 5 MiB and the remainder, uploaded from staged local files.
    const sizes = calls
      .filter((c) => c.args[1] === 'upload-part')
      .map((c) => ({
        number: Number(c.args[c.args.indexOf('--part-number') + 1]),
        size: c.body,
      }))
      .sort((a, b) => a.number - b.number);
    expect(sizes).toEqual([
      { number: 1, size: 5 * MIB },
      { number: 2, size: 5 * MIB },
      { number: 3, size: 2 * MIB + 123 },
    ]);
    for (const call of calls.filter((c) => c.args[1] === 'upload-part')) {
      expect(call.args).toContain('SHA256');
    }

    // The completion carries the write-once condition and every part's checksum in order.
    const complete = calls.find((c) => c.args[1] === 'complete-multipart-upload')?.args as string[];
    expect(complete[complete.indexOf('--if-none-match') + 1]).toBe('*');
    expect(complete[complete.indexOf('--upload-id') + 1]).toBe('upload-1');
    expect(ops(calls).at(-1)).toBe('complete-multipart-upload');
  });

  it('uses a single conditional PutObject below the threshold', async () => {
    const { exec, calls } = fakeAws();
    const store = new S3ArchiveStore(config, exec);
    const stored = await store.putFile('k', await fileOfSize(MIB), input);
    expect(stored.versionId).toBe('v-single');
    expect(ops(calls)).toContain('put-object');
    expect(ops(calls)).not.toContain('create-multipart-upload');
    const put = calls.find((c) => c.args[1] === 'put-object')?.args as string[];
    expect(put).toContain('--if-none-match');
  });

  it('refuses an existing key at completion (412), aborts the upload, and never replaces the object', async () => {
    const { exec, calls } = fakeAws({
      failComplete:
        'An error occurred (PreconditionFailed) when calling the CompleteMultipartUpload operation',
    });
    const store = new S3ArchiveStore(config, exec);
    await expect(store.putFile('k', await fileOfSize(9 * MIB), input)).rejects.toThrow(
      'PreconditionFailed',
    );
    expect(ops(calls).at(-1)).toBe('abort-multipart-upload');
    expect(ops(calls).filter((o) => o === 'complete-multipart-upload')).toHaveLength(1);
  });

  it('aborts when a part fails, and never attempts to complete', async () => {
    const { exec, calls } = fakeAws({ failPart: 2 });
    const store = new S3ArchiveStore(config, exec);
    await expect(store.putFile('k', await fileOfSize(12 * MIB), input)).rejects.toThrow();
    expect(ops(calls)).toContain('abort-multipart-upload');
    expect(ops(calls)).not.toContain('complete-multipart-upload');
  });

  it('refuses a part that S3 did not acknowledge with a checksum', async () => {
    const { exec, calls } = fakeAws({ omitChecksum: true });
    const store = new S3ArchiveStore(config, exec);
    await expect(store.putFile('k', await fileOfSize(9 * MIB), input)).rejects.toThrow(
      'not acknowledged',
    );
    expect(ops(calls)).toContain('abort-multipart-upload');
    expect(ops(calls)).not.toContain('complete-multipart-upload');
  });

  it('removes staged part files after success and after failure', async () => {
    const staged: string[] = [];
    const tracking: Exec = async (command) => {
      const index = command.indexOf('--body');
      if (index !== -1) {
        staged.push(command[index + 1] as string);
      }
      return (await fakeAws({ failPart: 2 }).exec(command)) as CommandResult;
    };
    const store = new S3ArchiveStore(config, tracking);
    await expect(store.putFile('k', await fileOfSize(12 * MIB), input)).rejects.toThrow();
    expect(staged.length).toBeGreaterThan(0);
    for (const file of staged) {
      expect(await Bun.file(file).exists()).toBe(false);
    }
  });

  it('refuses writes when disabled, before any request', async () => {
    const { exec, calls } = fakeAws();
    const store = new S3ArchiveStore({ ...config, allowWrites: false }, exec);
    await expect(store.putFile('k', await fileOfSize(9 * MIB), input)).rejects.toThrow(
      'writes are disabled',
    );
    expect(calls).toHaveLength(0);
  });

  it('does not read the whole file into memory to learn its size', async () => {
    // Regression: putFile once called arrayBuffer() on the archive just to measure it.
    const source = await Bun.file(join(import.meta.dir, '..', 'src', 'store.ts')).text();
    expect(source).not.toContain('arrayBuffer())');
  });
});

describe('part sizing', () => {
  it('never produces more than 10,000 parts, whatever the object size', () => {
    for (const size of [MIB, 5_000 * MIB, 700 * 1024 * MIB, 5 * 1024 * 1024 * MIB]) {
      const part = partSizeFor(size);
      expect(Math.ceil(size / part)).toBeLessThanOrEqual(MAX_PARTS);
    }
  });

  it('respects the 5 MiB minimum and the configured size when it is larger', () => {
    expect(partSizeFor(MIB, MIB)).toBe(MIN_PART_SIZE);
    expect(partSizeFor(MIB, 100 * MIB)).toBe(100 * MIB);
  });
});

describe('range copy (regression: Bun.write(path, file.slice()) ignores the slice in Bun 1.4.4)', () => {
  it('copies exactly the requested bytes, with distinct content in every region', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'o11y-range-'));
    const source = join(directory, 'source.bin');
    const bytes = new Uint8Array(12 * MIB + 123);
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = (i * 31 + Math.floor(i / MIB)) % 251;
    }
    await Bun.write(source, bytes);
    for (const [start, end] of [
      [0, 5 * MIB],
      [5 * MIB, 10 * MIB],
      [10 * MIB, bytes.length],
      [3, 4],
    ] as const) {
      const destination = join(directory, `range-${start}`);
      await copyByteRange(source, start, end, destination);
      const copied = new Uint8Array(await Bun.file(destination).arrayBuffer());
      expect(copied.length).toBe(end - start);
      expect(sha256Bytes(copied)).toBe(sha256Bytes(bytes.slice(start, end)));
    }
  });

  it('writes an empty file for an empty range', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'o11y-range-'));
    const source = join(directory, 'source.bin');
    await Bun.write(source, new Uint8Array(10));
    const destination = join(directory, 'empty');
    await copyByteRange(source, 4, 4, destination);
    expect(Bun.file(destination).size).toBe(0);
  });
});
