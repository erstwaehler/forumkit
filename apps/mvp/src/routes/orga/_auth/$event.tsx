import {
  createFileRoute,
  Link,
  Outlet,
  useNavigate,
  useRouteContext,
} from '@tanstack/react-router';
import { ArrowLeft, LogOut } from 'lucide-react';
import { CommandPalette } from '../../../components/command-palette';
import { Combobox } from '../../../components/overlay';
import { PhaseSteps } from '../../../components/phase';
import { Badge, Button, Notice } from '../../../components/ui';
import { getEventContext } from '../../../functions/orga.functions';
import { must } from '../../../lib/actions';
import { eventPages, roleLabel, usePaletteCommands, useSignOut } from '../../../lib/orga';

/**
 * Event shell. The event is resolved from the URL slug on the server and only
 * if the signed-in organizer may access it; otherwise "not found".
 */
export const Route = createFileRoute('/orga/_auth/$event')({
  beforeLoad: async ({ params }) => {
    const ctx = must(await getEventContext({ data: { slug: params.event } }), '/orga/anmelden');
    return { event: ctx.event, session: ctx };
  },
  head: ({ match }) => ({
    meta: [{ title: `${match.context.event?.name ?? 'Veranstaltung'} · ForumKit Orga` }],
  }),
  component: EventShell,
});

/** Current event summary (id, slug, name, phase, version, role, archived). */
export function useEvent() {
  return useRouteContext({ from: '/orga/_auth/$event' }).event;
}

function EventShell() {
  const { event, session } = Route.useRouteContext();
  const navigate = useNavigate();
  const signOut = useSignOut();
  const commands = usePaletteCommands({ events: session.events, current: event });
  const switchable = session.events.filter((e) => !e.archived || e.id === event.id);

  return (
    <div className="min-h-screen lg:grid lg:grid-cols-[16rem_1fr]">
      <aside className="min-w-0 border-b border-rule bg-surface lg:sticky lg:top-0 lg:h-screen lg:overflow-y-auto lg:border-r lg:border-b-0">
        <div className="flex items-center justify-between gap-2 px-4 pt-4">
          <Link
            to="/orga"
            className="inline-flex items-center gap-1 text-sm font-semibold text-forest"
          >
            <ArrowLeft className="size-4" aria-hidden="true" />
            Veranstaltungen
          </Link>
          <Button
            variant="ghost"
            size="icon"
            aria-label="Abmelden"
            title="Abmelden"
            onClick={() => void signOut()}
          >
            <LogOut className="size-4" aria-hidden="true" />
          </Button>
        </div>
        <div className="grid min-w-0 gap-2 p-4">
          <Combobox
            label="Veranstaltung wechseln"
            value={event.id}
            placeholder="Veranstaltung suchen …"
            options={switchable.map((e) => ({
              value: e.id,
              label: e.name,
              group: e.organizationName,
              ...(e.archived ? { hint: 'archiviert' } : {}),
            }))}
            onSelect={(id) => {
              const target = session.events.find((e) => e.id === id);
              if (target) void navigate({ to: '/orga/$event', params: { event: target.slug } });
            }}
          />
          <div className="flex flex-wrap gap-1">
            <Badge>{roleLabel[event.role]}</Badge>
            {event.archived ? <Badge tone="warn">Archiviert</Badge> : null}
          </div>
          <CommandPalette commands={commands} />
        </div>
        <nav aria-label="Veranstaltung" className="overflow-x-auto px-2 pb-3">
          <ul className="flex gap-1 lg:flex-col">
            {eventPages.map((page) => (
              <li key={page.to}>
                <Link
                  to={page.to}
                  params={{ event: event.slug }}
                  activeOptions={{ exact: 'exact' in page }}
                  className="flex items-center gap-2 whitespace-nowrap rounded px-3 py-2 text-sm font-medium text-ink hover:bg-forest-wash"
                  activeProps={{
                    className: 'bg-forest-wash text-forest font-semibold',
                    'aria-current': 'page',
                  }}
                >
                  <page.icon className="size-4 text-muted" aria-hidden="true" />
                  {page.label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
      </aside>
      <main id="inhalt" className="min-w-0 px-4 py-5 sm:px-8">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-semibold text-muted">{event.name}</p>
          <PhaseSteps phase={event.phase} />
        </div>
        {event.archived ? (
          <div className="mb-4">
            <Notice tone="warn" title="Archiviert – nur lesbar">
              Stelle die Veranstaltung in der Übersicht aller Veranstaltungen wieder her, um sie zu
              bearbeiten.
            </Notice>
          </div>
        ) : null}
        <Outlet />
      </main>
    </div>
  );
}
