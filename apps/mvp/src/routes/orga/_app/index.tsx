import { createFileRoute, Link } from '@tanstack/react-router';
import { fmtPct, RatioCell } from '../../../components/charts';
import { PhaseControls } from '../../../components/phase';
import { Notice, Panel, Stat } from '../../../components/ui';
import { formatDate } from '../../../domain/time';
import { getOverview } from '../../../functions/orga.functions';
import { must } from '../../../lib/actions';

export const Route = createFileRoute('/orga/_app/')({
  head: () => ({ meta: [{ title: 'Übersicht · ForumKit Orga' }] }),
  loader: async () => must(await getOverview(), '/orga/anmelden'),
  component: Dashboard,
});

function Dashboard() {
  const { overview, stats } = Route.useLoaderData();
  const { event, counts } = overview;
  const checklist = [
    { done: counts.schools > 0, text: `${counts.schools} Schulen`, to: '/orga/schulen' },
    { done: counts.rooms > 0, text: `${counts.rooms} Räume`, to: '/orga/raeume' },
    {
      done: counts.topics >= event.preferenceCount,
      text: `${counts.topics} Themen (mind. ${event.preferenceCount})`,
      to: '/orga/themen',
    },
    {
      done: counts.sessions > 0,
      text: `${counts.slots} Zeitfenster, ${counts.sessions} Sitzungen, ${counts.seats} Plätze`,
      to: '/orga/zeitplan',
    },
    {
      done: counts.participants > 0,
      text: `${counts.participants} Teilnehmende`,
      to: '/orga/teilnehmer',
    },
    {
      done: counts.participants > 0 && counts.participantsWithoutInvitation === 0,
      text: `${counts.participants - counts.participantsWithoutInvitation} von ${counts.participants} mit gültiger Einladung`,
      to: '/orga/teilnehmer',
    },
  ] as const;
  return (
    <div className="flex flex-col gap-6">
      <header>
        <h1 className="text-2xl font-semibold">{event.name}</h1>
        <p className="text-sm text-muted">
          {formatDate(event.startsOn, event.timeZone)}
          {event.venue ? ` · ${event.venue}` : ''}
        </p>
      </header>
      <Panel title="Phase">
        <PhaseControls eventId={event.id} phase={event.phase} version={event.version} />
      </Panel>
      <dl className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat
          label="Teilnehmende"
          value={counts.participants}
          detail={`${counts.schools} Schulen`}
        />
        <Stat
          label="Wünsche abgegeben"
          value={fmtPct(counts.submissions, counts.participants)}
          detail={`${counts.submissions} von ${counts.participants}`}
        />
        <Stat
          label="Plätze gesamt"
          value={counts.seats}
          detail={`benötigt: ${counts.participants * event.assignmentCount}`}
        />
        <Stat
          label="Zuteilung"
          value={overview.publishedVersion ? `v${overview.publishedVersion}` : '–'}
          detail={overview.publishedVersion ? 'veröffentlicht' : `${overview.draftRuns} Entwürfe`}
        />
      </dl>
      <div className="grid gap-6 xl:grid-cols-2">
        <Panel title="Vorbereitung">
          <ul className="flex flex-col gap-2 text-sm">
            {checklist.map((item) => (
              <li key={item.text} className="flex items-center gap-2">
                <span aria-hidden="true" className={item.done ? 'text-forest' : 'text-alert'}>
                  {item.done ? '✓' : '○'}
                </span>
                <span className="sr-only">{item.done ? 'Erledigt:' : 'Offen:'}</span>
                <Link
                  to={item.to}
                  className="underline decoration-rule-strong underline-offset-2 hover:text-forest"
                >
                  {item.text}
                </Link>
              </li>
            ))}
          </ul>
          {counts.seats < counts.participants * event.assignmentCount ? (
            <div className="mt-4">
              <Notice tone="warn">
                Es gibt weniger Plätze ({counts.seats}) als benötigte Zuteilungen (
                {counts.participants * event.assignmentCount}).
              </Notice>
            </div>
          ) : null}
        </Panel>
        <Panel
          title="Rücklauf nach Schule"
          description="Anteil der Teilnehmenden mit abgegebenen Wünschen."
        >
          <div className="overflow-x-auto">
            <table className="fk-table">
              <thead>
                <tr>
                  <th scope="col">Schule</th>
                  <th scope="col">Abgegeben</th>
                </tr>
              </thead>
              <tbody>
                {stats.schools.map((s) => (
                  <tr key={s.code}>
                    <td>{s.code}</td>
                    <td>
                      <RatioCell
                        count={s.submitted}
                        of={s.participants}
                        label={`Rücklauf ${s.code}`}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      </div>
      <Panel
        title="Nachfrage nach Themen"
        description="Anzahl der Nennungen je Rang im Vergleich zu den angebotenen Plätzen. Nur Summen, keine Einzelwünsche."
      >
        <TopicDemand stats={stats} />
      </Panel>
    </div>
  );
}

export function TopicDemand({
  stats,
}: {
  stats: {
    preferenceCount: number;
    topics: ReadonlyArray<{
      topicId: string;
      code: string;
      title: string;
      byRank: ReadonlyArray<number>;
      seats: number;
    }>;
  };
}) {
  const ranks = Array.from({ length: stats.preferenceCount }, (_, i) => i + 1);
  return (
    <div className="overflow-x-auto">
      <table className="fk-table">
        <thead>
          <tr>
            <th scope="col">Thema</th>
            {ranks.map((rank) => (
              <th key={rank} scope="col" className="num">
                {rank}. Wunsch
              </th>
            ))}
            <th scope="col" className="num">
              Plätze
            </th>
            <th scope="col">Erstwünsche je Platz</th>
          </tr>
        </thead>
        <tbody>
          {stats.topics.map((t) => (
            <tr key={t.topicId}>
              <td>{t.title}</td>
              {ranks.map((rank) => (
                <td key={rank} className="num">
                  {t.byRank[rank - 1] ?? 0}
                </td>
              ))}
              <td className="num">{t.seats}</td>
              <td>
                <RatioCell count={t.byRank[0] ?? 0} of={t.seats} label={`Erstwünsche ${t.title}`} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
