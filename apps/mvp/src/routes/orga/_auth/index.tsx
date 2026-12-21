import { createFileRoute, Link, useNavigate, useRouter } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { Archive, ArchiveRestore, CalendarPlus, LogOut, Trash2 } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { CommandPalette } from '../../../components/command-palette';
import { Choice, ConfirmDialog, Dialog, DialogContent } from '../../../components/overlay';
import { Badge, Button, Field, Input, Notice, PageHeader } from '../../../components/ui';
import { slugify } from '../../../domain/naming';
import { phaseLabel } from '../../../domain/phases';
import { createEvent, deleteEvent, setEventArchived } from '../../../functions/orga.functions';
import { useAction } from '../../../lib/actions';
import { roleLabel, usePaletteCommands, useSignOut } from '../../../lib/orga';
import type { EventSummaryDto } from '../../../server/services/membership.server';
import { useOrgaSession } from '../_auth';

export const Route = createFileRoute('/orga/_auth/')({
  validateSearch: (search: Record<string, unknown>): { neu?: boolean } =>
    search['neu'] === true || search['neu'] === 'true' ? { neu: true } : {},
  head: () => ({ meta: [{ title: 'Veranstaltungen · ForumKit Orga' }] }),
  component: EventList,
});

const dateFormat = new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium', timeZone: 'UTC' });
const formatDate = (iso: string) => dateFormat.format(new Date(`${iso}T12:00:00Z`));

function EventList() {
  const session = useOrgaSession();
  const search = Route.useSearch();
  const navigate = useNavigate();
  const signOut = useSignOut();
  const commands = usePaletteCommands({ events: session.events });
  const active = session.events.filter((e) => !e.archived);
  const archived = session.events.filter((e) => e.archived);
  const orgs = session.organizations;

  return (
    <div className="min-h-screen">
      <header className="border-b border-rule bg-surface">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3 px-4 py-3">
          <span className="font-semibold text-forest">ForumKit Orga</span>
          <div className="flex min-w-0 flex-1 items-center justify-end gap-2">
            <div className="min-w-0 max-w-60 flex-1">
              <CommandPalette commands={commands} />
            </div>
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
        </div>
      </header>
      <main id="inhalt" className="mx-auto max-w-5xl px-4 py-6">
        <PageHeader
          title="Veranstaltungen"
          description={`Angemeldet als ${session.user.name}`}
          actions={
            orgs.length > 0 ? (
              <CreateEventDialog
                open={search.neu === true}
                onOpenChange={(open) =>
                  void navigate({ to: '/orga', search: open ? { neu: true } : {}, replace: true })
                }
              />
            ) : null
          }
        />
        {orgs.length === 0 ? (
          <Notice tone="info" title="Keiner Organisation zugeordnet">
            Bitte die Administration, dich einer Organisation hinzuzufügen.
          </Notice>
        ) : null}
        {orgs.map((org) => {
          const list = active.filter((e) => e.organizationId === org.id);
          return (
            <section key={org.id} className="mb-8" aria-labelledby={`org-${org.id}`}>
              <h2 id={`org-${org.id}`} className="mb-2 text-sm font-semibold text-muted">
                {org.name}
              </h2>
              {list.length === 0 ? (
                <p className="rounded-md border border-dashed border-rule p-4 text-sm text-muted">
                  Noch keine aktive Veranstaltung.
                </p>
              ) : (
                <ul className="grid gap-3 sm:grid-cols-2">
                  {list.map((e) => (
                    <EventCard key={e.id} event={e} />
                  ))}
                </ul>
              )}
            </section>
          );
        })}
        {/* Events reachable through an event membership in an organization the user is not a member of. */}
        {active.some((e) => !orgs.some((o) => o.id === e.organizationId)) ? (
          <section className="mb-8">
            <h2 className="mb-2 text-sm font-semibold text-muted">Weitere Veranstaltungen</h2>
            <ul className="grid gap-3 sm:grid-cols-2">
              {active
                .filter((e) => !orgs.some((o) => o.id === e.organizationId))
                .map((e) => (
                  <EventCard key={e.id} event={e} />
                ))}
            </ul>
          </section>
        ) : null}
        {archived.length > 0 ? (
          <details className="rounded-md border border-rule bg-surface p-4">
            <summary className="cursor-pointer font-semibold">Archiv ({archived.length})</summary>
            <ul className="mt-3 divide-y divide-rule">
              {archived.map((e) => (
                <ArchivedRow key={e.id} event={e} />
              ))}
            </ul>
          </details>
        ) : null}
      </main>
    </div>
  );
}

