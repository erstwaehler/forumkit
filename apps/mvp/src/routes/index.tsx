import { createFileRoute, Link, redirect } from '@tanstack/react-router';
import { DoorOpen, Info, LayoutDashboard, Ticket } from 'lucide-react';
import { getRoles } from '../functions/access.functions';

const roleTargets = {
  organizer: {
    to: '/orga',
    title: 'Organisation',
    text: 'Veranstaltungen planen und steuern.',
    icon: LayoutDashboard,
  },
  participant: {
    to: '/teilnahme/themen',
    title: 'Meine Teilnahme',
    text: 'Wünsche, Zeitplan und Pass.',
    icon: Ticket,
  },
  scanner: {
    to: '/scan',
    title: 'Einlass-Scanner',
    text: 'Pässe am Eingang prüfen.',
    icon: DoorOpen,
  },
  infopoint: {
    to: '/info',
    title: 'Info-Point',
    text: 'Zeitplan und Raum einer Person nachschlagen.',
    icon: Info,
  },
} as const;
type Role = keyof typeof roleTargets;

/**
 * Role router: a browser with exactly one active role goes straight to that
 * view; with several, the person chooses; with none, the page explains how to
 * get in (invitation link or organizer login).
 */
export const Route = createFileRoute('/')({
  head: () => ({ meta: [{ title: 'ForumKit Demo' }] }),
  beforeLoad: async () => {
    const result = await getRoles();
    const roles = result.ok
      ? (Object.keys(roleTargets) as Role[]).filter((r) => result.data[r])
      : [];
    if (roles.length === 1 && roles[0]) throw redirect({ to: roleTargets[roles[0]].to });
    return { roles };
  },
  component: Home,
});

function Home() {
  const { roles } = Route.useRouteContext();
  return (
    <main id="inhalt" className="mx-auto max-w-3xl px-4 py-10 sm:py-16">
      <p className="text-sm font-semibold text-forest">ForumKit · Demo</p>
      <h1 className="mt-2 text-3xl font-semibold">Erstwählerforum</h1>
      {roles.length > 0 ? (
        <>
          <p className="mt-3 text-muted">Wähle, womit du weitermachen möchtest.</p>
          <ul className="mt-6 grid gap-3 sm:grid-cols-2">
            {roles.map((role) => {
              const t = roleTargets[role];
              return (
                <li key={role}>
                  <Link
                    to={t.to}
                    className="flex h-full gap-3 rounded-md border border-rule bg-surface p-4 hover:border-forest"
                  >
                    <t.icon className="mt-0.5 size-5 shrink-0 text-forest" aria-hidden="true" />
                    <span>
                      <span className="block text-lg font-semibold">{t.title}</span>
                      <span className="block text-sm text-muted">{t.text}</span>
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </>
      ) : (
        <div className="mt-6 grid gap-4 sm:grid-cols-2">
          <section className="rounded-md border border-rule bg-surface p-5">
            <h2 className="flex items-center gap-2 text-lg font-semibold">
              <Ticket className="size-5 text-forest" aria-hidden="true" />
              Du nimmst teil?
            </h2>
            <p className="mt-2 text-sm text-muted">
              Öffne den persönlichen Einladungslink, den du von deiner Schule bekommen hast. Danach
              landest du direkt bei deinen Themenwünschen.
            </p>
            <Link
              to="/teilnahme"
              className="mt-3 inline-block text-sm font-semibold text-forest underline"
            >
              Ich habe nur einen Code
            </Link>
          </section>
          <section className="rounded-md border border-rule bg-surface p-5">
            <h2 className="flex items-center gap-2 text-lg font-semibold">
              <LayoutDashboard className="size-5 text-forest" aria-hidden="true" />
              Du organisierst?
            </h2>
            <p className="mt-2 text-sm text-muted">
              Melde dich mit deinem Orga-Konto an. Helfende am Einlass und am Info-Point bekommen
              einen eigenen Link vom Orga-Team.
            </p>
            <Link
              to="/orga/anmelden"
              className="mt-3 inline-block text-sm font-semibold text-forest underline"
            >
              Zur Orga-Anmeldung
            </Link>
          </section>
        </div>
      )}
      <p className="mt-10 text-xs text-muted">
        Überparteiliche Veranstaltung zur politischen Bildung. Diese Demo enthält nur erfundene
        Daten.
      </p>
    </main>
  );
}
