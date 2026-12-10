import { readFile, writeFile } from 'node:fs/promises';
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
export function localObjects(directory: string) {
  return {
    put: (key: string, value: Uint8Array) =>
      task(() => writeFile(join(directory, opaque(key)), value, { mode: 0o600, flag: 'wx' })),
    get: (key: string) => task(() => readFile(join(directory, opaque(key)))),
  };
}
