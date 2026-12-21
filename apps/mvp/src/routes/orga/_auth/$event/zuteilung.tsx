import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { type FormEvent, useState } from 'react';
import { fmtPct, RatioCell, TopicDemand } from '../../../../components/charts';
import { ConfirmDialog } from '../../../../components/overlay';
import {
  Badge,
  Button,
  Field,
  Input,
  Notice,
  PageHeader,
  Panel,
  Select,
  Stat,
} from '../../../../components/ui';
import type { Diagnostic } from '../../../../domain/allocation';
import { formatDateTime, formatTime } from '../../../../domain/time';
import {
  copyRun,
  deleteRun,
  exportRun,
  generateRun,
  getAllocation,
  getParticipantPlan,
  moveAssignment,
  publishRun,
} from '../../../../functions/orga.functions';
import { downloadText, must, useAction } from '../../../../lib/actions';
import type { ParticipantPlan, RunDetail } from '../../../../server/services/allocation.server';

export const Route = createFileRoute('/orga/_auth/$event/zuteilung')({
  validateSearch: (search: Record<string, unknown>): { run?: string } =>
    typeof search['run'] === 'string' && /^[0-9a-f-]{36}$/.test(search['run'])
      ? { run: search['run'] }
      : {},
  loaderDeps: ({ search }) => ({ run: search.run ?? null }),
  loader: async ({ deps, context }) =>
    must(
      await getAllocation({ data: { eventId: context.event.id, runId: deps.run } }),
      '/orga/anmelden',
    ),
  component: Allocation,
});

type Detail = RunDetail;

const statusLabel = {
  draft: 'Entwurf',
  published: 'Veröffentlicht',
  superseded: 'Ersetzt',
} as const;

