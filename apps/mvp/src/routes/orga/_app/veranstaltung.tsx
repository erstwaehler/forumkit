import { createFileRoute } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { type FormEvent, useState } from 'react';
import { PhaseControls } from '../../../components/phase';
import { Button, Field, Input, Notice, Panel } from '../../../components/ui';
import { getStructure, updateEvent } from '../../../functions/orga.functions';
import { must, useAction } from '../../../lib/actions';
import { CreateEventForm } from '../_app';

export const LOCKED =
  'Die Zuteilung ist veröffentlicht. Ziehe die Veröffentlichung zurück, um Struktur und Teilnehmende zu ändern.';

export const Route = createFileRoute('/orga/_app/veranstaltung')({
  head: () => ({ meta: [{ title: 'Veranstaltung · ForumKit Orga' }] }),
  loader: async () => must(await getStructure(), '/orga/anmelden'),
  component: EventSettings,
});

function EventSettings() {
  const { event } = Route.useLoaderData();
  const update = useServerFn(updateEvent);
  const action = useAction();
  const [saved, setSaved] = useState(false);
  const draft = event.phase === 'draft';

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setSaved(false);
    const f = new FormData(e.currentTarget);
    const get = (k: string) => String(f.get(k) ?? '');
    const ok = await action.run(() =>
      update({
        data: {
          eventId: event.id,
          version: event.version,
          name: get('name'),
          venue: get('venue'),
          timeZone: draft ? get('timeZone') : event.timeZone,
          startsOn: get('startsOn'),
          endsOn: get('endsOn'),
          preferencesOpenFrom: get('from') || null,
          preferencesOpenUntil: get('until') || null,
          preferenceCount: draft ? Number(get('preferenceCount')) : event.preferenceCount,
          assignmentCount: draft ? Number(get('assignmentCount')) : event.assignmentCount,
          marketName: get('marketName'),
          marketLocation: get('marketLocation'),
        },
      }),
    );
    if (ok) setSaved(true);
  }

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">Veranstaltung</h1>
      <Panel title="Phase">
        <PhaseControls eventId={event.id} phase={event.phase} version={event.version} />
      </Panel>
      <Panel
        title="Grunddaten"
        description="Alle Angaben sind synthetisch. Zeiten gelten in der Zeitzone der Veranstaltung."
      >
        <form key={event.version} onSubmit={submit} className="grid gap-4 md:grid-cols-2">
          <Field label="Name">
            {(p) => <Input {...p} name="name" defaultValue={event.name} maxLength={120} />}
          </Field>
          <Field label="Ort">
            {(p) => (
              <Input
                {...p}
                name="venue"
                defaultValue={event.venue}
                maxLength={160}
                required={false}
              />
            )}
          </Field>
          <Field label="Erster Tag">
            {(p) => <Input {...p} name="startsOn" type="date" defaultValue={event.startsOn} />}
          </Field>
          <Field label="Letzter Tag">
            {(p) => <Input {...p} name="endsOn" type="date" defaultValue={event.endsOn} />}
          </Field>
          <Field
            label="Zeitzone"
            hint={draft ? 'IANA-Name, z. B. Europe/Berlin' : 'Nur im Entwurf änderbar'}
          >
            {(p) => (
              <Input {...p} name="timeZone" defaultValue={event.timeZone} disabled={!draft} />
            )}
          </Field>
          <div />
          <Field label="Wunschabgabe ab (optional)" hint="Leer lassen: ab Öffnen der Phase">
            {(p) => (
              <Input
                {...p}
                name="from"
                type="datetime-local"
                defaultValue={event.preferencesOpenFromLocal ?? ''}
                required={false}
              />
            )}
          </Field>
          <Field
            label="Wunschabgabe bis (optional)"
            hint="Danach sind keine Änderungen mehr möglich"
          >
            {(p) => (
              <Input
                {...p}
                name="until"
                type="datetime-local"
                defaultValue={event.preferencesOpenUntilLocal ?? ''}
                required={false}
              />
            )}
          </Field>
          <Field
            label="Anzahl Wünsche"
            hint={draft ? 'Standard: 3 verschiedene, gereiht' : 'Nur im Entwurf änderbar'}
          >
            {(p) => (
              <Input
                {...p}
                name="preferenceCount"
                type="number"
                min={1}
                max={6}
                defaultValue={event.preferenceCount}
                disabled={!draft}
              />
            )}
          </Field>
          <Field
            label="Gesprächsrunden je Person"
            hint={draft ? 'Standard: 2' : 'Nur im Entwurf änderbar'}
          >
            {(p) => (
              <Input
                {...p}
                name="assignmentCount"
                type="number"
                min={1}
                max={4}
                defaultValue={event.assignmentCount}
                disabled={!draft}
              />
            )}
          </Field>
          <Field label="Bezeichnung Markt-Aktivität">
            {(p) => (
              <Input {...p} name="marketName" defaultValue={event.marketName} maxLength={80} />
            )}
          </Field>
          <Field label="Ort der Markt-Aktivität">
            {(p) => (
              <Input
                {...p}
                name="marketLocation"
                defaultValue={event.marketLocation}
                maxLength={120}
                required={false}
              />
            )}
          </Field>
          <div className="flex flex-col gap-3 md:col-span-2">
            {action.error ? <Notice tone="danger">{action.error}</Notice> : null}
            {saved ? <Notice tone="ok">Gespeichert.</Notice> : null}
            <div>
              <Button type="submit" busy={action.busy}>
                Speichern
              </Button>
            </div>
          </div>
        </form>
      </Panel>
      <Panel
        title="Weitere Veranstaltung anlegen"
        description="Neue Veranstaltungen starten als Entwurf; du wirst automatisch Organisator*in."
      >
        <CreateEventForm />
      </Panel>
    </div>
  );
}
