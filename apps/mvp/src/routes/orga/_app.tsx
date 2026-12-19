import {
  createFileRoute,
  Link,
  Outlet,
  useNavigate,
  useRouteContext,
} from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { type FormEvent, useState } from 'react';
import { Badge, Button, Field, Input, Notice, Panel, Select } from '../../components/ui';
import { isPhase, phaseLabel } from '../../domain/phases';
import { createEvent, getOrgaContext, selectEvent } from '../../functions/orga.functions';
import { must, useAction } from '../../lib/actions';

export const Route = createFileRoute('/orga/_app')({
  beforeLoad: async () => ({ orga: must(await getOrgaContext(), '/orga/anmelden') }),
  component: OrgaLayout,
});

/** Organizer context for child routes (user, events, selected event id). */
export function useOrga() {
  return useRouteContext({ from: '/orga/_app' }).orga;
}

const nav = [
  { to: '/orga', label: 'Übersicht', exact: true },
  { to: '/orga/veranstaltung', label: 'Veranstaltung' },
  { to: '/orga/schulen', label: 'Schulen' },
  { to: '/orga/teilnehmer', label: 'Teilnehmende' },
  { to: '/orga/themen', label: 'Themen' },
  { to: '/orga/raeume', label: 'Räume' },
  { to: '/orga/zeitplan', label: 'Zeitplan' },
  { to: '/orga/zuteilung', label: 'Zuteilung' },
  { to: '/orga/einlass', label: 'Einlass' },
] as const;

function OrgaLayout() {
  const orga = useOrga();
  const navigate = useNavigate();
  const select = useServerFn(selectEvent);
  const action = useAction();
  const current = orga.events.find((e) => e.id === orga.eventId);

  async function signOut() {
    await fetch('/api/auth/sign-out', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    await navigate({ to: '/orga/anmelden' });
  }

  return (
    <div className="min-h-screen lg:grid lg:grid-cols-[15rem_1fr]">
      <aside className="border-b border-rule bg-surface lg:min-h-screen lg:border-r lg:border-b-0">
        <div className="flex items-center justify-between gap-2 p-4">
          <Link to="/orga" className="font-semibold text-forest">
            ForumKit Orga
          </Link>
          <Button variant="ghost" size="sm" onClick={signOut}>
            Abmelden
          </Button>
        </div>
        {orga.events.length > 0 ? (
          <div className="px-4 pb-3">
            <Field label="Veranstaltung">
              {(p) => (
                <Select
                  {...p}
                  value={orga.eventId ?? ''}
                  onChange={(e) =>
                    void action.run(() => select({ data: { eventId: e.target.value } }))
                  }
                >
                  {orga.events.map((e) => (
                    <option key={e.id} value={e.id}>
                      {e.name}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            {current && isPhase(current.phase) ? (
              <p className="mt-2">
                <Badge tone="info">{phaseLabel[current.phase]}</Badge>
              </p>
            ) : null}
          </div>
        ) : null}
        <nav aria-label="Organisation" className="overflow-x-auto px-2 pb-3">
          <ul className="flex gap-1 lg:flex-col">
            {nav.map((item) => (
              <li key={item.to}>
                <Link
                  to={item.to}
                  activeOptions={{ exact: 'exact' in item }}
                  className="block whitespace-nowrap rounded px-3 py-2 text-sm font-medium text-ink hover:bg-forest-wash"
                  activeProps={{
                    className: 'bg-forest-wash text-forest font-semibold',
                    'aria-current': 'page',
                  }}
                >
                  {item.label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        <p className="hidden px-4 pb-4 text-xs text-muted lg:block">
          Angemeldet als {orga.user.name}
        </p>
      </aside>
      <main id="inhalt" className="min-w-0 px-4 py-6 sm:px-8">
        {orga.eventId ? <Outlet /> : <CreateFirstEvent />}
      </main>
    </div>
  );
}

export function CreateEventForm({ onDone }: { onDone?: () => void }) {
  const create = useServerFn(createEvent);
  const action = useAction();
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const f = new FormData(event.currentTarget);
    const ok = await action.run(() =>
      create({
        data: {
          name: String(f.get('name') ?? ''),
          slug: String(f.get('slug') ?? ''),
          timeZone: String(f.get('timeZone') ?? ''),
          startsOn: String(f.get('startsOn') ?? ''),
        },
      }),
    );
    if (ok) onDone?.();
  }
  return (
    <form onSubmit={submit} className="grid gap-4 sm:grid-cols-2">
      <Field label="Name">{(p) => <Input {...p} name="name" required maxLength={120} />}</Field>
      <Field label="Kürzel (URL-tauglich)" hint="z. B. forum-2027, nur a–z, 0–9 und -">
        {(p) => <Input {...p} name="slug" required pattern="[a-z0-9][a-z0-9-]{1,62}" />}
      </Field>
      <Field label="Zeitzone">
        {(p) => <Input {...p} name="timeZone" defaultValue="Europe/Berlin" required />}
      </Field>
      <Field label="Datum">{(p) => <Input {...p} name="startsOn" type="date" required />}</Field>
      {action.error ? (
        <div className="sm:col-span-2">
          <Notice tone="danger">{action.error}</Notice>
        </div>
      ) : null}
      <div className="sm:col-span-2">
        <Button type="submit" busy={action.busy}>
          Veranstaltung als Entwurf anlegen
        </Button>
      </div>
    </form>
  );
}

function CreateFirstEvent() {
  const [done, setDone] = useState(false);
  return (
    <Panel
      title="Erste Veranstaltung anlegen"
      description="Du bist noch keiner Veranstaltung zugeordnet."
    >
      {done ? (
        <Notice tone="ok">Angelegt.</Notice>
      ) : (
        <CreateEventForm onDone={() => setDone(true)} />
      )}
    </Panel>
  );
}