function EventCard({ event }: { event: EventSummaryDto }) {
  const archive = useServerFn(setEventArchived);
  const action = useAction();
  const rate =
    event.participants === 0 ? 0 : Math.round((event.submissions / event.participants) * 100);
  return (
    <li className="flex flex-col gap-3 rounded-md border border-rule bg-surface p-4">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <Link
            to="/orga/$event"
            params={{ event: event.slug }}
            className="font-semibold text-ink hover:text-forest hover:underline"
          >
            {event.name}
          </Link>
          <p className="text-sm text-muted">{formatDate(event.startsOn)}</p>
        </div>
        <Badge tone="info">{phaseLabel[event.phase]}</Badge>
      </div>
      <p className="text-sm">
        <span className="font-semibold tabular-nums">{event.participants}</span> Teilnehmende ·{' '}
        <span className="font-semibold tabular-nums">{rate} %</span> Rückmeldungen
      </p>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Badge>{roleLabel[event.role]}</Badge>
        <ConfirmDialog
          trigger={
            <Button variant="ghost" size="sm">
              <Archive className="size-4" aria-hidden="true" />
              Archivieren
            </Button>
          }
          title={`„${event.name}“ archivieren?`}
          description="Archivierte Veranstaltungen sind nur noch lesbar und erscheinen im Archiv. Du kannst sie jederzeit wiederherstellen."
          confirmLabel="Archivieren"
          busy={action.busy}
          error={action.error}
          onConfirm={() =>
            action.run(() =>
              archive({ data: { eventId: event.id, version: event.version, archived: true } }),
            )
          }
        />
      </div>
    </li>
  );
}

function ArchivedRow({ event }: { event: EventSummaryDto }) {
  const archive = useServerFn(setEventArchived);
  const remove = useServerFn(deleteEvent);
  const restore = useAction();
  const del = useAction();
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 py-3">
      <div>
        <Link
          to="/orga/$event"
          params={{ event: event.slug }}
          className="font-semibold hover:underline"
        >
          {event.name}
        </Link>
        <p className="text-sm text-muted">
          {event.organizationName} · {formatDate(event.startsOn)}
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="secondary"
          size="sm"
          busy={restore.busy}
          onClick={() =>
            void restore.run(() =>
              archive({ data: { eventId: event.id, version: event.version, archived: false } }),
            )
          }
        >
          <ArchiveRestore className="size-4" aria-hidden="true" />
          Wiederherstellen
        </Button>
        {event.role === 'owner' ? (
          <ConfirmDialog
            trigger={
              <Button variant="danger" size="sm">
                <Trash2 className="size-4" aria-hidden="true" />
                Endgültig löschen
              </Button>
            }
            title="Veranstaltung endgültig löschen?"
            description="Alle Schulen, Teilnehmenden, Wünsche, Zuteilungen und Einlassdaten dieser Veranstaltung werden unwiderruflich gelöscht."
            confirmLabel="Endgültig löschen"
            typeToConfirm={event.slug}
            busy={del.busy}
            error={del.error}
            onConfirm={(typed) =>
              del.run(() => remove({ data: { eventId: event.id, confirmSlug: typed } }))
            }
          />
        ) : null}
      </div>
      {restore.error ? <Notice tone="danger">{restore.error}</Notice> : null}
    </li>
  );
}

function CreateEventDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const session = useOrgaSession();
  const create = useServerFn(createEvent);
  const action = useAction();
  const navigate = useNavigate();
  const router = useRouter();
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugEdited, setSlugEdited] = useState(false);
  const [orgId, setOrgId] = useState(session.organizations[0]?.id ?? '');

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const created = await action.run(
      () =>
        create({
          data: {
            organizationId: orgId,
            name,
            slug: slugEdited ? slug : slugify(name),
            timeZone: 'Europe/Berlin',
            startsOn: String(f.get('startsOn') ?? ''),
          },
        }),
      { invalidate: false },
    );
    if (created) {
      await router.invalidate();
      await navigate({ to: '/orga/$event/einstellungen', params: { event: created.slug } });
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <Button onClick={() => onOpenChange(true)}>
        <CalendarPlus className="size-4" aria-hidden="true" />
        Neue Veranstaltung
      </Button>
      <DialogContent
        title="Neue Veranstaltung"
        description="Startet als Entwurf. Schulen, Themen und Räume legst du danach an."
      >
        <form onSubmit={submit} className="grid gap-4">
          {session.organizations.length > 1 ? (
            <Field label="Organisation">
              {(p) => (
                <Choice
                  {...p}
                  value={orgId}
                  onValueChange={setOrgId}
                  options={session.organizations.map((o) => ({ value: o.id, label: o.name }))}
                />
              )}
            </Field>
          ) : null}
          <Field label="Name">
            {(p) => (
              <Input
                {...p}
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                maxLength={120}
                placeholder="z. B. Erstwählerforum Hamburg 2027"
              />
            )}
          </Field>
          <Field label="Adresse" hint={`/orga/${slugEdited ? slug : slugify(name || 'neu')}`}>
            {(p) => (
              <Input
                {...p}
                value={slugEdited ? slug : slugify(name)}
                onChange={(e) => {
                  setSlugEdited(true);
                  setSlug(e.target.value);
                }}
                pattern="[a-z0-9][a-z0-9\-]{1,62}"
                className="font-mono text-sm"
              />
            )}
          </Field>
          <Field label="Datum">
            {(p) => <Input {...p} name="startsOn" type="date" required />}
          </Field>
          {action.error ? <Notice tone="danger">{action.error}</Notice> : null}
          <div className="flex justify-end">
            <Button type="submit" busy={action.busy}>
              Anlegen
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