function Allocation() {
  const data = Route.useLoaderData();
  const { event, stats, runs, detail } = data;
  const navigate = useNavigate({ from: '/orga/$event/zuteilung' });
  const generate = useServerFn(generateRun);
  const action = useAction();
  const canGenerate =
    !event.archived && (event.phase === 'preferences_closed' || event.phase === 'allocation_draft');

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const seed = String(new FormData(e.currentTarget).get('seed') ?? '');
    const r = await action.run(() => generate({ data: { eventId: event.id, seed } }), {
      invalidate: false,
    });
    if (r) await navigate({ search: { run: r.runId } });
  }

  return (
    <div className="flex flex-col gap-5">
      <PageHeader title="Zuteilung" />
      <dl className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="Teilnehmende" value={stats.participants} />
        <Stat
          label="Wünsche abgegeben"
          value={fmtPct(stats.submitted, stats.participants)}
          detail={`${stats.submitted} von ${stats.participants}`}
        />
        <Stat label="Gesprächsrunden je Person" value={event.assignmentCount} />
        <Stat label="Versionen" value={runs.length} />
      </dl>
      <Panel title="Nachfrage" description="Summen der abgegebenen Wünsche je Thema und Rang.">
        <TopicDemand stats={stats} />
      </Panel>
      <Panel
        title="Zuteilung berechnen"
        description="Basisverfahren greedy-serpentine-v1: deterministisch und mit festem Startwert reproduzierbar. Harte Regeln (Kapazität, keine Überschneidung, kein Thema doppelt, Markt-Zeitfenster) werden nie verletzt; eine optimale Lösung ist nicht garantiert."
      >
        {canGenerate ? (
          <form onSubmit={submit} className="flex flex-wrap items-end gap-3">
            <Field
              label="Startwert (Seed)"
              hint="Gleicher Startwert und gleiche Daten ergeben dieselbe Zuteilung"
            >
              {(p) => (
                <Input
                  {...p}
                  name="seed"
                  defaultValue={`v${runs.length + 1}`}
                  pattern="[A-Za-z0-9_\-]{1,64}"
                  className="w-48"
                />
              )}
            </Field>
            <Button type="submit" busy={action.busy}>
              Neue Version berechnen
            </Button>
          </form>
        ) : (
          <Notice tone="info">
            {event.phase === 'draft' || event.phase === 'preferences_open'
              ? 'Schließe zuerst die Wunschabgabe (Übersicht → Phase).'
              : 'Die Zuteilung ist veröffentlicht. Zum Ändern die Veröffentlichung zurückziehen.'}
          </Notice>
        )}
        {action.error ? (
          <div className="mt-3">
            <Notice tone="danger">{action.error}</Notice>
          </div>
        ) : null}
      </Panel>
      {runs.length > 0 ? (
        <Panel title="Versionen">
          <div className="overflow-x-auto">
            <table className="fk-table">
              <thead>
                <tr>
                  <th scope="col">Version</th>
                  <th scope="col">Status</th>
                  <th scope="col">Startwert</th>
                  <th scope="col">Erstellt</th>
                  <th scope="col" className="num">
                    Zuteilungen
                  </th>
                  <th scope="col" className="num">
                    Dauer
                  </th>
                  <th scope="col">
                    <span className="sr-only">Auswahl</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {runs.map((r) => (
                  <tr
                    key={r.id}
                    aria-current={detail?.run.id === r.id ? 'true' : undefined}
                    className={detail?.run.id === r.id ? 'bg-forest-wash' : ''}
                  >
                    <td>v{r.version}</td>
                    <td className="flex flex-wrap gap-1">
                      <Badge tone={r.status === 'published' ? 'ok' : 'neutral'}>
                        {statusLabel[r.status]}
                      </Badge>
                      {r.stale && r.status === 'draft' ? (
                        <Badge tone="warn">Daten geändert</Badge>
                      ) : null}
                    </td>
                    <td className="font-mono text-xs">{r.seed}</td>
                    <td>{formatDateTime(r.createdAt, event.timeZone)}</td>
                    <td className="num">{r.assignments}</td>
                    <td className="num">{r.durationMs} ms</td>
                    <td>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => void navigate({ search: { run: r.id } })}
                      >
                        Anzeigen
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      ) : null}
      {detail ? (
        <RunDetailView
          key={detail.run.id}
          eventId={event.id}
          detail={detail}
          timeZone={event.timeZone}
          phase={event.phase}
        />
      ) : null}
    </div>
  );
}

function diagnosticText(d: Diagnostic, detail: Detail): string {
  const slot = (id: string) => detail.slots.find((s) => s.id === id)?.label ?? 'Zeitfenster';
  const topic = (id: string) => detail.topics.find((t) => t.id === id)?.title ?? 'Thema';
  switch (d.kind) {
    case 'total_capacity_shortfall':
      return `Insgesamt ${d.seats} Plätze, benötigt werden ${d.required}.`;
    case 'slot_capacity_shortfall':
      return `${slot(d.slotId)}: ${d.availableParticipants} Personen müssen teilnehmen, aber nur ${d.seats} Plätze.`;
    case 'topic_oversubscribed':
      return `„${topic(d.topicId)}“: ${d.firstChoices} Erstwünsche bei ${d.seats} Plätzen – nicht alle Erstwünsche erfüllbar.`;
    case 'participants_without_preferences':
      return `${d.count} Teilnehmende ohne Wünsche wurden freien Plätzen zugeordnet.`;
  }
}

function RunDetailView({
  eventId,
  detail,
  timeZone,
  phase,
}: {
  eventId: string;
  detail: Detail;
  timeZone: string;
  phase: string;
}) {
  const m = detail.metrics;
  const publish = useServerFn(publishRun);
  const copy = useServerFn(copyRun);
  const remove = useServerFn(deleteRun);
  const exportFn = useServerFn(exportRun);
  const navigate = useNavigate({ from: '/orga/$event/zuteilung' });
  const action = useAction();
  const run = detail.run;
  const isDraft = run.status === 'draft';
  const slotLabel = (id: string) => {
    const s = detail.slots.find((x) => x.id === id);
    return s ? `${s.label} (${formatTime(s.startsAt, timeZone)})` : '';
  };

  async function doExport(kind: 'sessions' | 'summary') {
    const r = await action.run(() => exportFn({ data: { eventId, runId: run.id, kind } }), {
      invalidate: false,
    });
    if (r) downloadText(r.filename, r.content);
  }

  return (
    <Panel
      title={`Version ${run.version} – ${statusLabel[run.status]}`}
      description={`Startwert ${run.seed} · Algorithmus ${run.algorithm} · Bearbeitungsstand ${run.revision}`}
      actions={
        <>
          {isDraft && phase === 'allocation_draft' ? (
            <ConfirmDialog
              trigger={
                <Button disabled={run.stale || detail.violations > 0}>Veröffentlichen</Button>
              }
              title={`Version ${run.version} veröffentlichen?`}
              description="Teilnehmende sehen danach ihren Zeitplan und Pass; Info-Point und Einlass arbeiten mit dieser Version."
              confirmLabel="Veröffentlichen"
              tone="primary"
              busy={action.busy}
              error={action.error}
              onConfirm={() =>
                action.run(() =>
                  publish({ data: { eventId, runId: run.id, revision: run.revision } }),
                )
              }
            />
          ) : null}
          {phase === 'allocation_draft' || phase === 'preferences_closed' ? (
            <Button
              variant="secondary"
              busy={action.busy}
              onClick={async () => {
                const r = await action.run(() => copy({ data: { eventId, runId: run.id } }), {
                  invalidate: false,
                });
                if (r) await navigate({ search: { run: r.runId } });
              }}
            >
              Als neuen Entwurf kopieren
            </Button>
          ) : null}
          <Button variant="secondary" onClick={() => void doExport('sessions')}>
            Raumlisten (CSV)
          </Button>
          <Button variant="secondary" onClick={() => void doExport('summary')}>
            Zusammenfassung (CSV)
          </Button>
          {isDraft ? (
            <ConfirmDialog
              trigger={<Button variant="danger">Löschen</Button>}
              title={`Entwurf v${run.version} löschen?`}
              description="Der Entwurf und alle manuellen Änderungen daran werden gelöscht."
              confirmLabel="Löschen"
              busy={action.busy}
              error={action.error}
              onConfirm={async () => {
                const ok = await action.run(() => remove({ data: { eventId, runId: run.id } }), {
                  invalidate: false,
                });
                if (ok) await navigate({ search: {} });
                return ok;
              }}
            />
          ) : null}
        </>
      }
    >
      <div className="flex flex-col gap-5">
        {action.error ? <Notice tone="danger">{action.error}</Notice> : null}
        {run.stale && isDraft ? (
          <Notice tone="warn" title="Veraltet">
            Seit der Berechnung wurden Teilnehmende, Wünsche oder Sitzungen geändert. Diese Version
            kann nicht veröffentlicht werden – bitte neu berechnen.
          </Notice>
        ) : null}
        {detail.violations > 0 ? (
          <Notice tone="danger">
            {detail.violations} Regelverstöße gefunden. Veröffentlichung gesperrt.
          </Notice>
        ) : (
          <Notice tone="ok">
            Keine Verstöße gegen harte Regeln (Kapazität, Überschneidung, doppelte Themen, Markt).
          </Notice>
        )}
        <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat
            label="Erstwunsch erfüllt"
            value={fmtPct(m.firstChoice.count, m.firstChoice.of)}
            detail={`${m.firstChoice.count} von ${m.firstChoice.of} mit Wünschen`}
          />
          <Stat
            label="Zweitwunsch erfüllt"
            value={fmtPct(m.secondChoice.count, m.secondChoice.of)}
            detail={`${m.secondChoice.count} von ${m.secondChoice.of} mit 2+ Wünschen`}
          />
          <Stat
            label="Mind. ein Wunsch"
            value={fmtPct(m.anyChoice.count, m.anyChoice.of)}
            detail={`${m.anyChoice.count} von ${m.anyChoice.of} mit Wünschen`}
          />
          <Stat
            label="Nur Wunschthemen"
            value={fmtPct(m.allFromPreferences.count, m.allFromPreferences.of)}
            detail={`${m.allFromPreferences.count} von ${m.allFromPreferences.of}`}
          />
          <Stat
            label="Vollständig zugeteilt"
            value={`${m.complete.count} / ${m.complete.of}`}
            detail={`${detail.assignmentCount} Runden je Person`}
          />
          <Stat label="Teilweise / ohne" value={`${m.partiallyAssigned} / ${m.unassigned}`} />
          <Stat
            label="Platzauslastung"
            value={fmtPct(m.seats.count, m.seats.of)}
            detail={`${m.seats.count} von ${m.seats.of} Plätzen`}
          />
          <Stat label="Regelverstöße" value={m.conflicts} />
        </dl>
        <div className="grid gap-5 xl:grid-cols-2">
          <section>
            <h3 className="mb-2 font-semibold">Zuteilungen nach Wunschrang</h3>
            <div className="overflow-x-auto">
              <table className="fk-table">
                <thead>
                  <tr>
                    <th scope="col">Rang</th>
                    <th scope="col" className="num">
                      Zuteilungen
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {m.assignmentsByRank.map((r) => (
                    <tr key={String(r.rank)}>
                      <td>{r.rank === null ? 'kein Wunsch (aufgefüllt)' : `${r.rank}. Wunsch`}</td>
                      <td className="num">{r.count}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
          <section>
            <h3 className="mb-2 font-semibold">Hinweise</h3>
            {detail.diagnostics.length === 0 ? (
              <p className="text-sm text-muted">Keine Engpässe erkannt.</p>
            ) : (
              <ul className="list-disc pl-5 text-sm">
                {detail.diagnostics.map((d) => (
                  <li key={JSON.stringify(d)}>{diagnosticText(d, detail)}</li>
                ))}
              </ul>
            )}
          </section>
        </div>
        <section>
          <h3 className="mb-2 font-semibold">Belegung der Sitzungen</h3>
          <div className="overflow-x-auto">
            <table className="fk-table">
              <thead>
                <tr>
                  <th scope="col">Zeitfenster</th>
                  <th scope="col">Thema</th>
                  <th scope="col">Raum</th>
                  <th scope="col">Belegung</th>
                </tr>
              </thead>
              <tbody>
                {detail.sessions.map((s) => (
                  <tr key={s.id}>
                    <td>{slotLabel(s.slotId)}</td>
                    <td>{s.topic}</td>
                    <td>{s.room}</td>
                    <td>
                      <RatioCell count={s.assigned} of={s.capacity} label={`Belegung ${s.topic}`} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
        {detail.incompleteTotal > 0 ? (
          <section>
            <h3 className="mb-2 font-semibold">
              Nicht vollständig zugeteilt ({detail.incompleteTotal})
            </h3>
            <p className="mb-2 text-sm text-muted">
              Diese Personen konnten wegen fehlender Plätze oder Zeitfenster nicht vollständig
              zugeteilt werden. Es wurden keine ungültigen Zuteilungen erzeugt.
            </p>
            <div className="overflow-x-auto">
              <table className="fk-table">
                <thead>
                  <tr>
                    <th scope="col">Referenz</th>
                    <th scope="col">Anzeigename</th>
                    <th scope="col">Schule</th>
                    <th scope="col" className="num">
                      Zugeteilt
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {detail.incomplete.map((p) => (
                    <tr key={p.participantId}>
                      <td className="font-mono text-xs">{p.ref}</td>
                      <td>{p.label}</td>
                      <td>{p.schoolCode}</td>
                      <td className="num">
                        {p.assigned} / {detail.assignmentCount}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        ) : null}
        {isDraft ? <MoveTool eventId={eventId} runId={run.id} revision={run.revision} /> : null}
      </div>
    </Panel>
  );
}

type Plan = ParticipantPlan;

function MoveTool({
  eventId,
  runId,
  revision,
}: {
  eventId: string;
  runId: string;
  revision: number;
}) {
  const load = useServerFn(getParticipantPlan);
  const move = useServerFn(moveAssignment);
  const action = useAction();
  const [plan, setPlan] = useState<Plan | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  async function reload(ref: string) {
    setPlan(await action.run(() => load({ data: { eventId, runId, ref } }), { invalidate: false }));
  }
  async function find(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setMessage(null);
    await reload(String(new FormData(e.currentTarget).get('ref') ?? '').trim());
  }

  return (
    <section className="rounded-md border border-rule-strong p-4">
      <h3 className="font-semibold">Einzelne Person umsetzen</h3>
      <p className="mt-1 text-sm text-muted">
        Änderungen werden auf dem Server mit denselben Regeln geprüft. Gleichzeitige Änderungen
        werden erkannt.
      </p>
      <form onSubmit={find} className="mt-3 flex flex-wrap items-end gap-2">
        <Field label="Referenz der Person">
          {(p) => (
            <Input
              {...p}
              name="ref"
              className="w-56 font-mono"
              placeholder="z. B. NORD-0007"
              maxLength={40}
            />
          )}
        </Field>
        <Button type="submit" variant="secondary" busy={action.busy}>
          Laden
        </Button>
      </form>
      <div className="mt-3 flex flex-col gap-3" aria-live="polite">
        {action.error ? <Notice tone="danger">{action.error}</Notice> : null}
        {message ? <Notice tone="ok">{message}</Notice> : null}
      </div>
      {plan ? (
        <div className="mt-4">
          <p className="font-medium">
            {plan.participant.label} ({plan.participant.ref}, {plan.participant.schoolCode})
          </p>
          <ul className="mt-2 flex flex-col gap-3">
            {plan.slots.map((slot) => (
              <li key={slot.slotId} className="rounded border border-rule p-3">
                <form
                  key={`${slot.slotId}-${slot.current?.sessionId ?? 'none'}`}
                  className="flex flex-wrap items-end gap-2"
                  onSubmit={async (e) => {
                    e.preventDefault();
                    const value = String(new FormData(e.currentTarget).get('session') ?? '');
                    const r = await action.run(() =>
                      move({
                        data: {
                          eventId,
                          runId,
                          revision,
                          participantId: plan.participant.id,
                          slotId: slot.slotId,
                          sessionId: value || null,
                        },
                      }),
                    );
                    if (r) {
                      await reload(plan.participant.ref);
                      setMessage('Zuteilung geändert und gespeichert.');
                    }
                  }}
                >
                  <Field
                    label={`${slot.label}${slot.market ? ' – Politischer Markt' : ''}`}
                    className="min-w-72 flex-1"
                  >
                    {(p) => (
                      <Select
                        {...p}
                        name="session"
                        defaultValue={slot.current?.sessionId ?? ''}
                        disabled={slot.market}
                      >
                        <option value="">– keine Sitzung –</option>
                        {slot.options.map((o) => (
                          <option
                            key={o.sessionId}
                            value={o.sessionId}
                            disabled={
                              o.blockedReason !== null && o.sessionId !== slot.current?.sessionId
                            }
                          >
                            {o.topic} · {o.room} · {o.remaining} frei
                            {o.rank ? ` · ${o.rank}. Wunsch` : ''}
                            {o.blockedReason ? ` (${o.blockedReason})` : ''}
                          </option>
                        ))}
                      </Select>
                    )}
                  </Field>
                  <Button type="submit" size="sm" disabled={slot.market} busy={action.busy}>
                    Übernehmen
                  </Button>
                </form>
                <p className="mt-1 text-xs text-muted">
                  Aktuell:{' '}
                  {slot.current
                    ? `${slot.options.find((o) => o.sessionId === slot.current?.sessionId)?.topic ?? '?'}${slot.current.rank ? ` (${slot.current.rank}. Wunsch)` : ''}`
                    : 'keine Sitzung'}
                </p>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
