import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';

export type Clock = {
  now(): Date;
  sleep(ms: number): Promise<void>;
};

export const systemClock: Clock = {
  now: () => new Date(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Deterministic clock for tests: sleeping advances time instantly. */
export function virtualClock(start = new Date('2026-12-18T10:00:00.000Z')): Clock & {
  elapsedMs(): number;
} {
  let current = start.getTime();
  return {
    now: () => new Date(current),
    sleep: async (ms) => {
      current += ms;
    },
    elapsedMs: () => current - start.getTime(),
  };
}

export const iso = (date: Date): string => date.toISOString();

export function sha256Bytes(bytes: Uint8Array | string): string {
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(bytes);
  return hasher.digest('hex');
}

/**
 * Copy the byte range [start, end) of `source` into a new file at `destination`, streaming (constant memory).
 * Do NOT use `Bun.write(path, Bun.file(source).slice(a, b))` for this: in Bun 1.4.4 it ignores the slice and
 * writes the whole file, which would silently corrupt a multipart upload (measured; see multipart tests).
 */
export async function copyByteRange(
  source: string,
  start: number,
  end: number,
  destination: string,
): Promise<void> {
  if (end <= start) {
    await writeFile(destination, new Uint8Array(0), { mode: 0o600 });
    return;
  }
  await pipeline(
    createReadStream(source, { start, end: end - 1 }),
    createWriteStream(destination, { mode: 0o600 }),
  );
}

export async function sha256File(path: string): Promise<string> {
  const hasher = new Bun.CryptoHasher('sha256');
  for await (const chunk of createReadStream(path)) {
    hasher.update(chunk as Uint8Array);
  }
  return hasher.digest('hex');
}

export async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export async function ensureDir(path: string, mode = 0o750): Promise<void> {
  await mkdir(path, { recursive: true, mode });
}

export async function isEmptyDir(path: string): Promise<boolean> {
  try {
    return (await readdir(path)).length === 0;
  } catch {
    return true;
  }
}

/** Write JSON atomically (temp file + rename) so a crash never leaves a torn record. */
export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await ensureDir(dirname(path));
  const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o640 });
  await rename(temporary, path);
}

export async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

export async function removeTree(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
}

export type TreeEntry = { readonly path: string; readonly size: number; readonly sha256: string };

/** Sorted, checksummed inventory of every regular file below `root` (paths are POSIX-relative). */
export async function treeInventory(root: string): Promise<TreeEntry[]> {
  const entries: TreeEntry[] = [];
  async function walk(directory: string): Promise<void> {
    let names: string[];
    try {
      names = await readdir(directory);
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') {
        return;
      }
      throw error;
    }
    for (const name of names.sort()) {
      const full = join(directory, name);
      const info = await stat(full);
      if (info.isDirectory()) {
        await walk(full);
      } else if (info.isFile()) {
        entries.push({
          path: relative(root, full).split(sep).join('/'),
          size: info.size,
          sha256: await sha256File(full),
        });
      }
    }
  }
  await walk(root);
  return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Canonical JSON: object keys sorted recursively so the digest is stable across writers. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, entry]) => [key, sortKeys(entry)]),
    );
  }
  return value;
}

export type CommandResult = {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
};

/** Injectable process runner so cloud/compose interactions can be simulated in tests. */
export type Exec = (
  command: readonly string[],
  options?: {
    readonly cwd?: string;
    readonly env?: Record<string, string>;
    /** Variables removed from the inherited environment (applied before `env`). */
    readonly unsetEnv?: readonly string[];
    readonly stdin?: string;
  },
) => Promise<CommandResult>;

export const systemExec: Exec = async (command, options) => {
  const inherited = { ...process.env };
  for (const name of options?.unsetEnv ?? []) {
    delete inherited[name];
  }
  const child = Bun.spawn([...command], {
    ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
    env: { ...inherited, ...(options?.env ?? {}) },
    stdin: options?.stdin === undefined ? 'ignore' : new Blob([options.stdin]),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
};
