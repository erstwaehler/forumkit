import { createFileRoute, Link, useNavigate } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { fmtPct, RatioCell } from '../../../../components/charts';
import { Choice, ConfirmDialog, Dialog, DialogContent } from '../../../../components/overlay';
import {
  Badge,
  Button,
  Field,
  Input,
  Notice,
  PageHeader,
  Panel,
  Stat,
} from '../../../../components/ui';
import type { PlanDiagnostic } from '../../../../domain/planner';
import { formatDateTime, formatTime } from '../../../../domain/time';
import {
  copyRun,
  deleteRun,
  editPlan,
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

const statusLabel = {
  draft: 'Entwurf',
  published: 'Veröffentlicht',
  superseded: 'Ersetzt',
} as const;

const policyLabel = {
  lexicographic: 'Zuerst alle vollständig, dann möglichst viele Erstwünsche, dann Zweitwünsche …',
  weighted: 'Zuerst alle vollständig, dann gewichtete Summe der Wunschränge',
} as const;

function Allocation() {
  const { event, stats, runs, detail } = Route.useLoaderData();
  const { event: ctx } = Route.useRouteContext();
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
      <PageHeader
        title="Zuteilung"
        description="Nach der Wunschabgabe werden Themen auf Räume und Runden verteilt und alle Teilnehmenden gemeinsam eingeplant. Vorher müssen keine Gesprächsrunden angelegt werden."
      />
      <dl className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="Teilnehmende" value={stats.participants} />
        <Stat
          label="Rückmeldungen"
          value={fmtPct(stats.submitted, stats.participants)}
          detail={`${stats.submitted} von ${stats.participants}`}
        />
        <Stat label="Gespräche je Person" value={event.assignmentCount} />
        <Stat label="Versionen" value={runs.length} />
      </dl>
      <Panel
        title="Plan berechnen"
        description={
          <>
            Ziel: {policyLabel[event.solverPolicy]} (
            <Link
              to="/orga/$event/einstellungen"
              params={{ event: ctx.slug }}
              className="font-semibold text-forest underline"
            >
              änderbar
            </Link>
            ; Vorschlag, noch nicht final abgestimmt). Heuristisches Verfahren joint-plan-v1:
            deterministisch, harte Regeln werden nie verletzt, eine optimale Lösung ist nicht
            garantiert.
          </>
        }
      >
        {canGenerate ? (
          <form onSubmit={submit} className="flex flex-wrap items-end gap-3">
            <Field
              label="Startwert"
              hint="Gleicher Startwert und gleiche Daten ergeben denselben Plan"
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
              ? 'Schließe zuerst die Wunschabgabe (Übersicht → Nächster Schritt).'
              : event.archived
                ? 'Archivierte Veranstaltung – nur lesbar.'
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
                  <th scope="col" className="hidden sm:table-cell">
                    Erstellt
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
                    <td>
                      v{r.version} <span className="font-mono text-xs text-muted">{r.seed}</span>
                    </td>
                    <td>
                      <span className="flex flex-wrap gap-1">
                        <Badge tone={r.status === 'published' ? 'ok' : 'neutral'}>
                          {statusLabel[r.status]}
                        </Badge>
                        {r.stale && r.status === 'draft' ? (
                          <Badge tone="warn">Daten geändert</Badge>
                        ) : null}
                      </span>
                    </td>
                    <td className="hidden sm:table-cell">
                      {formatDateTime(r.createdAt, event.timeZone)}
                    </td>
                    <td className="num">{r.durationMs} ms</td>
                    <td className="text-right">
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
          key={`${detail.run.id}-${detail.run.revision}`}
          eventId={event.id}
          detail={detail}
          timeZone={event.timeZone}
          phase={event.phase}
          archived={event.archived}
        />
      ) : null}
    </div>
  );
}

