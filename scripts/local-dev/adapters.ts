import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import { task } from './runtime';

// Standalone development helpers. No production service is wired to these adapters yet.
// This queue accepts only opaque references, never identity data or arbitrary payloads.
export class LocalJobQueue {
  private readonly jobs: { jobRef: string; inputObjectRef: string }[] = [];
  constructor(private readonly capacity = 32) {}
  submit(job: { jobRef: string; inputObjectRef: string }) {
    return Effect.sync(() => {
      if (Object.keys(job).some((k) => !['jobRef', 'inputObjectRef'].includes(k)))
        throw new Error('Opaque references only');
      opaque(job.jobRef);
      opaque(job.inputObjectRef);
      if (this.jobs.length >= this.capacity) throw new Error('Local queue full');
      this.jobs.push({ ...job });
    });
  }
  take() {
    return Effect.sync(() => this.jobs.shift());
  }
}
function opaque(key: string) {
  if (!/^[a-f0-9]{32,64}$/.test(key)) throw new Error('Expected generated opaque object reference');
  return key;
}

/**
 * Creates an object exactly once. The bytes go to a private temporary file created exclusively by
 * this call, are flushed, and are then published under the final key with a hard link, which fails
 * if the key exists. So a final key is never overwritten, never visible half-written, and a failed
 * write removes only the temporary file this call created.
 */
async function putExclusive(directory: string, key: string, value: Uint8Array) {
  const final = join(directory, opaque(key));
  const temporary = `${final}.${randomBytes(8).toString('hex')}.tmp`;
  const handle = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    try {
      await handle.writeFile(value);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await link(temporary, final);
  } finally {
    // Only the temporary file created above is removed, never the final key.
    const created = await lstat(temporary).catch(() => undefined);
    if (created) await unlink(temporary).catch(() => undefined);
  }
}

export function localObjects(directory: string) {
  return {
    put: (key: string, value: Uint8Array) => task(() => putExclusive(directory, key, value)),
    get: (key: string) => task(() => readFile(join(directory, opaque(key)))),
  };
}
