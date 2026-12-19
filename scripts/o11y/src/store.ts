import { copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fail, redact } from './errors';
import {
  type Exec,
  ensureDir,
  exists,
  readJson,
  sha256Bytes,
  sha256File,
  writeJsonAtomic,
} from './util';

export type StoredObject = {
  readonly key: string;
  readonly versionId: string;
  readonly size: number;
  /** SHA-256 recorded by the writer. Readers must still re-hash content (verifyObject). */
  readonly sha256: string;
  readonly metadata: Readonly<Record<string, string>>;
};

export type PutInput = {
  readonly sha256: string;
  readonly metadata: Readonly<Record<string, string>>;
};

/**
 * Versioned, encrypted, write-once archive object store. Implementations: LocalArchiveStore (test
 * adapter that simulates S3 versioning and conditional writes) and S3ArchiveStore (aws CLI).
 */
export interface ArchiveStore {
  readonly description: string;
  /** Create `key` only if it does not exist (If-None-Match: *). Existing keys are never overwritten. */
  putFile(key: string, path: string, input: PutInput): Promise<StoredObject>;
  putBytes(key: string, bytes: Uint8Array, input: PutInput): Promise<StoredObject>;
  head(key: string): Promise<StoredObject | undefined>;
  getToFile(key: string, versionId: string, destination: string): Promise<void>;
  getBytes(key: string, versionId: string): Promise<Uint8Array>;
  list(prefix: string): Promise<string[]>;
  /** Remove abandoned partial uploads below a prefix; returns how many were aborted. */
  abortIncomplete(prefix: string): Promise<number>;
  /** Permanently remove a version. Only the lock-holding retention controller may call this. */
  deleteVersion(key: string, versionId: string): Promise<void>;
}

/** Re-hash stored content: a recorded checksum is only a claim until the bytes agree. */
export async function verifyObject(
  store: ArchiveStore,
  object: StoredObject,
  scratch: string,
): Promise<boolean> {
  await ensureDir(scratch);
  const destination = join(scratch, `verify-${crypto.randomUUID()}`);
  try {
    await store.getToFile(object.key, object.versionId, destination);
    return (await sha256File(destination)) === object.sha256;
  } catch {
    return false;
  } finally {
    await rm(destination, { force: true });
  }
}

export type LocalFaults = {
  /** Called after bytes are staged and before the object is committed (simulates a partial upload). */
  readonly beforeCommit?: (key: string) => void | Promise<void>;
  /** When it returns true the committed bytes are altered (simulates silent object corruption). */
  readonly corrupt?: (key: string) => boolean;
};

const encodeKey = (key: string): string => encodeURIComponent(key);

export class LocalArchiveStore implements ArchiveStore {
  readonly description: string;
  private counter = 0;

  constructor(
    private readonly root: string,
    private readonly faults: LocalFaults = {},
  ) {
    this.description = 'local-archive';
  }

  private objectDir(key: string): string {
    return join(this.root, 'objects', encodeKey(key));
  }

  private async commit(key: string, staged: string, input: PutInput): Promise<StoredObject> {
    const directory = this.objectDir(key);
    await ensureDir(directory);
    if (await exists(join(directory, 'CURRENT'))) {
      throw fail('precondition', 'object_exists', `archive key already exists: ${key}`);
    }
    await this.faults.beforeCommit?.(key);
    this.counter += 1;
    const versionId = `v${Date.now().toString(36)}${this.counter.toString(36)}${crypto.randomUUID().slice(0, 8)}`;
    if (this.faults.corrupt?.(key)) {
      const damaged = Buffer.from(await readFile(staged));
      damaged[0] = (damaged[0] ?? 0) ^ 0xff;
      await writeFile(staged, damaged);
    }
    const size = (await Bun.file(staged).arrayBuffer()).byteLength;
    await rename(staged, join(directory, versionId));
    const stored: StoredObject = {
      key,
      versionId,
      size,
      sha256: input.sha256,
      metadata: input.metadata,
    };
    await writeJsonAtomic(join(directory, `${versionId}.meta.json`), stored);
    // CURRENT is written last, so a crash earlier leaves no visible object.
    await writeFile(join(directory, 'CURRENT'), versionId);
    return stored;
  }

  private async stage(): Promise<string> {
    const directory = join(this.root, '.uploads');
    await ensureDir(directory);
    return join(directory, crypto.randomUUID());
  }

  async putFile(key: string, path: string, input: PutInput): Promise<StoredObject> {
    const staged = await this.stage();
    await copyFile(path, staged);
    return this.commit(key, staged, input);
  }

  async putBytes(key: string, bytes: Uint8Array, input: PutInput): Promise<StoredObject> {
    const staged = await this.stage();
    await writeFile(staged, bytes);
    return this.commit(key, staged, input);
  }

