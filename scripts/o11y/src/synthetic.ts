import type { Exec } from './util';

/**
 * Synthetic, non-participant telemetry for drills and tests. Everything is generated: service name, method
 * names and values carry no names, e-mail addresses, tokens or identifiers of real people.
 */
export const SYNTHETIC_SERVICE = 'forumkit-synthetic';

export const randomHex = (bytes: number): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');

/** OpenMetrics text for historical gauge samples (every 5 minutes from `fromHoursAgo` to `toHoursAgo`). */
export function openMetricsBackfill(now: Date, fromHoursAgo: number, toHoursAgo: number): string {
  const lines = [
    '# TYPE forumkit_synthetic_load gauge',
    '# HELP forumkit_synthetic_load Synthetic load for restore drills.',
  ];
  const start = Math.floor(now.getTime() / 1000) - fromHoursAgo * 3600;
  const end = Math.floor(now.getTime() / 1000) - toHoursAgo * 3600;
  let value = 10;
  for (let t = start; t <= end; t += 300) {
    value = (value * 7 + 13) % 97;
    lines.push(
      `forumkit_synthetic_load{service="${SYNTHETIC_SERVICE}",method="Backfill"} ${value} ${t}`,
    );
  }
  lines.push('# EOF');
  return `${lines.join('\n')}\n`;
}

/** Create real historical TSDB blocks with the pinned promtool (Prometheus must be stopped). */
export async function createHistoricalBlocks(options: {
  readonly exec: Exec;
  readonly engine: 'docker' | 'podman';
  readonly image: string;
  readonly openMetricsFile: string;
  readonly outputDir: string;
}): Promise<void> {
  const uid = `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`;
  const result = await options.exec([
    options.engine,
    'run',
    '--rm',
    '--security-opt',
    'label=disable',
    ...(options.engine === 'podman' ? ['--userns=keep-id'] : []),
    '--user',
    uid,
    '--entrypoint',
    'promtool',
    '-v',
    `${options.openMetricsFile}:/in/backfill.om:ro`,
    '-v',
    `${options.outputDir}:/out`,
    options.image,
    'tsdb',
    'create-blocks-from',
    'openmetrics',
    '/in/backfill.om',
    '/out',
  ]);
  if (result.code !== 0) {
    throw new Error(`promtool backfill failed: ${result.stderr.slice(-300)}`);
  }
}

export type Ingest = { readonly httpUrl: string; readonly token: string };

async function post(ingest: Ingest, path: string, body: unknown): Promise<void> {
  const response = await fetch(`${ingest.httpUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ingest.token}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`ingest ${path} returned ${response.status}`);
  }
}

const str = (key: string, value: string) => ({ key, value: { stringValue: value } });

export async function sendSyntheticTrace(
  ingest: Ingest,
  traceId: string,
  now: Date,
  spans = 3,
): Promise<void> {
  const start = BigInt(now.getTime()) * 1_000_000n;
  const spanList = Array.from({ length: spans }, (_, index) => ({
    traceId,
    spanId: randomHex(8),
    name: index === 0 ? 'grpc.server' : `synthetic.step.${index}`,
    kind: index === 0 ? 2 : 1,
    startTimeUnixNano: (start + BigInt(index) * 1_000_000n).toString(),
    endTimeUnixNano: (start + BigInt(index + 5) * 1_000_000n).toString(),
    attributes: [
      str('rpc.system', 'grpc'),
      str('rpc.method', 'SyntheticCall'),
      str('rpc.service', 'forumkit.synthetic.v1.Synthetic'),
    ],
  }));
  await post(ingest, '/v1/traces', {
    resourceSpans: [
      {
        resource: {
          attributes: [
            str('service.name', SYNTHETIC_SERVICE),
            str('deployment.environment.name', 'dev'),
          ],
        },
        scopeSpans: [{ scope: { name: 'forumkit.synthetic' }, spans: spanList }],
      },
    ],
  });
}

/** Deliberately unsafe attributes (generated placeholders) to prove the Collector strips them. */
export async function sendUnsafeSyntheticTrace(
  ingest: Ingest,
  traceId: string,
  now: Date,
): Promise<void> {
  const start = BigInt(now.getTime()) * 1_000_000n;
  await post(ingest, '/v1/traces', {
    resourceSpans: [
      {
        resource: {
          attributes: [
            str('service.name', SYNTHETIC_SERVICE),
            str('user.email', 'synthetic.person@example.invalid'),
          ],
        },
        scopeSpans: [
          {
            scope: { name: 'forumkit.synthetic' },
            spans: [
              {
                traceId,
                spanId: randomHex(8),
                name: 'unsafe.attributes',
                kind: 1,
                startTimeUnixNano: start.toString(),
                endTimeUnixNano: (start + 1_000_000n).toString(),
                attributes: [
                  str('participant.id', 'synthetic-participant-0'),
                  str('http.request.body', '{"name":"Synthetic Person"}'),
                  str('authorization', 'Bearer synthetic-not-a-token'),
                  str('error.type', 'contact synthetic.person@example.invalid'),
                  str('rpc.method', 'SyntheticCall'),
                ],
              },
            ],
          },
        ],
      },
    ],
  });
}

export async function sendSyntheticLogs(
  ingest: Ingest,
  now: Date,
  count: number,
  spanSeconds: number,
): Promise<void> {
  const records = Array.from({ length: count }, (_, index) => {
    const at = now.getTime() - Math.floor((spanSeconds * 1000 * (count - index)) / count);
    return {
      timeUnixNano: (BigInt(at) * 1_000_000n).toString(),
      severityText: 'INFO',
      body: { stringValue: `synthetic tick ${index}` },
      attributes: [str('event', 'synthetic.tick')],
    };
  });
  await post(ingest, '/v1/logs', {
    resourceLogs: [
      {
        resource: {
          attributes: [
            str('service.name', SYNTHETIC_SERVICE),
            str('deployment.environment.name', 'dev'),
          ],
        },
        scopeLogs: [{ scope: { name: 'forumkit.synthetic' }, logRecords: records }],
      },
    ],
  });
}

export async function createSilence(alertmanagerUrl: string, now: Date): Promise<void> {
  const response = await fetch(`${alertmanagerUrl}/api/v2/silences`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      matchers: [
        { name: 'alertname', value: 'ForumKitSyntheticDrill', isRegex: false, isEqual: true },
      ],
      startsAt: now.toISOString(),
      endsAt: new Date(now.getTime() + 7 * 86_400_000).toISOString(),
      createdBy: 'synthetic-drill',
      comment: 'synthetic drill silence',
    }),
  });
  if (!response.ok) {
    throw new Error(`silence creation returned ${response.status}`);
  }
}
