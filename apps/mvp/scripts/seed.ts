/**
 * Seeds the synthetic demo: local organizer account (signup stays disabled),
 * a small human-review event and optionally the 1,200-participant benchmark.
 *
 *   bun run db:seed                 # small fixture, preferences open
 *   bun run db:seed -- --large      # also the 1,200-participant benchmark event
 *   bun run db:seed -- --reset-password
 *
 * Secrets (organizer password, invitation codes) are written only to
 * owner-only files under apps/mvp/.local/, never to stdout.
 */
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Effect } from 'effect';
import { groupCode } from '../src/domain/codes';
import { toCsv } from '../src/domain/csv';
import { largeEvent, smallEvent } from '../src/domain/fixtures';
import { createAuth } from '../src/server/auth.server';
import { loadConfig } from '../src/server/config.server';
import { makeAppLayer } from '../src/server/runtime.server';
import { bootstrapOrganizer, DEMO_ORGANIZER_EMAIL, seedFixture } from '../src/server/seed.server';

const config = loadConfig();
const localDir = resolve(import.meta.dir, '..', '.local');
const args = new Set(Bun.argv.slice(2));

const { auth, pool } = createAuth(config);
const organizer = await bootstrapOrganizer(auth, DEMO_ORGANIZER_EMAIL, {
  resetPassword: args.has('--reset-password'),
});
await pool.end();

const fixtures = [smallEvent, ...(args.has('--large') ? [largeEvent] : [])];
const program = Effect.gen(function* () {
  const results = [];
  for (const fixture of fixtures) {
    const result = yield* seedFixture({
      fixture,
      organizerUserId: organizer.userId,
      state: 'preferences_open',
      responseRate: fixture === smallEvent ? 0.85 : 0.92,
      keepOpenPerSchool: fixture === smallEvent ? 3 : 0,
    });
    results.push({ fixture, result });
  }
  return results;
}).pipe(Effect.provide(makeAppLayer(config, 4)));

const results = await Effect.runPromise(program).catch((error: unknown) => {
  console.error('Seeding failed:', error instanceof Error ? error.message : 'unknown error');
  process.exit(1);
});

await mkdir(localDir, { recursive: true, mode: 0o700 });
await chmod(localDir, 0o700);
if (organizer.password === null && results.every((r) => !r.result.created)) {
  console.info(
    `Nothing new to seed in ${config.databaseName}; kept apps/mvp/.local/demo-access.txt.\n` +
      `Start the app with \`bun run dev\` and open ${config.baseUrl.origin}/orga`,
  );
  process.exit(0);
}
const accessFile = join(localDir, 'demo-access.txt');
const lines: string[] = [
  'ForumKit MVP demo access (synthetic, local only). Do not share or commit.',
  `Generated: ${new Date().toISOString()}`,
  '',
  `Organizer login: ${config.baseUrl.origin}/orga/anmelden`,
  `  E-Mail:   ${DEMO_ORGANIZER_EMAIL}`,
  organizer.password
    ? `  Passwort: ${organizer.password}`
    : '  Passwort: unchanged (run `bun run db:seed -- --reset-password` to set a new one)',
  '',
];
for (const { fixture, result } of results) {
  if (!result.created) {
    lines.push(`Event "${fixture.name}" already existed; codes were not regenerated.`, '');
    continue;
  }
  const open = result.participantCodes.filter((c) => !c.submitted).slice(0, 6);
  lines.push(
    `Event "${fixture.name}"`,
    `  Scanner (${config.baseUrl.origin}/scan): ${groupCode(result.scannerCode ?? '')}`,
    `  Participants without preferences yet (${config.baseUrl.origin}/teilnahme):`,
    ...open.map((c) => `    ${c.ref}  ${groupCode(c.code)}`),
    `  All participant codes: .local/codes-${fixture.slug}.csv`,
    '',
  );
  const codesFile = join(localDir, `codes-${fixture.slug}.csv`);
  await writeFile(
    codesFile,
    toCsv([
      ['referenz', 'anzeigename', 'code', 'wuensche_abgegeben'],
      ...result.participantCodes.map((c) => [
        c.ref,
        c.label,
        groupCode(c.code),
        c.submitted ? 'ja' : 'nein',
      ]),
    ]),
    { mode: 0o600 },
  );
  await chmod(codesFile, 0o600);
}
await writeFile(accessFile, `${lines.join('\n')}\n`, { mode: 0o600 });
await chmod(accessFile, 0o600);

console.info(
  [
    `Seeded ${results.filter((r) => r.result.created).length} new synthetic event(s) into ${config.databaseName}.`,
    'Login and invitation codes: apps/mvp/.local/demo-access.txt (owner-only file).',
    `Start the app with \`bun run dev\` and open ${config.baseUrl.origin}/orga`,
  ].join('\n'),
);