  async head(key: string): Promise<StoredObject | undefined> {
    const directory = this.objectDir(key);
    let current: string;
    try {
      current = (await readFile(join(directory, 'CURRENT'), 'utf8')).trim();
    } catch {
      return undefined;
    }
    return readJson<StoredObject>(join(directory, `${current}.meta.json`));
  }

  async getToFile(key: string, versionId: string, destination: string): Promise<void> {
    const source = join(this.objectDir(key), versionId);
    if (!(await exists(source))) {
      throw fail('integrity', 'object_missing', `archive object version is missing: ${key}`);
    }
    await ensureDir(join(destination, '..'));
    await copyFile(source, destination);
  }

  async getBytes(key: string, versionId: string): Promise<Uint8Array> {
    const source = join(this.objectDir(key), versionId);
    if (!(await exists(source))) {
      throw fail('integrity', 'object_missing', `archive object version is missing: ${key}`);
    }
    return new Uint8Array(await readFile(source));
  }

  async list(prefix: string): Promise<string[]> {
    const directory = join(this.root, 'objects');
    let names: string[];
    try {
      names = await readdir(directory);
    } catch {
      return [];
    }
    const keys: string[] = [];
    for (const name of names) {
      const key = decodeURIComponent(name);
      if (key.startsWith(prefix) && (await exists(join(directory, name, 'CURRENT')))) {
        keys.push(key);
      }
    }
    return keys.sort();
  }

  async abortIncomplete(_prefix: string): Promise<number> {
    const directory = join(this.root, '.uploads');
    let names: string[];
    try {
      names = await readdir(directory);
    } catch {
      return 0;
    }
    await Promise.all(names.map((name) => rm(join(directory, name), { force: true })));
    return names.length;
  }

  async deleteVersion(key: string, versionId: string): Promise<void> {
    const directory = this.objectDir(key);
    await rm(join(directory, versionId), { force: true });
    await rm(join(directory, `${versionId}.meta.json`), { force: true });
    await rm(join(directory, 'CURRENT'), { force: true });
  }

  /** Test helper: damage the stored bytes of a committed version without touching its metadata. */
  async corruptInPlace(key: string, versionId: string): Promise<void> {
    const path = join(this.objectDir(key), versionId);
    const bytes = Buffer.from(await readFile(path));
    bytes[0] = (bytes[0] ?? 0) ^ 0xff;
    await writeFile(path, bytes);
  }

  /** Test helper: replace a committed manifest-like object's bytes with arbitrary content. */
  async overwriteInPlace(key: string, versionId: string, bytes: Uint8Array): Promise<void> {
    await writeFile(join(this.objectDir(key), versionId), bytes);
  }

  async ensureRoot(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o750 });
  }
}

export type S3StoreConfig = {
  readonly bucket: string;
  readonly region: string;
  readonly kmsKeyArn: string;
  readonly expectedAccountId: string;
  /** Writes stay disabled unless the operator explicitly enables them (default: false). */
  readonly allowWrites: boolean;
};

/**
 * S3 adapter built on the aws CLI with an instance/assumed role (no static keys). It verifies the caller's
 * account before its first call and refuses writes unless `allowWrites` is set. Not executed against AWS in
 * FK-003C; unit tests drive it with a recorded Exec to pin the exact requests.
 */
export class S3ArchiveStore implements ArchiveStore {
  readonly description: string;
  private accountVerified = false;

  constructor(
    private readonly config: S3StoreConfig,
    private readonly exec: Exec,
  ) {
    this.description = `s3://${config.bucket}`;
  }

  private async aws(args: readonly string[]): Promise<string> {
    await this.verifyAccount();
    return this.run(args);
  }

  /**
   * Account-verified `aws` call for sibling adapters (S3 object source/stage) so every S3 request in one
   * controller run passes the same account check and honours the same write switch.
   */
  async api(args: readonly string[]): Promise<string> {
    return this.aws(args);
  }

  requireWritable(): void {
    this.assertWritable();
  }

  get settings(): S3StoreConfig {
    return this.config;
  }

  private async run(args: readonly string[]): Promise<string> {
    const result = await this.exec([
      'aws',
      '--region',
      this.config.region,
      '--output',
      'json',
      ...args,
    ]);
    if (result.code !== 0) {
      throw new S3CommandError(redact(result.stderr.trim()).slice(0, 500), result.code);
    }
    return result.stdout;
  }

  private async verifyAccount(): Promise<void> {
    if (this.accountVerified) {
      return;
    }
    const identity = JSON.parse(await this.run(['sts', 'get-caller-identity'])) as {
      Account?: string;
    };
    if (identity.Account !== this.config.expectedAccountId) {
      throw fail(
        'precondition',
        'wrong_account',
        'AWS caller account does not match the expected account',
      );
    }
    this.accountVerified = true;
  }

  private assertWritable(): void {
    if (!this.config.allowWrites) {
      throw fail(
        'precondition',
        'writes_disabled',
        'AWS writes are disabled (set O11Y_ALLOW_AWS_WRITES=true)',
      );
    }
  }

