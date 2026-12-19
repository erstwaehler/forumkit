// Explicitly selected local email profiles only. Uses synthetic .invalid recipients.
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { Effect } from 'effect';
import { MailerV1 } from '../../packages/proto/src';
import type { Session } from '../../scripts/local-dev/model';
import { command, task } from '../../scripts/local-dev/runtime';

const roots = Bun.argv.slice(2).map((value) => resolve(value));
if (roots.length !== 2 || roots[0] === roots[1])
  throw new Error('Pass two distinct explicit synthetic email worktrees');
const { credentials, Metadata } = await import(
  Bun.resolveSync('@grpc/grpc-js', join(process.cwd(), 'packages/proto'))
);
await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const profiles: { session: Session; inbox: string; client: MailerV1.MailerServiceClient }[] =
        [];
      for (const root of roots) {
        const status = JSON.parse(
          yield* command(['scripts/local-dev/run', 'status'], { cwd: root }),
        ) as { sessions: Session[] };
        const session = status.sessions[0];
        assert.ok(session);
        assert.ok(session.name.endsWith('-email'));
        const sink = session.urls.filter((url) => url.name === 'sink');
        const inbox = sink[1]?.local;
        assert.ok(inbox);
        const endpoint = session.urls.find((url) => url.name === 'mailer');
        assert.ok(endpoint);
        const client = yield* Effect.acquireRelease(
          Effect.sync(
            () =>
              new MailerV1.MailerServiceClient(
                `127.0.0.1:${endpoint.port}`,
                credentials.createInsecure(),
              ),
          ),
          (c) => Effect.sync(() => c.close()),
        );
        profiles.push({ session, inbox, client });
      }
      const count = (inbox: string) =>
        task(async () => {
          const response = await fetch(`${inbox}/api/v1/messages`, {
            signal: AbortSignal.timeout(5_000),
          });
          assert.equal(response.status, 200);
          return ((await response.json()) as { total: number }).total;
        });
      const send = (client: MailerV1.MailerServiceClient, recipient: string) =>
        task(
          () =>
            new Promise<MailerV1.SubmitEmailResponse>((resolve, reject) =>
              client.submitEmail(
                {
                  jobId: crypto.randomUUID(),
                  templateId: 'native-acceptance',
                  recipientAddress: recipient,
                  subject: 'Synthetic local sink check',
                  textBody: 'Synthetic local development check only.',
                },
                new Metadata(),
                { deadline: new Date(Date.now() + 5_000) },
                (error, value) =>
                  error ? reject(new Error('Local sink rejected message')) : resolve(value),
              ),
            ),
        );
      const a = profiles[0];
      const b = profiles[1];
      assert.ok(a && b);
      const beforeA = yield* count(a.inbox);
      const beforeB = yield* count(b.inbox);
      yield* send(a.client, 'probe@forumkit.invalid');
      assert.equal(yield* count(a.inbox), beforeA + 1);
      assert.equal(yield* count(b.inbox), beforeB);
      yield* send(b.client, 'probe@forumkit.invalid');
      assert.equal(yield* count(a.inbox), beforeA + 1);
      assert.equal(yield* count(b.inbox), beforeB + 1);
      const rejected = yield* send(a.client, 'probe@example.invalid').pipe(
        Effect.match({ onSuccess: () => false, onFailure: () => true }),
      );
      assert.equal(rejected, true, 'native sink must reject all other domains');
      console.info(
        JSON.stringify({
          result: 'passed',
          isolatedMailpitInboxes: 2,
          mailerGrpcToSink: 2,
          nonSyntheticDomainRejected: true,
        }),
      );
    }),
  ),
);
