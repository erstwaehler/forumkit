import { createFileRoute } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { type FormEvent, useState } from 'react';
import { Choice } from '../../../../components/overlay';
import { Button, Field, Input, Notice, PageHeader, Panel } from '../../../../components/ui';
import { getStructure, updateEvent } from '../../../../functions/orga.functions';
import { must, useAction } from '../../../../lib/actions';

export const LOCKED =
  'Die Zuteilung ist veröffentlicht. Ziehe die Veröffentlichung zurück, um Struktur und Teilnehmende zu ändern.';

export const Route = createFileRoute('/orga/_auth/$event/einstellungen')({
  loader: async ({ context }) =>
    must(await getStructure({ data: { eventId: context.event.id } }), '/orga/anmelden'),
  component: EventSettings,
});

function EventSettings() {
  const { event } = Route.useLoaderData();
  const update = useServerFn(updateEvent);
  const action = useAction();
  const [saved, setSaved] = useState(false);
  const [collectNames, setCollectNames] = useState(event.collectNames);
  const [policy, setPolicy] = useState<'lexicographic' | 'weighted'>(event.solverPolicy);
  const draft = event.phase === 'draft';
  const readOnly = event.archived;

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
          collectNames,
          marketCapacity: get('marketCapacity') ? Number(get('marketCapacity')) : null,
          solverPolicy: policy,
          rankWeights:
            policy === 'weighted'
              ? [1, 2, 3, 4, 5, 6].map((i) => Math.max(0, Number(get(`w${i}`)) || 0))
              : [...event.rankWeights],
        },
      }),
    );
    if (ok) setSaved(true);
  }

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Einstellungen"
        description="Zeiten gelten in der Zeitzone der Veranstaltung."
      />
      <form key={event.version} onSubmit={submit} className="flex flex-col gap-5">
        <Panel title="Veranstaltungsdaten">
          <fieldset disabled={readOnly} className="grid gap-4 md:grid-cols-2">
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
          </fieldset>
        </Panel>
        <Panel title="Wunschabgabe">
          <fieldset disabled={readOnly} className="grid gap-4 md:grid-cols-2">
            <Field label="Ab (optional)" hint="Leer lassen: ab Öffnen der Phase">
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
            <Field label="Bis (optional)" hint="Danach sind keine Änderungen mehr möglich">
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
          </fieldset>
        </Panel>
        <Panel
          title="Politischer Markt"
          description="Wird in gemischten Gruppen aus allen Schulen in den Runden ohne Gespräch besucht."
        >
          <fieldset disabled={readOnly} className="grid gap-4 md:grid-cols-2">
            <Field label="Bezeichnung">
              {(p) => (
                <Input {...p} name="marketName" defaultValue={event.marketName} maxLength={80} />
              )}
            </Field>
            <Field label="Ort">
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
          </fieldset>
        </Panel>
        <Panel
          title="Planung der Zuteilung"
          description="Vorschlag, noch nicht final abgestimmt. Vorrang hat immer, dass alle ihre Gespräche bekommen."
        >
          <fieldset disabled={readOnly} className="grid gap-4 md:grid-cols-2">
            <Field label="Ziel">
              {(p) => (
                <Choice
                  {...p}
                  value={policy}
                  onValueChange={(v) => setPolicy(v === 'weighted' ? 'weighted' : 'lexicographic')}
                  options={[
                    {
                      value: 'lexicographic',
                      label: 'Möglichst viele Erstwünsche, dann Zweitwünsche …',
                    },
                    { value: 'weighted', label: 'Gewichtete Summe der Wunschränge' },
                  ]}
                />
              )}
            </Field>
            <Field
              label="Höchstens auf dem Markt je Runde (optional)"
              hint="Wird geprüft und gemeldet; leer = keine Grenze"
            >
              {(p) => (
                <Input
                  {...p}
                  name="marketCapacity"
                  type="number"
                  min={1}
                  defaultValue={event.marketCapacity ?? ''}
                  required={false}
                />
              )}
            </Field>
            {policy === 'weighted' ? (
              <fieldset className="grid grid-cols-3 gap-2 sm:grid-cols-6 md:col-span-2">
                <legend className="mb-1 text-sm font-semibold">Gewichte je Wunschrang</legend>
                {[1, 2, 3, 4, 5, 6].slice(0, event.preferenceCount).map((i) => (
                  <Field key={i} label={`${i}. Wunsch`}>
                    {(p) => (
                      <Input
                        {...p}
                        name={`w${i}`}
                        type="number"
                        min={0}
                        max={1000}
                        defaultValue={event.rankWeights[i - 1] ?? 0}
                      />
                    )}
                  </Field>
                ))}
              </fieldset>
            ) : null}
          </fieldset>
        </Panel>
        <Panel
          title="Datenschutz"
          description="Ob Namen erfasst werden, ist noch nicht entschieden. Standard: keine Namen – Teilnehmende werden nur über eine Referenz geführt."
        >
          <fieldset disabled={readOnly} className="grid gap-3">
            <label className="flex items-start gap-3 text-sm">
              <input
                type="checkbox"
                className="mt-1 size-5 accent-[var(--fk-forest)]"
                checked={collectNames}
                onChange={(e) => setCollectNames(e.target.checked)}
              />
              <span>
                <span className="font-semibold">Namen erfassen</span>
                <span className="block text-muted">
                  Erlaubt eine Namensspalte im Import und die Namenssuche am Info-Point.
                </span>
              </span>
            </label>
            {event.collectNames && !collectNames ? (
              <Notice tone="warn">
                Beim Speichern werden alle bereits gespeicherten Namen dieser Veranstaltung
                gelöscht.
              </Notice>
            ) : null}
          </fieldset>
        </Panel>
        {!readOnly ? (
          <div className="flex flex-col gap-3">
            {action.error ? <Notice tone="danger">{action.error}</Notice> : null}
            {saved ? <Notice tone="ok">Gespeichert.</Notice> : null}
            <div>
              <Button type="submit" busy={action.busy}>
                Speichern
              </Button>
            </div>
          </div>
        ) : null}
      </form>
    </div>
  );
}
