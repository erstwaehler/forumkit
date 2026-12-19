import { lstat, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import {
  appHost,
  assertOutsideWorktrees,
  baseEnvironment,
  type Credentials,
  cacheDirectory,
  credentialsFile,
  forumkitStateRoot,
  legacyStateDirectory,
  localHost,
  localPort,
  registryDirectory,
  setupFile,
  type Target,
  xdgCacheHome,
} from './model';
import { command, directory, json, save, task } from './runtime';

export type Setup = {
  version: 1;
  root: string;
  id: string;
  phase: 'incomplete' | 'complete';
  updatedAt: string;
};

/** Every checkout of this repository. Local state must be outside all of them. */
export const parseWorktreePaths = (output: string) =>
  output
    .split('\0')
    .filter((field) => field.startsWith('worktree '))
    .map((field) => field.slice('worktree '.length));

export const ensureCacheTree = (root: string, worktrees: string[]) =>
  Effect.gen(function* () {
    const cacheRoot = xdgCacheHome();
    const cacheForumkit = join(cacheRoot, 'forumkit');
    const cacheInstances = join(cacheForumkit, 'instances');
    const target = cacheDirectory(root);
    for (const location of [cacheForumkit, cacheInstances, target])
      yield* Effect.try(() => assertOutsideWorktrees(location, worktrees));
    for (const folder of [cacheForumkit, cacheInstances, target]) yield* directory(folder);
  });

export const worktreeRoots = (root: string) =>
  command(['git', 'worktree', 'list', '--porcelain', '-z'], {
    cwd: root,
    env: baseEnvironment(),
  }).pipe(
    Effect.flatMap((output) =>
      task(() =>
        Promise.all(
          parseWorktreePaths(output).map((path) => realpath(path).catch(() => undefined)),
        ),
      ),
    ),
    Effect.map((roots) => roots.filter((r): r is string => r !== undefined)),
  );

export const ensureStateTree = (t: Target) =>
  Effect.gen(function* () {
    const worktrees = yield* worktreeRoots(t.root);
    for (const location of [forumkitStateRoot()])
      yield* Effect.try(() => assertOutsideWorktrees(location, [...worktrees, t.root]));
    for (const folder of [
      forumkitStateRoot(),
      join(forumkitStateRoot(), 'instances'),
      join(forumkitStateRoot(), 'locks'),
      t.state,
      join(t.state, 'objects/core'),
      join(t.state, 'objects/solver'),
      join(t.state, 'jobs'),
      join(t.state, 'logs'),
      join(t.state, 'processes'),
      registryDirectory(),
    ])
      yield* directory(folder);
    yield* ensureCacheTree(t.root, [...worktrees, t.root]);
  });

export const readSetup = (t: Target) =>
  json<Setup>(setupFile(t)).pipe(
    Effect.map((s) =>
      s.version === 1 &&
      s.root === t.root &&
      s.id === t.id &&
      ['incomplete', 'complete'].includes(s.phase)
        ? s
        : undefined,
    ),
    Effect.catch(() => Effect.succeed(undefined)),
  );
export const markSetup = (t: Target, phase: Setup['phase']) =>
  save(setupFile(t), {
    version: 1,
    root: t.root,
    id: t.id,
    phase,
    updatedAt: new Date().toISOString(),
  } satisfies Setup);
export const beginSetup = (t: Target, credentials: Credentials) =>
  Effect.gen(function* () {
    yield* markSetup(t, 'incomplete');
    yield* save(credentialsFile(t), credentials);
  });
export const completeSetup = (t: Target, registryFile: string, entry: unknown) =>
  Effect.gen(function* () {
    yield* save(registryFile, entry);
    yield* markSetup(t, 'complete');
  });
/** Credentials alone never authorize a start; only a completed setup does. */
export const requireSetup = (t: Target) =>
  readSetup(t).pipe(
    Effect.flatMap((s) =>
      s?.phase === 'complete'
        ? Effect.void
        : Effect.fail(
            new Error(
              'Setup is missing or incomplete for this worktree. Run scripts/local-dev/run setup.',
            ),
          ),
    ),
  );

const exists = (path: string) =>
  task(async () => {
    try {
      await lstat(path);
      return true;
    } catch {
      return false;
    }
  });
const realDirectory = (path: string) =>
  task(async () => {
    const info = await lstat(path);
    if (!info.isDirectory()) throw new Error('not a directory');
  });

export const legacyCredentialsPresent = (t: Target) =>
  exists(join(legacyStateDirectory(t.root), 'credentials.json'));

type LegacyCredentials = Omit<Credentials, 'version' | 'app'> & { version: 1 };

/**
 * Worktree-local state from earlier revisions held generated secrets under `.local-dev/<id>` inside
 * the checkout, where Vite could serve it. Valid credentials move to the private state tree and the
 * in-worktree copies are removed. Anything that is not an exact, private, matching file is rejected
 * without reading further. Build output and logs left behind there hold no credentials.
 */
export const migrateLegacyState = (t: Target) =>
  Effect.gen(function* () {
    const legacy = legacyStateDirectory(t.root);
    const legacyCredentials = join(legacy, 'credentials.json');
    if (!(yield* exists(legacyCredentials))) return 'none' as const;
    const reject = () =>
      new Error(
        'Credentials from an earlier runner exist inside this worktree and were rejected. Remove .local-dev/<id>/credentials.json, then run setup again.',
      );
    yield* realDirectory(join(t.root, '.local-dev')).pipe(Effect.mapError(reject));
    yield* realDirectory(legacy).pipe(Effect.mapError(reject));
    let outcome: 'migrated' | 'superseded' = 'superseded';
    if (!(yield* exists(credentialsFile(t)))) {
      const old = yield* json<LegacyCredentials>(legacyCredentials).pipe(Effect.mapError(reject));
      yield* Effect.try({
        try: () => {
          if (old.version !== 1 || old.root !== t.root || old.id !== t.id) throw reject();
          localHost(old.admin.host);
          localPort(old.admin.port);
        },
        catch: reject,
      });
      const current: Credentials = {
        ...old,
        version: 2,
        app: { host: appHost(old.admin.host.startsWith('/') ? '127.0.0.1' : old.admin.host) },
      };
      yield* markSetup(t, 'incomplete');
      yield* save(credentialsFile(t), current);
      outcome = 'migrated';
    }
    yield* task(() => rm(join(legacy, 'processes'), { recursive: true, force: true }));
    yield* task(() => rm(join(legacy, 'instance.json'), { force: true }));
    // Keep the migration trigger until every other legacy record has been removed. If cleanup
    // fails, the next setup can retry without overwriting the current credentials.
    yield* task(() => rm(legacyCredentials, { force: true }));
    return outcome;
  });
