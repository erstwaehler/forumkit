import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Effect } from 'effect';
import { environmentControl, operationLock, runContract } from '../interface-cli';
import type { ObjectStore, WriteCondition } from '../ports';
import { fail } from '../types';

/**
 * TEST-ONLY entry point. It runs the real `operation-lock` / `environment-control`
 * command code (argument parsing, result envelope, exit codes, lock.ts rules)
 * over a directory instead of S3, so other components can exercise the real
 * CLI contract offline, without AWS credentials.
 *
 *   bun file-store-cli.ts <operation-lock|environment-control> <args...>
 *
 * Environment:
 *   FORUMKIT_TEST_STORE_DIR            required; the object store directory
 *   FORUMKIT_TEST_CLOCK_OFFSET_SECONDS optional; shifts the clock forward so
 *                                      fence age checks can be tested
 *
 * It is not used by any production recipe. The production entry
 * (`interface-cli.ts`) always uses the S3 adapter and the real clock.
 * Limitation: conditional writes are checked, not atomic across concurrent
 * processes; tests run commands sequentially.
 */

class DirStore implements ObjectStore {
  constructor(private readonly dir: string) {}

  private path(key: string) {
    if (key.includes('..')) throw new Error('bad key');
    return join(this.dir, key);
  }

  private etag(body: string) {
    return `"${createHash('sha256').update(body).digest('hex').slice(0, 16)}"`;
  }

  get(key: string) {
    return Effect.sync(() => {
      const path = this.path(key);
      if (!existsSync(path)) return null;
      const body = readFileSync(path, 'utf8');
      return { body, etag: this.etag(body) };
    });
  }

  put(key: string, body: string, condition: WriteCondition) {
    return Effect.suspend(() => {
      const path = this.path(key);
      const current = existsSync(path) ? readFileSync(path, 'utf8') : null;
      if ('ifNoneMatch' in condition && current !== null)
        return Effect.fail(fail('precondition-failed', `${key} already exists`));
      if ('ifMatch' in condition && (current === null || this.etag(current) !== condition.ifMatch))
        return Effect.fail(fail('precondition-failed', `${key} changed`));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, body);
      return Effect.succeed(this.etag(body));
    });
  }

  list(prefix: string) {
    return Effect.sync(() => {
      const out: string[] = [];
      const walk = (relative: string) => {
        const full = join(this.dir, relative);
        if (!existsSync(full)) return;
        for (const entry of readdirSync(full, { withFileTypes: true })) {
          const next = join(relative, entry.name);
          if (entry.isDirectory()) walk(next);
          else if (next.startsWith(prefix)) out.push(next);
        }
      };
      walk('');
      return out;
    });
  }

  putFile(): never {
    throw new Error('not supported in the test store');
  }

  getFile(): never {
    throw new Error('not supported in the test store');
  }
}

if (import.meta.main) {
  const [tool, ...rest] = Bun.argv.slice(2);
  const dir = Bun.env['FORUMKIT_TEST_STORE_DIR'];
  if (!dir) {
    console.error('FORUMKIT_TEST_STORE_DIR is required');
    process.exit(2);
  }
  const offset = Number(Bun.env['FORUMKIT_TEST_CLOCK_OFFSET_SECONDS'] ?? '0') * 1000;
  const clock = {
    now: () => new Date(Date.now() + offset),
    sleep: (ms: number) => Effect.sleep(`${ms} millis`),
  };
  const depsFor = () => Effect.succeed({ store: new DirStore(dir), clock });
  const program =
    tool === 'environment-control'
      ? environmentControl(rest, depsFor)
      : operationLock(rest, depsFor);
  const { line, exitCode } = await runContract(program);
  console.log(line);
  process.exit(exitCode);
}
