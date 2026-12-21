/**
 * Seeds the synthetic demo: two local organizer accounts in two fictional
 * organizations (signup stays disabled), a small review event with open
 * preferences, a second isolated event and optionally the 1,200-participant
 * benchmark.
 *
 *   bun run db:seed                 # small fixture, preferences open
 *   bun run db:seed -- --large      # also the 1,200-participant benchmark event
 *   bun run db:seed -- --reset-password
 *
 * Secrets (organizer passwords, invitation links) are written only to
 * owner-only files under apps/mvp/.local/, never to stdout.
 */
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Effect } from 'effect';
import { groupCode, invitationLink } from '../src/domain/codes';
import { toCsv } from '../src/domain/csv';
import { largeEvent, otherEvent, smallEvent } from '../src/domain/fixtures';
import { createAuth } from '../src/server/auth.server';
import { loadConfig } from '../src/server/config.server';
import { makeAppLayer } from '../src/server/runtime.server';
import {
  bootstrapOrganizer,
  DEMO_ORGANIZATIONS,
  DEMO_ORGANIZER_EMAIL,
  DEMO_OTHER_ORGANIZER_EMAIL,
  ensureOrganization,
  seedFixture,
} from '../src/server/seed.server';

const config = loadConfig();
const localDir = resolve(import.meta.dir, '..', '.local');
const args = new Set(Bun.argv.slice(2));

const { auth, pool } = createAuth(config);
const resetPassword = args.has('--reset-password');
const organizer = await bootstrapOrganizer(auth, DEMO_ORGANIZER_EMAIL, { resetPassword });
const other = await bootstrapOrganizer(auth, DEMO_OTHER_ORGANIZER_EMAIL, {
  resetPassword,
  name: 'Demo-Orga Süd',
});
await pool.end();

const program = Effect.gen(function* () {
  const mainOrg = yield* ensureOrganization(DEMO_ORGANIZATIONS.main, organizer.userId);
  const otherOrg = yield* ensureOrganization(DEMO_ORGANIZATIONS.other, other.userId);
  const plan = [
    { fixture: smallEvent, org: mainOrg, user: organizer.userId, open: true },
    { fixture: otherEvent, org: otherOrg, user: other.userId, open: false },
    ...(args.has('--large')
      ? [{ fixture: largeEvent, org: mainOrg, user: organizer.userId, open: true }]
      : []),
  ];
  const results = [];
  for (const item of plan) {
    const result = yield* seedFixture({
      fixture: item.fixture,
      organizerUserId: item.user,
      organizationId: item.org,
      state: item.open ? 'preferences_open' : 'draft',
      responseRate: item.fixture === smallEvent ? 0.85 : 0.92,
      keepOpenPerSchool: item.fixture === smallEvent ? 3 : 0,
    });
    results.push({ fixture: item.fixture, result });
  }
  return results;
}).pipe(Effect.provide(makeAppLayer(config, 4)));

const results = await Effect.runPromise(program).catch((error: unknown) => {
  console.error('Seeding failed:', error instanceof Error ? error.message : 'unknown error');
  process.exit(1);
});

await mkdir(localDir, { recursive: true, mode: 0o700 });
await chmod(localDir, 0o700);
if (
  organizer.password === null &&
  other.password === null &&
  results.every((r) => !r.result.created)
) {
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
  `  ${DEMO_ORGANIZATIONS.main.name}`,
  `    E-Mail:   ${DEMO_ORGANIZER_EMAIL}`,
  organizer.password
    ? `    Passwort: ${organizer.password}`
    : '    Passwort: unchanged (run `bun run db:seed -- --reset-password` to set a new one)',
  `  ${DEMO_ORGANIZATIONS.other.name} (separate organization, for isolation checks)`,
  `    E-Mail:   ${DEMO_OTHER_ORGANIZER_EMAIL}`,
  other.password ? `    Passwort: ${other.password}` : '    Passwort: unchanged',
  '',
];
for (const { fixture, result } of results) {
  if (!result.created) {
    lines.push(`Event "${fixture.name}" already existed; codes were not regenerated.`, '');
    continue;
  }
  const open = result.participantCodes.filter((c) => !c.submitted).slice(0, 6);
  const origin = config.baseUrl.origin;
  lines.push(
    `Event "${fixture.name}"`,
    `  Scanner link:    ${invitationLink(origin, result.scannerCode ?? '')}`,
    `  Info-Point link: ${invitationLink(origin, result.infopointCode ?? '')}`,
    '  Participant links (no preferences yet):',
    ...open.map((c) => `    ${c.ref}  ${invitationLink(origin, c.code)}`),
    `  Typed fallback at ${origin}/teilnahme uses the same code, e.g. ${groupCode(open[0]?.code ?? '')}`,
    `  All participant links: .local/codes-${fixture.slug}.csv`,
    '',
  );
  const codesFile = join(localDir, `codes-${fixture.slug}.csv`);
  await writeFile(
    codesFile,
    toCsv([
      ['referenz', 'link', 'code', 'wuensche_abgegeben'],
      ...result.participantCodes.map((c) => [
        c.ref,
        invitationLink(config.baseUrl.origin, c.code),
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
