import { requireAppEnvironment } from '@forumkit/config/runtime';
import { CoreV1 } from '@forumkit/proto';
import { credentials, Metadata } from '@grpc/grpc-js';
import { propagation, ROOT_CONTEXT } from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { Effect } from 'effect';

let propagationInitialized = false;

function initializePropagation(): void {
  if (propagationInitialized) return;
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  propagationInitialized = true;
}

function productionCredentials(): Effect.Effect<ReturnType<typeof credentials.createSsl>, Error> {
  return Effect.gen(function* () {
    const environment = yield* Effect.try({
      try: () => requireAppEnvironment(Bun.env['APP_ENV']),
      catch: () => new Error('APP_ENV is invalid'),
    });
    if (environment !== 'production') return credentials.createInsecure();

    const caPath = Bun.env['CORE_GRPC_CA_CERT'];
    const certificatePath = Bun.env['CORE_GRPC_CLIENT_CERT'];
    const keyPath = Bun.env['CORE_GRPC_CLIENT_KEY'];
    if (!caPath || !certificatePath || !keyPath) {
      return yield* Effect.fail(
        new Error('Production Core gRPC requires a CA and client certificate'),
      );
    }

    const [ca, key, certificate] = yield* Effect.tryPromise({
      try: () =>
        Promise.all([
          Bun.file(caPath).arrayBuffer(),
          Bun.file(keyPath).arrayBuffer(),
          Bun.file(certificatePath).arrayBuffer(),
        ]),
      catch: () => new Error('Could not read the configured Core gRPC certificates'),
    });
    return credentials.createSsl(Buffer.from(ca), Buffer.from(key), Buffer.from(certificate));
  });
}

export interface TraceContextHeaders {
  traceparent?: string;
  tracestate?: string;
}

export function getCoreServiceInfo(
  traceContext: TraceContextHeaders = {},
): Effect.Effect<CoreV1.GetServiceInfoResponse, Error> {
  return Effect.gen(function* () {
    const endpoint = Bun.env['CORE_GRPC_URL'];
    if (!endpoint) {
      return yield* Effect.fail(new Error('CORE_GRPC_URL must be set'));
    }

    const channelCredentials = yield* productionCredentials();
    initializePropagation();
    const carrier: Record<string, string> = {};
    if (traceContext.traceparent) carrier['traceparent'] = traceContext.traceparent;
    if (traceContext.tracestate) carrier['tracestate'] = traceContext.tracestate;
    const parentContext = propagation.extract(ROOT_CONTEXT, carrier);
    const metadata = new Metadata();
    propagation.inject(parentContext, metadata, {
      set: (target, key, value) => target.set(key, value),
    });

    const client = new CoreV1.CoreServiceClient(endpoint, channelCredentials, {
      'grpc.max_receive_message_length': 64 * 1024,
      'grpc.max_send_message_length': 64 * 1024,
    });
    return yield* Effect.tryPromise({
      try: () =>
        new Promise<CoreV1.GetServiceInfoResponse>((resolve, reject) => {
          client.getServiceInfo(
            {},
            metadata,
            { deadline: new Date(Date.now() + 2_500) },
            (error, response) => {
              if (error) reject(error);
              else resolve(response);
            },
          );
        }),
      catch: () => new Error('Core Service unavailable'),
    }).pipe(Effect.ensuring(Effect.sync(() => client.close())));
  });
}
