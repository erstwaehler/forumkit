import { createFileRoute } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { type FormEvent, useState } from 'react';
import { Button, Field, Notice, Select } from '../../../components/ui';
import { formatDateTime } from '../../../domain/time';
import { getParticipantHome, submitPreferences } from '../../../functions/access.functions';
import { must, useAction } from '../../../lib/actions';

export const Route = createFileRoute('/teilnahme/_p/themen')({
  head: () => ({ meta: [{ title: 'Themen wählen · ForumKit Demo' }] }),
  loader: async () => must(await getParticipantHome(), '/teilnahme'),
  pendingComponent: () => <p role="status">Themen werden geladen …</p>,
  component: Topics,
});

function Topics() {
  const home = Route.useLoaderData();
  const submit = useServerFn(submitPreferences);
  const action = useAction();
  const n = home.preferenceCount;
  const ranks = Array.from({ length: n }, (_, i) => i + 1);
  const [choices, setChoices] = useState<string[]>(() =>
    Array.from({ length: n }, (_, i) => home.current?.topicIds[i] ?? ''),
  );
  const [saved, setSaved] = useState<string | null>(null);
  const tz = home.event.timeZone;
  const open = home.window === 'open';
  const title = (id: string) => home.topics.find((t) => t.id === id)?.title ?? '';

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setSaved(null);
    if (choices.some((c) => !c)) return;
    const r = await action.run(() =>
      submit({ data: { topicIds: choices, expectedRevision: home.current?.revision ?? 0 } }),
    );
    if (r)
      setSaved(
        r.unchanged
          ? 'Deine Wünsche sind unverändert gespeichert.'
          : 'Deine Wünsche wurden gespeichert.',
      );
  }

  if (home.topics.length === 0) {
    return (
      <Notice tone="info">
        Es sind noch keine Themen veröffentlicht. Schau später noch einmal vorbei.
      </Notice>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <div>
        <h1 className="text-xl font-semibold">Deine Wunschthemen</h1>
        <p className="mt-1 text-sm text-muted">
          Wähle {n} verschiedene Themen und ordne sie: Der 1. Wunsch ist dir am wichtigsten. Wir
          versuchen, deine vorderen Wünsche zu erfüllen – garantieren können wir es nicht.
        </p>
      </div>
      {home.window === 'not_yet_open' ? (
        <Notice tone="info" title="Noch nicht geöffnet">
          Die Wunschabgabe beginnt
          {home.event.preferencesOpenFrom
            ? ` am ${formatDateTime(home.event.preferencesOpenFrom, tz)}`
            : ' bald'}
          .
        </Notice>
      ) : null}
      {home.window === 'closed' ? (
        <Notice tone="warn" title="Wunschabgabe geschlossen">
          {home.current
            ? 'Deine abgegebenen Wünsche werden für die Zuteilung verwendet.'
            : 'Du hast keine Wünsche abgegeben. Du wirst freien Plätzen zugeteilt.'}
        </Notice>
      ) : null}
      {open && home.event.preferencesOpenUntil ? (
        <p className="text-sm">
          Änderungen sind möglich bis {formatDateTime(home.event.preferencesOpenUntil, tz)}.
        </p>
      ) : null}
      <form onSubmit={onSubmit} className="flex flex-col gap-4" aria-describedby="topic-help">
        <p id="topic-help" className="sr-only">
          Jedes Thema kann nur einmal gewählt werden.
        </p>
        {ranks.map((rank) => {
          const index = rank - 1;
          const value = choices[index] ?? '';
          return (
            <Field key={rank} label={`${rank}. Wunsch`}>
              {(p) => (
                <Select
                  {...p}
                  value={value}
                  disabled={!open}
                  onChange={(e) => {
                    setSaved(null);
                    setChoices((prev) => prev.map((c, i) => (i === index ? e.target.value : c)));
                  }}
                >
                  <option value="">Bitte wählen …</option>
                  {home.topics.map((t) => (
                    <option
                      key={t.id}
                      value={t.id}
                      disabled={choices.includes(t.id) && value !== t.id}
                    >
                      {t.title}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          );
        })}
        <div aria-live="polite" className="flex flex-col gap-2">
          {open && choices.some((c) => !c) ? (
            <p className="text-sm text-muted">
              Noch {choices.filter((c) => !c).length} Auswahl offen.
            </p>
          ) : null}
          {action.error ? <Notice tone="danger">{action.error}</Notice> : null}
          {saved ? (
            <Notice tone="ok" title={saved}>
              <ol className="mt-1 list-decimal pl-5">
                {choices.map((c) => (
                  <li key={c}>{title(c)}</li>
                ))}
              </ol>
              Du kannst sie bis zum Ende der Wunschabgabe ändern.
            </Notice>
          ) : null}
        </div>
        {open ? (
          <Button type="submit" busy={action.busy} disabled={choices.some((c) => !c)}>
            {home.current ? 'Änderungen speichern' : 'Wünsche abgeben'}
          </Button>
        ) : null}
      </form>
      {home.current && !saved ? (
        <p className="text-xs text-muted">
          Zuletzt gespeichert: {formatDateTime(home.current.updatedAt, tz)}
        </p>
      ) : null}
      <section aria-labelledby="topic-list">
        <h2 id="topic-list" className="text-lg font-semibold">
          Die Themen
        </h2>
        <ul className="mt-2 flex flex-col gap-2">
          {home.topics.map((t) => (
            <li key={t.id} className="rounded-md border border-rule bg-surface p-3">
              <p className="font-medium">{t.title}</p>
              {t.description ? <p className="mt-1 text-sm text-muted">{t.description}</p> : null}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
