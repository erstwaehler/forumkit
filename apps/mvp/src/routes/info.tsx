import { createFileRoute, useRouter } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { ChevronRight, Info, LogOut } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { Badge, Button, Field, Input, Notice } from '../components/ui';
import { formatTime } from '../domain/time';
import {
  getInfopointContext,
  infopointDetail,
  infopointSearch,
  leaveInfopoint,
  redeemInvitation,
} from '../functions/access.functions';
import { cn } from '../lib/cn';
import type { InfoDetail, InfoHit } from '../server/services/admission.server';

/**
 * Info Point (Lotsen): look up one person's schedule, room, slot and pass
 * status. Never shows submitted preferences and offers no admin functions.
 * Lookup by reference or school; by name only when the event collects names.
 */
export const Route = createFileRoute('/info')({
  head: () => ({ meta: [{ title: 'Info-Point · ForumKit Demo' }] }),
  loader: async () => {
    const ctx = await getInfopointContext();
    return ctx.ok ? ctx.data : null;
  },
  component: InfoPage,
});

function InfoPage() {
  const ctx = Route.useLoaderData();
  return ctx ? <InfoDesk {...ctx} /> : <InfoLogin />;
}

function InfoLogin() {
  const redeem = useServerFn(redeemInvitation);
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const raw = String(new FormData(e.currentTarget).get('code') ?? '');
    const code = raw.includes('#') ? (raw.split('#').pop() ?? '') : raw;
    try {
      const r = await redeem({ data: { code, expect: 'infopoint' } });
      if (r.ok) await router.invalidate();
      else setError(r.message);
    } catch {
      setError('Keine Verbindung.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <main id="inhalt" className="mx-auto max-w-md px-4 py-10">
      <h1 className="text-2xl font-semibold">Info-Point</h1>
      <p className="mt-2 text-muted">
        Öffne den Info-Point-Link vom Orga-Team. Alternativ den Code hier eingeben.
      </p>
      <form onSubmit={submit} className="mt-6 flex flex-col gap-4">
        <Field label="Info-Point-Code" error={error}>
          {(p) => (
            <Input {...p} name="code" autoComplete="off" spellCheck={false} className="font-mono" />
          )}
        </Field>
        <Button type="submit" busy={busy}>
          Info-Point öffnen
        </Button>
      </form>
    </main>
  );
}

type Mode = 'ref' | 'school' | 'name';
const modeLabel: Record<Mode, string> = { ref: 'Referenz', school: 'Schule', name: 'Name' };

function InfoDesk({
  eventName,
  label,
  collectNames,
}: {
  eventName: string;
  label: string;
  collectNames: boolean;
}) {
  const search = useServerFn(infopointSearch);
  const detail = useServerFn(infopointDetail);
  const leave = useServerFn(leaveInfopoint);
  const router = useRouter();
  const modes: Mode[] = collectNames ? ['ref', 'school', 'name'] : ['ref', 'school'];
  const [mode, setMode] = useState<Mode>('ref');
  const [hits, setHits] = useState<{ hits: ReadonlyArray<InfoHit>; truncated: boolean } | null>(
    null,
  );
  const [person, setPerson] = useState<InfoDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function open(participantId: string) {
    setError(null);
    const r = await detail({ data: { participantId } });
    if (r.ok) setPerson(r.data);
    else setError(r.message);
  }

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const query = String(new FormData(e.currentTarget).get('q') ?? '');
    setBusy(true);
    setError(null);
    setPerson(null);
    try {
      const r = await search({ data: { mode, query } });
      if (!r.ok) {
        setHits(null);
        setError(r.message);
        return;
      }
      setHits(r.data);
      const only = r.data.hits[0];
      if (r.data.hits.length === 1 && only) await open(only.participantId);
    } catch {
      setError('Keine Verbindung.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto min-h-screen max-w-xl">
      <header className="flex items-start justify-between gap-3 border-b border-rule bg-surface px-4 py-3">
        <div>
          <p className="flex items-center gap-1 text-sm font-semibold text-forest">
            <Info className="size-4" aria-hidden="true" />
            Info-Point · {eventName}
          </p>
          <p className="text-xs text-muted">{label}</p>
        </div>
        <Button
          size="sm"
          variant="ghost"
          onClick={async () => {
            await leave();
            await router.invalidate();
          }}
        >
          <LogOut className="size-4" aria-hidden="true" />
          Abmelden
        </Button>
      </header>
      <main id="inhalt" className="flex flex-col gap-4 px-4 py-5">
        <h1 className="text-xl font-semibold">Person nachschlagen</h1>
        <fieldset className="grid grid-cols-3 gap-1 rounded-md bg-paper p-1">
          <legend className="sr-only">Suchen nach</legend>
          {modes.map((m) => (
            <label
              key={m}
              className={cn(
                'flex min-h-10 cursor-pointer items-center justify-center rounded text-sm font-medium has-[:focus-visible]:outline-3 has-[:focus-visible]:outline-[var(--fk-focus)]',
                mode === m ? 'bg-surface text-forest shadow-sm' : 'text-muted hover:text-ink',
              )}
            >
              <input
                type="radio"
                name="mode"
                value={m}
                className="sr-only"
                checked={mode === m}
                onChange={() => {
                  setMode(m);
                  setHits(null);
                  setPerson(null);
                  setError(null);
                }}
              />
              {modeLabel[m]}
            </label>
          ))}
        </fieldset>
        <form aria-label="Person suchen" onSubmit={submit} className="flex items-end gap-2">
          <Field
            label={mode === 'ref' ? 'Referenz' : mode === 'school' ? 'Schule oder Kürzel' : 'Name'}
            className="flex-1"
          >
            {(p) => (
              <Input
                {...p}
                name="q"
                key={mode}
                required
                maxLength={80}
                autoComplete="off"
                spellCheck={false}
                className={mode === 'ref' ? 'font-mono uppercase' : undefined}
              />
            )}
          </Field>
          <Button type="submit" busy={busy}>
            Suchen
          </Button>
        </form>
        <div aria-live="polite" className="flex flex-col gap-3">
          {error ? <Notice tone="danger">{error}</Notice> : null}
          {person ? (
            <PersonCard
              person={person}
              onBack={hits && hits.hits.length > 1 ? () => setPerson(null) : undefined}
            />
          ) : hits ? (
            hits.hits.length === 0 ? (
              <Notice tone="info">Niemand gefunden.</Notice>
            ) : (
              <>
                <p className="text-sm text-muted">
                  {hits.hits.length} {hits.hits.length === 1 ? 'Treffer' : 'Treffer'}
                  {hits.truncated ? ' (nur die ersten 50 – bitte genauer suchen)' : ''}
                </p>
                <ul className="divide-y divide-rule rounded-md border border-rule bg-surface">
                  {hits.hits.map((h) => (
                    <li key={h.participantId}>
                      <button
                        type="button"
                        onClick={() => void open(h.participantId)}
                        className="flex w-full items-center justify-between gap-2 px-3 py-3 text-left hover:bg-forest-wash"
                      >
                        <span>
                          <span className="font-mono text-sm">{h.ref}</span>
                          {h.name ? <span className="ml-2">{h.name}</span> : null}
                          <span className="block text-xs text-muted">{h.schoolName}</span>
                        </span>
                        <ChevronRight className="size-4 text-muted" aria-hidden="true" />
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            )
          ) : null}
        </div>
        <p className="text-xs text-muted">
          Der Info-Point sieht nur Zeitplan, Räume und Pass-Status – keine Themenwünsche. Für
          Wiedereinlass oder gesperrte Pässe bitte das Orga-Team rufen.
        </p>
      </main>
    </div>
  );
}

function PersonCard({ person, onBack }: { person: InfoDetail; onBack?: (() => void) | undefined }) {
  return (
    <section
      className="rounded-md border border-rule bg-surface p-4"
      aria-label={`Auskunft ${person.ref}`}
      data-testid="info-person"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="font-mono text-lg font-semibold">{person.ref}</p>
          {person.name ? <p>{person.name}</p> : null}
          <p className="text-sm text-muted">{person.schoolName}</p>
        </div>
        <div className="flex flex-wrap gap-1">
          <Badge
            tone={
              person.pass === 'active' ? 'ok' : person.pass === 'revoked' ? 'danger' : 'neutral'
            }
          >
            Pass{' '}
            {person.pass === 'active'
              ? 'aktiv'
              : person.pass === 'revoked'
                ? 'gesperrt'
                : 'noch nicht abgerufen'}
          </Badge>
          <Badge tone={person.admittedAt ? 'ok' : 'neutral'}>
            {person.admittedAt
              ? `eingelassen ${formatTime(person.admittedAt, person.timeZone)}`
              : 'nicht eingelassen'}
          </Badge>
        </div>
      </div>
      <h2 className="mt-4 text-sm font-semibold">Zeitplan</h2>
      {!person.published ? (
        <p className="mt-1 text-sm text-muted">Die Zuteilung ist noch nicht veröffentlicht.</p>
      ) : (
        <ol className="mt-2 flex flex-col gap-2">
          {person.items.map((item) => (
            <li
              key={`${item.startsAt}-${item.title}`}
              className={cn(
                'rounded border p-3',
                item.kind === 'market' ? 'border-dashed border-rule' : 'border-rule',
              )}
            >
              <p className="text-sm text-muted">
                {item.slotLabel} · {formatTime(item.startsAt, person.timeZone)}–
                {formatTime(item.endsAt, person.timeZone)}
              </p>
              <p className="font-medium">{item.title}</p>
              {item.location ? <p className="text-sm">Raum: {item.location}</p> : null}
            </li>
          ))}
        </ol>
      )}
      {onBack ? (
        <Button variant="secondary" size="sm" className="mt-3" onClick={onBack}>
          Zurück zur Liste
        </Button>
      ) : null}
    </section>
  );
}
