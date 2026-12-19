import { createFileRoute, Link } from '@tanstack/react-router';
import { Check, Circle } from 'lucide-react';
import { fmtPct } from '../../../../components/charts';
import { PhaseButtons } from '../../../../components/phase';
import { Meter, Notice, PageHeader, Panel, Stat } from '../../../../components/ui';
import { phaseLabel } from '../../../../domain/phases';
import { formatDate } from '../../../../domain/time';
import { getOverview } from '../../../../functions/orga.functions';
import { must } from '../../../../lib/actions';

export const Route = createFileRoute('/orga/_auth/$event/')({
  loader: async ({ context }) =>
    must(await getOverview({ data: { eventId: context.event.id } }), '/orga/anmelden'),
  component: Overview,
});

function Overview() {
  const { overview, stats, schools } = Route.useLoaderData();
  const { event, counts } = overview;
  const slug = event.slug;
  const needed = counts.participants * event.assignmentCount;
  const steps = [
    { done: counts.schools > 0, text: `${counts.schools} Schulen`, to: '/orga/$event/schulen' },
    {
      done: counts.topics >= event.preferenceCount,
      text: `${counts.topics} Themen (mind. ${event.preferenceCount})`,
      to: '/orga/$event/themen',
    },
    { done: counts.rooms > 0, text: `${counts.rooms} Räume`, to: '/orga/$event/raeume' },
    {
      done: counts.sessions > 0,
      text: `${counts.slots} Zeitfenster, ${counts.sessions} Gesprächsrunden`,
      to: '/orga/$event/zeitplan',
    },
    {
      done: counts.participants > 0,
      text: `${counts.participants} Teilnehmende`,
      to: '/orga/$event/teilnehmende',
    },
    {
      done: counts.participants > 0 && counts.participantsWithoutInvitation === 0,
      text: `${counts.participants - counts.participantsWithoutInvitation} von ${counts.participants} mit Einladungslink`,
      to: '/orga/$event/teilnehmende',
    },
  ] as const;
  const maxDemand = Math.max(1, ...stats.topics.map((t) => t.byRank.reduce((a, b) => a + b, 0)));
  const topics = [...stats.topics].sort(
    (a, b) => b.byRank.reduce((x, y) => x + y, 0) - a.byRank.reduce((x, y) => x + y, 0),
  );

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Übersicht"
        description={`${formatDate(event.startsOn, event.timeZone)}${event.venue ? ` · ${event.venue}` : ''}`}
      />
      <dl className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        <Stat
          label="Teilnehmende"
          value={counts.participants}
          detail={`${counts.schools} Schulen`}
        />
        <Stat
          label="Rückmeldungen"
          value={fmtPct(counts.submissions, counts.participants)}
          detail={`${counts.submissions} von ${counts.participants}`}
        />
        <Stat label="Kapazität" value={counts.seats} detail={`Plätze · benötigt ${needed}`} />
        <Stat
          label="Zuteilung"
          value={overview.publishedVersion ? `v${overview.publishedVersion}` : '–'}
          detail={
            overview.publishedVersion
              ? 'veröffentlicht'
              : `${overview.draftRuns} ${overview.draftRuns === 1 ? 'Entwurf' : 'Entwürfe'}`
          }
        />
        <Stat
          label="Status"
          value={<span className="block text-base leading-snug">{phaseLabel[event.phase]}</span>}
          detail={counts.admitted > 0 ? `${counts.admitted} eingelassen` : undefined}
        />
      </dl>

      {!event.archived ? (
        <Panel title="Nächster Schritt">
          <PhaseButtons eventId={event.id} phase={event.phase} version={event.version} />
          {event.phase === 'preferences_closed' || event.phase === 'allocation_draft' ? (
            <p className="mt-2 text-sm">
              <Link
                to="/orga/$event/zuteilung"
                params={{ event: slug }}
                className="font-semibold text-forest underline"
              >
                Zur Zuteilung
              </Link>
            </p>
          ) : null}
          {counts.seats > 0 && counts.seats < needed ? (
            <div className="mt-3">
              <Notice tone="warn">
                Weniger Plätze ({counts.seats}) als benötigte Zuteilungen ({needed}).
              </Notice>
            </div>
          ) : null}
        </Panel>
      ) : null}

      <div className="grid gap-5 xl:grid-cols-2">
        <Panel title="Rückmeldungen je Schule">
          {schools.length === 0 ? (
            <p className="text-sm text-muted">Noch keine Schulen.</p>
          ) : (
            <ul className="flex flex-col gap-3">
              {schools.map((s) => (
                <li key={s.id} className="grid gap-1">
                  <div className="flex justify-between gap-2 text-sm">
                    <span className="truncate">{s.name}</span>
                    <span className="shrink-0 tabular-nums text-muted">
                      {s.submissionCount} / {s.participantCount}
                    </span>
                  </div>
                  <Meter
                    value={s.submissionCount}
                    max={s.participantCount}
                    label={`${s.name}: ${s.submissionCount} von ${s.participantCount}`}
                  />
                </li>
              ))}
            </ul>
          )}
        </Panel>
        <Panel title="Nachfrage nach Themen" description="Nennungen gesamt, davon als 1. Wunsch.">
          {topics.length === 0 ? (
            <p className="text-sm text-muted">Noch keine Themen.</p>
          ) : (
            <ul className="flex flex-col gap-3">
              {topics.map((t) => {
                const total = t.byRank.reduce((a, b) => a + b, 0);
                return (
                  <li key={t.topicId} className="grid gap-1">
                    <div className="flex justify-between gap-2 text-sm">
                      <span className="truncate">{t.title}</span>
                      <span className="shrink-0 tabular-nums text-muted">
                        {total} · {t.byRank[0] ?? 0} Erstwünsche
                      </span>
                    </div>
                    <Meter value={total} max={maxDemand} label={`${t.title}: ${total} Nennungen`} />
                  </li>
                );
              })}
            </ul>
          )}
        </Panel>
      </div>

      <Panel title="Vorbereitung">
        <ul className="grid gap-2 text-sm sm:grid-cols-2">
          {steps.map((item) => (
            <li key={item.text} className="flex items-center gap-2">
              {item.done ? (
                <Check className="size-4 text-forest" aria-hidden="true" />
              ) : (
                <Circle className="size-4 text-alert" aria-hidden="true" />
              )}
              <span className="sr-only">{item.done ? 'Erledigt:' : 'Offen:'}</span>
              <Link
                to={item.to}
                params={{ event: slug }}
                className="underline decoration-rule-strong underline-offset-2 hover:text-forest"
              >
                {item.text}
              </Link>
            </li>
          ))}
        </ul>
      </Panel>
    </div>
  );
}
