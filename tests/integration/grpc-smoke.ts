import { Effect } from 'effect';
import { getCoreServiceInfo } from '../../packages/sdk/src/core.server';
import { acquireProcess, setBunEnvironment, waitForHttp } from './runtime';

const databaseUrl = Bun.env['CORE_DATABASE_URL'];
if (!databaseUrl) {
  throw new Error('CORE_DATABASE_URL must target an explicitly configured local test database');
}

const root = `${import.meta.dir}/../..`;
const grpcAddress = '127.0.0.1:50071';
const healthUrl = 'http://127.0.0.1:50072/healthz';

const smoke = Effect.scoped(
  Effect.gen(function* () {
    yield* acquireProcess(() =>
      Bun.spawn([`${root}/target/debug/forumkit-core`], {
        cwd: root,
        env: {
          ...Bun.env,
          APP_ENV: 'test',
          CORE_DATABASE_URL: databaseUrl,
          CORE_GRPC_BIND: grpcAddress,
          CORE_HTTP_BIND: '127.0.0.1:50072',
        },
        stdout: 'inherit',
        stderr: 'inherit',
      }),
    );
    yield* waitForHttp(healthUrl, 'Core Service did not become ready on the local test port');
    yield* setBunEnvironment({ APP_ENV: 'test', CORE_GRPC_URL: grpcAddress });

    const service = yield* getCoreServiceInfo();
    if (
      service.serviceName !== 'forumkit-core' ||
      service.version !== '0.1.0' ||
      service.environment !== 'test'
    ) {
      return yield* Effect.fail(new Error('Core returned unexpected service information'));
    }
    yield* Effect.sync(() =>
      console.log('Bun received the generated Core Service response over native gRPC.'),
    );
  }),
);

await Effect.runPromise(smoke);
