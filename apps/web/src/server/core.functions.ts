import { requireAppEnvironment } from '@forumkit/config/runtime';
import type { CoreV1 } from '@forumkit/proto';
import { getCoreServiceInfo } from '@forumkit/sdk/core.server';
import { notFound } from '@tanstack/react-router';
import { createServerFn } from '@tanstack/react-start';
import { getRequestHeader } from '@tanstack/react-start/server';
import { Effect } from 'effect';

export type CoreStatus =
  | { available: true; service: CoreV1.GetServiceInfoResponse }
  | { available: false; message: string };

export const getCoreStatus = createServerFn({ method: 'GET' }).handler((): Promise<CoreStatus> => {
  if (requireAppEnvironment(Bun.env['APP_ENV']) !== 'development') {
    throw notFound();
  }

  const traceparent = getRequestHeader('traceparent');
  const tracestate = getRequestHeader('tracestate');
  return Effect.runPromise(
    Effect.match(
      getCoreServiceInfo({
        ...(traceparent === undefined ? {} : { traceparent }),
        ...(tracestate === undefined ? {} : { tracestate }),
      }),
      {
        onSuccess: (service) => ({ available: true as const, service }),
        onFailure: () => ({
          available: false as const,
          message:
            'Der Core Service ist nicht erreichbar. Starte die lokale Umgebung mit just dev.',
        }),
      },
    ),
  );
});