  async putFile(key: string, path: string, input: PutInput): Promise<StoredObject> {
    this.assertWritable();
    const output = await this.aws([
      's3api',
      'put-object',
      '--bucket',
      this.config.bucket,
      '--key',
      key,
      '--body',
      path,
      '--checksum-algorithm',
      'SHA256',
      '--server-side-encryption',
      'aws:kms',
      '--ssekms-key-id',
      this.config.kmsKeyArn,
      '--if-none-match',
      '*',
      '--metadata',
      [
        `sha256=${input.sha256}`,
        ...Object.entries(input.metadata).map(([k, v]) => `${k}=${v}`),
      ].join(','),
    ]);
    const parsed = JSON.parse(output) as { VersionId?: string };
    if (parsed.VersionId === undefined) {
      throw fail(
        'integrity',
        'no_version_id',
        'S3 did not return a version ID; bucket versioning is required',
      );
    }
    const size = (await Bun.file(path).arrayBuffer()).byteLength;
    return {
      key,
      versionId: parsed.VersionId,
      size,
      sha256: input.sha256,
      metadata: input.metadata,
    };
  }

  async putBytes(key: string, bytes: Uint8Array, input: PutInput): Promise<StoredObject> {
    const temporary = join(
      process.env['TMPDIR'] ?? '/tmp',
      `o11y-put-${sha256Bytes(key).slice(0, 12)}-${crypto.randomUUID()}`,
    );
    await writeFile(temporary, bytes, { mode: 0o600 });
    try {
      return await this.putFile(key, temporary, input);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async head(key: string): Promise<StoredObject | undefined> {
    try {
      const output = await this.aws([
        's3api',
        'head-object',
        '--bucket',
        this.config.bucket,
        '--key',
        key,
      ]);
      const parsed = JSON.parse(output) as {
        VersionId?: string;
        ContentLength?: number;
        Metadata?: Record<string, string>;
      };
      const metadata = parsed.Metadata ?? {};
      return {
        key,
        versionId: parsed.VersionId ?? 'null',
        size: parsed.ContentLength ?? 0,
        sha256: metadata['sha256'] ?? '',
        metadata,
      };
    } catch (error) {
      if (error instanceof S3CommandError && /404|Not Found/i.test(error.message)) {
        return undefined;
      }
      throw error;
    }
  }

  async getToFile(key: string, versionId: string, destination: string): Promise<void> {
    // The aws CLI creates the destination before the transfer finishes. Download to a sibling temporary path and
    // rename, so an interrupted or failed download can never leave a plausible-looking partial file behind.
    const partial = `${destination}.part-${crypto.randomUUID().slice(0, 8)}`;
    try {
      await this.getVersion(key, versionId, partial);
      await rename(partial, destination);
    } catch (error) {
      await rm(partial, { force: true });
      throw error;
    }
  }

  private async getVersion(key: string, versionId: string, destination: string): Promise<void> {
    await this.aws([
      's3api',
      'get-object',
      '--bucket',
      this.config.bucket,
      '--key',
      key,
      '--version-id',
      versionId,
      destination,
    ]);
  }

  async getBytes(key: string, versionId: string): Promise<Uint8Array> {
    const temporary = join(process.env['TMPDIR'] ?? '/tmp', `o11y-get-${crypto.randomUUID()}`);
    try {
      await this.getToFile(key, versionId, temporary);
      return new Uint8Array(await readFile(temporary));
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async list(prefix: string): Promise<string[]> {
    const output = await this.aws([
      's3api',
      'list-objects-v2',
      '--bucket',
      this.config.bucket,
      '--prefix',
      prefix,
    ]);
    const parsed = JSON.parse(output || '{}') as { Contents?: { Key: string }[] };
    return (parsed.Contents ?? []).map((entry) => entry.Key).sort();
  }

  async abortIncomplete(prefix: string): Promise<number> {
    this.assertWritable();
    const output = await this.aws([
      's3api',
      'list-multipart-uploads',
      '--bucket',
      this.config.bucket,
      '--prefix',
      prefix,
    ]);
    const parsed = JSON.parse(output || '{}') as { Uploads?: { Key: string; UploadId: string }[] };
    for (const upload of parsed.Uploads ?? []) {
      await this.aws([
        's3api',
        'abort-multipart-upload',
        '--bucket',
        this.config.bucket,
        '--key',
        upload.Key,
        '--upload-id',
        upload.UploadId,
      ]);
    }
    return parsed.Uploads?.length ?? 0;
  }

  async deleteVersion(key: string, versionId: string): Promise<void> {
    this.assertWritable();
    await this.aws([
      's3api',
      'delete-object',
      '--bucket',
      this.config.bucket,
      '--key',
      key,
      '--version-id',
      versionId,
    ]);
  }
}

export class S3CommandError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
  ) {
    super(message);
    this.name = 'S3CommandError';
  }
}