function diagnosticText(d: PlanDiagnostic, detail: RunDetail): string {
  const slot = (id: string) => detail.slots.find((s) => s.id === id)?.label ?? 'Runde';
  const topic = (id: string) => detail.topics.find((t) => t.id === id)?.title ?? 'Thema';
  const room = (id: string) => detail.rooms.find((r) => r.id === id)?.name ?? 'Raum';
  switch (d.kind) {
    case 'provably_infeasible':
      return d.reason;
    case 'topic_not_offered':
      return `„${topic(d.topicId)}“ wird nicht angeboten (zu wenige freie Räume/Runden).`;
    case 'topic_demand_exceeds_seats':
      return `„${topic(d.topicId)}“: ${d.firstChoices} Erstwünsche, aber nur ${d.seats} Plätze – mehr Wiederholungen oder ein größerer Raum würden helfen.`;
    case 'market_over_capacity':
      return `${slot(d.slotId)}: ${d.atMarket} Personen auf dem Markt (Grenze ${d.capacity}).`;
    case 'fixed_offering_ignored':
      return `Feste Vorgabe „${topic(d.topicId)}“ in ${room(d.roomId)}, ${slot(d.slotId)} ignoriert: ${d.reason}.`;
  }
}

function RunDetailView({
  eventId,
  detail,
  timeZone,
  phase,
  archived,
}: {
  eventId: string;
  detail: RunDetail;
  timeZone: string;
  phase: string;
  archived: boolean;
}) {
  const m = detail.metrics;
  const publish = useServerFn(publishRun);
  const copy = useServerFn(copyRun);
  const remove = useServerFn(deleteRun);
  const exportFn = useServerFn(exportRun);
  const navigate = useNavigate({ from: '/orga/$event/zuteilung' });
  const action = useAction();
  const run = detail.run;
  const isDraft = run.status === 'draft' && !archived;
  const summary = detail.summary;
  const slotLabel = (id: string) => {
    const slot = detail.slots.find((s) => s.id === id);
    return slot ? `${slot.label} (${formatTime(slot.startsAt, timeZone)})` : '?';
  };
  const firstServed = summary?.score.byRank[0] ?? m.firstChoice.count;
  const bound = summary?.bounds.firstChoices ?? null;

  async function doExport(kind: 'sessions' | 'summary') {
    const r = await action.run(() => exportFn({ data: { eventId, runId: run.id, kind } }), {
      invalidate: false,
    });
    if (r) downloadText(r.filename, r.content);
  }

  return (
    <Panel
      title={`Version ${run.version} – ${statusLabel[run.status]}`}
      description={`Startwert ${run.seed} · ${run.algorithm} · Bearbeitungsstand ${run.revision}${summary?.edited ? ' · Plan von Hand angepasst' : ''}`}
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
          {!archived && (phase === 'allocation_draft' || phase === 'preferences_closed') ? (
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
              description="Der Entwurf und alle Änderungen daran werden gelöscht."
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
            Seit der Berechnung wurden Teilnehmende, Wünsche, Räume oder Themen geändert. Diese
            Version kann nicht veröffentlicht werden – bitte neu berechnen.
          </Notice>
        ) : null}
        {summary?.feasibility === 'provably_infeasible' ? (
          <Notice tone="danger" title="Nicht für alle lösbar">
            Mit diesen Räumen, Runden und Wiederholungen kann niemand alle vollständig einplanen
            (nachweisbar). Der Plan zeigt die bestmögliche Teillösung.
          </Notice>
        ) : summary?.feasibility === 'incomplete' ? (
          <Notice tone="warn" title="Nicht alle vollständig eingeplant">
            Das Verfahren hat keine vollständige Lösung gefunden. Das heißt nicht, dass es keine
            gibt – mehr Wiederholungen oder Räume helfen meist.
          </Notice>
        ) : null}
        {detail.violations > 0 ? (
          <Notice tone="danger">
            {detail.violations} Regelverstöße gefunden. Veröffentlichung gesperrt.
          </Notice>
        ) : (
          <Notice tone="ok">
            Keine Verstöße gegen harte Regeln (Raum je Runde einmal, Kapazität, keine
            Überschneidung, kein Thema doppelt, Wiederholungsgrenzen, feste Vorgaben).
          </Notice>
        )}
        <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat
            label="Vollständig eingeplant"
            value={`${m.complete.count} / ${m.complete.of}`}
            detail={`${detail.assignmentCount} Gespräche je Person`}
          />
          <Stat
            label="Erstwunsch erfüllt"
            value={fmtPct(m.firstChoice.count, m.firstChoice.of)}
            detail={
              bound !== null
                ? `${firstServed} · Obergrenze ${bound}${firstServed >= bound ? ' (erreicht)' : ''}`
                : `${m.firstChoice.count} von ${m.firstChoice.of}`
            }
          />
          <Stat
            label="Zweitwunsch erfüllt"
            value={fmtPct(m.secondChoice.count, m.secondChoice.of)}
            detail={`${m.secondChoice.count} von ${m.secondChoice.of} mit 2+ Wünschen`}
          />
          <Stat
            label="Platzauslastung"
            value={fmtPct(m.seats.count, m.seats.of)}
            detail={`${m.seats.count} von ${m.seats.of} Plätzen`}
          />
        </dl>
        <section>
          <h3 className="mb-2 font-semibold">Zuteilungen nach Wunschrang</h3>
          <p className="text-sm">
            {m.assignmentsByRank
              .map((r) => `${r.rank === null ? 'kein Wunsch' : `${r.rank}. Wunsch`}: ${r.count}`)
              .join(' · ')}
          </p>
        </section>
        {summary && summary.diagnostics.length > 0 ? (
          <section>
            <h3 className="mb-2 font-semibold">Hinweise</h3>
            <ul className="list-disc pl-5 text-sm">
              {summary.diagnostics.map((d) => (
                <li key={JSON.stringify(d)}>{diagnosticText(d, detail)}</li>
              ))}
            </ul>
          </section>
        ) : null}
        <PlanGrid eventId={eventId} detail={detail} editable={isDraft} slotLabel={slotLabel} />
        <TopicCoverage detail={detail} />
        <MarketGroups detail={detail} slotLabel={slotLabel} />
        {detail.incompleteTotal > 0 ? (
          <section>
            <h3 className="mb-2 font-semibold">
              Nicht vollständig eingeplant ({detail.incompleteTotal})
            </h3>
            <div className="overflow-x-auto">
              <table className="fk-table">
                <thead>
                  <tr>
                    <th scope="col">Referenz</th>
                    <th scope="col">Schule</th>
                    <th scope="col" className="num">
                      Eingeplant
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {detail.incomplete.map((p) => (
                    <tr key={p.participantId}>
                      <td className="font-mono text-xs">{p.ref}</td>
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
        <PersonTool eventId={eventId} runId={run.id} revision={run.revision} editable={isDraft} />
      </div>
    </Panel>
  );
}

/** The proposed plan per round; drafts can be edited (participants are reassigned). */
function PlanGrid({
  eventId,
  detail,
  editable,
  slotLabel,
}: {
  eventId: string;
  detail: RunDetail;
  editable: boolean;
  slotLabel: (id: string) => string;
}) {
  const edit = useServerFn(editPlan);
  const action = useAction();
  const [editing, setEditing] = useState<RunDetail['sessions'][number] | 'new' | null>(null);
  const run = detail.run;
  return (
    <section>
      <div className="mb-2 flex flex-wrap items-end justify-between gap-2">
        <div>
          <h3 className="font-semibold">Plan: Themen, Räume und Runden</h3>
          {editable ? (
            <p className="text-sm text-muted">
              Änderungen werden geprüft; danach werden alle Teilnehmenden neu eingeplant
              (Einzel-Umsetzungen in diesem Entwurf gehen dabei verloren).
            </p>
          ) : null}
        </div>
        {editable ? (
          <Button size="sm" variant="secondary" onClick={() => setEditing('new')}>
            <Plus className="size-4" aria-hidden="true" />
            Gesprächsrunde hinzufügen
          </Button>
        ) : null}
      </div>
      {action.error ? (
        <div className="mb-2">
          <Notice tone="danger">{action.error}</Notice>
        </div>
      ) : null}
      <div className="grid gap-4 lg:grid-cols-3">
        {detail.slots.map((slot) => {
          const sessions = detail.sessions.filter((s) => s.slotId === slot.id);
          return (
            <div key={slot.id} className="rounded-md border border-rule p-3">
              <h4 className="mb-2 text-sm font-semibold">{slotLabel(slot.id)}</h4>
              {sessions.length === 0 ? (
                <p className="text-sm text-muted">Keine Gesprächsrunde.</p>
              ) : (
                <ul className="flex flex-col gap-2">
                  {sessions.map((s) => (
                    <li key={s.id} className="grid gap-1 text-sm" data-testid="plan-session">
                      <div className="flex items-start justify-between gap-2">
                        <span className="min-w-0">
                          <span className="font-medium">{s.topic}</span>
                          <span className="block text-xs text-muted">
                            {s.room}
                            {s.source === 'fixed' ? ' · feste Vorgabe' : ''}
                          </span>
                        </span>
                        {editable ? (
                          <span className="flex shrink-0">
                            <Button
                              size="icon"
                              variant="ghost"
                              aria-label={`${s.topic} in ${s.room} ändern`}
                              title="Ändern"
                              onClick={() => setEditing(s)}
                            >
                              <Pencil className="size-4" aria-hidden="true" />
                            </Button>
                            <ConfirmDialog
                              trigger={
                                <Button
                                  size="icon"
                                  variant="ghost"
                                  className="text-danger"
                                  aria-label={`${s.topic} in ${s.room} entfernen`}
                                  title="Entfernen"
                                >
                                  <Trash2 className="size-4" aria-hidden="true" />
                                </Button>
                              }
                              title="Gesprächsrunde entfernen?"
                              description={`„${s.topic}“ in ${s.room} wird entfernt; alle werden neu eingeplant.`}
                              confirmLabel="Entfernen"
                              busy={action.busy}
                              error={action.error}
                              onConfirm={() =>
                                action.run(() =>
                                  edit({
                                    data: {
                                      eventId,
                                      runId: run.id,
                                      revision: run.revision,
                                      edit: { op: 'remove', sessionId: s.id },
                                    },
                                  }),
                                )
                              }
                            />
                          </span>
                        ) : null}
                      </div>
                      <RatioCell count={s.assigned} of={s.capacity} label={`Belegung ${s.topic}`} />
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        })}
      </div>
      {editing ? (
        <PlanEditDialog
          eventId={eventId}
          detail={detail}
          session={editing === 'new' ? null : editing}
          slotLabel={slotLabel}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </section>
  );
}

function PlanEditDialog({
  eventId,
  detail,
  session,
  slotLabel,
  onClose,
}: {
  eventId: string;
  detail: RunDetail;
  session: RunDetail['sessions'][number] | null;
  slotLabel: (id: string) => string;
  onClose: () => void;
}) {
  const edit = useServerFn(editPlan);
  const action = useAction();
  const [topicId, setTopicId] = useState(session?.topicId ?? detail.topics[0]?.id ?? '');
  const [roomId, setRoomId] = useState(session?.roomId ?? detail.rooms[0]?.id ?? '');
  const [slotId, setSlotId] = useState(session?.slotId ?? detail.slots[0]?.id ?? '');
  const run = detail.run;
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent
        title={session ? 'Gesprächsrunde ändern' : 'Gesprächsrunde hinzufügen'}
        description="Der Raum bestimmt die Plätze. Danach werden alle Teilnehmenden neu eingeplant."
      >
        <form
          className="grid gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            const ok = await action.run(() =>
              edit({
                data: {
                  eventId,
                  runId: run.id,
                  revision: run.revision,
                  edit: session
                    ? { op: 'update', sessionId: session.id, topicId, roomId, slotId }
                    : { op: 'add', topicId, roomId, slotId },
                },
              }),
            );
            if (ok) onClose();
          }}
        >
          <Field label="Thema">
            {(p) => (
              <Choice
                {...p}
                value={topicId}
                onValueChange={setTopicId}
                options={detail.topics.map((t) => ({
                  value: t.id,
                  label: t.title,
                  hint: `${t.offered}/${t.maxOfferings}×`,
                }))}
              />
            )}
          </Field>
          <Field label="Raum">
            {(p) => (
              <Choice
                {...p}
                value={roomId}
                onValueChange={setRoomId}
                options={detail.rooms.map((r) => ({
                  value: r.id,
                  label: r.name,
                  hint: `${r.capacity} Plätze`,
                }))}
              />
            )}
          </Field>
          <Field label="Runde">
            {(p) => (
              <Choice
                {...p}
                value={slotId}
                onValueChange={setSlotId}
                options={detail.slots.map((s) => ({ value: s.id, label: slotLabel(s.id) }))}
              />
            )}
          </Field>
          {action.error ? <Notice tone="danger">{action.error}</Notice> : null}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={onClose}>
              Abbrechen
            </Button>
            <Button type="submit" busy={action.busy}>
              Prüfen und neu einplanen
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function TopicCoverage({ detail }: { detail: RunDetail }) {
  const topics = [...detail.topics].sort((a, b) => b.firstChoices - a.firstChoices);
  return (
    <section>
      <h3 className="mb-2 font-semibold">Themen</h3>
      <div className="overflow-x-auto">
        <table className="fk-table">
          <thead>
            <tr>
              <th scope="col">Thema</th>
              <th scope="col" className="num">
                Angeboten
              </th>
              <th scope="col" className="num">
                Plätze
              </th>
              <th scope="col">Erstwünsche erfüllt</th>
            </tr>
          </thead>
          <tbody>
            {topics.map((t) => (
              <tr key={t.id}>
                <td>{t.title}</td>
                <td className="num">
                  {t.offered} / {t.maxOfferings}
                </td>
                <td className="num">{t.seats}</td>
                <td>
                  <RatioCell
                    count={t.firstServed}
                    of={t.firstChoices}
                    label={`Erstwünsche ${t.title}`}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function MarketGroups({
  detail,
  slotLabel,
}: {
  detail: RunDetail;
  slotLabel: (id: string) => string;
}) {
  return (
    <section>
      <h3 className="mb-2 font-semibold">Politischer Markt je Runde</h3>
      <p className="mb-2 text-sm text-muted">
        Wer in einer Runde kein Gespräch hat, besucht den Markt – in gemischten Gruppen aus allen
        Schulen.
      </p>
      <ul className="grid gap-2 sm:grid-cols-3">
        {detail.market.map((m) => (
          <li key={m.slotId} className="rounded-md border border-rule p-3 text-sm">
            <p className="font-medium">{slotLabel(m.slotId)}</p>
            <p>
              <span className="font-semibold tabular-nums">{m.atMarket}</span> Personen aus{' '}
              {m.schools} Schulen
            </p>
            <p className="text-xs text-muted">
              größte Schule: {Math.round(m.largestSchoolShare * 100)} % der Gruppe
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}

const reasonText = {
  not_offered: 'Thema wird nicht angeboten',
  full: 'alle Gesprächsrunden voll',
  round_taken: 'Runde schon durch einen höheren Wunsch belegt',
  enough_better: 'bereits genug höhere Wünsche erfüllt',
} as const;

function PersonTool({
  eventId,
  runId,
  revision,
  editable,
}: {
  eventId: string;
  runId: string;
  revision: number;
  editable: boolean;
}) {
  const load = useServerFn(getParticipantPlan);
  const move = useServerFn(moveAssignment);
  const action = useAction();
  const [plan, setPlan] = useState<ParticipantPlan | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  async function reload(ref: string) {
    setPlan(await action.run(() => load({ data: { eventId, runId, ref } }), { invalidate: false }));
  }

  return (
    <section className="rounded-md border border-rule-strong p-4">
      <h3 className="font-semibold">Person prüfen{editable ? ' und umsetzen' : ''}</h3>
      <p className="mt-1 text-sm text-muted">
        Zeigt, welche Wünsche erfüllt sind und warum nicht.
        {editable ? ' Umsetzungen werden mit denselben Regeln geprüft.' : ''}
      </p>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setMessage(null);
          await reload(String(new FormData(e.currentTarget).get('ref') ?? '').trim());
        }}
        className="mt-3 flex flex-wrap items-end gap-2"
      >
        <Field label="Referenz der Person">
          {(p) => (
            <Input
              {...p}
              name="ref"
              className="w-56 font-mono"
              placeholder="z. B. ATHE-0007"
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
        <div className="mt-4 grid gap-4">
          <p className="font-medium">
            {plan.participant.label} ({plan.participant.ref}, {plan.participant.schoolCode})
          </p>
          {plan.wishes.length > 0 ? (
            <ol className="grid gap-1 text-sm" data-testid="wish-explanations">
              {plan.wishes.map((w) => (
                <li key={w.rank}>
                  {w.rank}. Wunsch „{w.topic}“:{' '}
                  {w.got ? (
                    <span className="font-semibold text-forest">erfüllt</span>
                  ) : (
                    <span className="text-muted">
                      nicht erfüllt – {w.reason ? reasonText[w.reason] : '?'}
                    </span>
                  )}
                </li>
              ))}
            </ol>
          ) : (
            <p className="text-sm text-muted">Keine Wünsche abgegeben.</p>
          )}
          <ul className="flex flex-col gap-3">
            {plan.slots.map((slot) => (
              <SlotMove
                key={`${slot.slotId}-${slot.current?.sessionId ?? 'none'}`}
                slot={slot}
                editable={editable}
                busy={action.busy}
                onMove={async (sessionId) => {
                  const r = await action.run(() =>
                    move({
                      data: {
                        eventId,
                        runId,
                        revision,
                        participantId: plan.participant.id,
                        slotId: slot.slotId,
                        sessionId,
                      },
                    }),
                  );
                  if (r) {
                    await reload(plan.participant.ref);
                    setMessage('Zuteilung geändert und gespeichert.');
                  }
                }}
              />
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

function SlotMove({
  slot,
  editable,
  busy,
  onMove,
}: {
  slot: ParticipantPlan['slots'][number];
  editable: boolean;
  busy: boolean;
  onMove: (sessionId: string | null) => Promise<void>;
}) {
  const [value, setValue] = useState(slot.current?.sessionId ?? '');
  const current = slot.options.find((o) => o.sessionId === slot.current?.sessionId);
  return (
    <li className="rounded border border-rule p-3">
      <p className="text-sm font-medium">{slot.label}</p>
      <p className="text-sm text-muted">
        Aktuell:{' '}
        {current
          ? `${current.topic} · ${current.room}${slot.current?.rank ? ` (${slot.current.rank}. Wunsch)` : ''}`
          : 'Politischer Markt'}
      </p>
      {editable ? (
        <form
          className="mt-2 flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void onMove(value || null);
          }}
        >
          <Field label={`Neu in ${slot.label}`} className="min-w-64 flex-1">
            {(p) => (
              <Choice
                {...p}
                value={value}
                onValueChange={setValue}
                allowEmpty="– Politischer Markt –"
                options={slot.options.map((o) => ({
                  value: o.sessionId,
                  label: `${o.topic} · ${o.room} · ${o.remaining} frei${o.rank ? ` · ${o.rank}. Wunsch` : ''}`,
                  disabled: o.blockedReason !== null && o.sessionId !== slot.current?.sessionId,
                  ...(o.blockedReason ? { hint: o.blockedReason } : {}),
                }))}
              />
            )}
          </Field>
          <Button type="submit" size="sm" busy={busy}>
            Übernehmen
          </Button>
        </form>
      ) : null}
    </li>
  );
}
