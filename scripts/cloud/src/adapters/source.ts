import { Effect } from 'effect';
import { repositoryRoot } from '../config';
import type { SourceInfo } from '../ports';
import { type CloudError, fail } from '../types';
import { exec } from './process';

export function gitSource(): Effect.Effect<SourceInfo, CloudError> {
  return Effect.gen(function* () {
    const head = yield* exec(['git', '-C', repositoryRoot, 'rev-parse', 'HEAD'], {
      errorCode: 'config',
    });
    const status = yield* exec(
      ['git', '-C', repositoryRoot, 'status', '--porcelain', '--untracked-files=normal'],
      {
        errorCode: 'config',
      },
    );
    if (head.code !== 0 || status.code !== 0) {
      return yield* Effect.fail(fail('config', 'Could not read the Git source revision.'));
    }
    return { commit: head.stdout.trim(), clean: status.stdout.trim().length === 0 };
  });
}
