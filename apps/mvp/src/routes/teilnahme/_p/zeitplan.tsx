import { createFileRoute, Link } from '@tanstack/react-router';
import { Notice } from '../../../components/ui';
import { formatDate, formatTime } from '../../../domain/time';
import { getSchedule } from '../../../functions/access.functions';
import { must } from '../../../lib/actions';

export const Route = createFileRoute('/teilnahme/_p/zeitplan')({
  head: () => ({ meta: [{ title: 'Zeitplan · ForumKit Demo' }] }),
  loader: async () => must(await getSchedule(), '/teilnahme'),
  pendingComponent: () => <p role="status">Zeitplan wird geladen …</p>,
  component: Schedule,
});

function Schedule() {
  const s = Route.useLoaderData();
  if (!s.published) {
    return (
      <Notice tone="info" title="Noch kein Zeitplan">
        Sobald die Zuteilung veröffentlicht ist, siehst du hier deine Gesprächsrunden mit Raum und
        Uhrzeit.
      </Notice>
    );
  }
  return (
    <div className="flex flex-col gap-4">
      <div>
        <h1 className="text-xl font-semibold">Dein Zeitplan</h1>
        <p className="text-sm text-muted">{formatDate(s.startsOn, s.timeZone)}</p>
      </div>
      {s.items.length === 0 ? (
        <Notice tone="warn">
          Für dich wurde keine Gesprächsrunde zugeteilt. Bitte wende dich am Infopunkt an das
          Organisationsteam.
        </Notice>
      ) : (
        <ol className="flex flex-col gap-3">
          {s.items.map((item) => (
            <li
              key={`${item.startsAt}-${item.title}`}
              className={`rounded-md border p-4 ${item.kind === 'market' ? 'border-info/30 bg-info-wash' : 'border-rule bg-surface'}`}
            >
              <p className="text-sm font-semibold tabular-nums">
                <time dateTime={item.startsAt}>{formatTime(item.startsAt, s.timeZone)}</time>–
                <time dateTime={item.endsAt}>{formatTime(item.endsAt, s.timeZone)}</time> ·{' '}
                {item.slotLabel}
              </p>
              <p className="mt-1 text-lg font-semibold">{item.title}</p>
              <p className="text-sm">
                {item.kind === 'market' ? 'Aktivität' : 'Gesprächsrunde'}
                {item.location ? ` · Ort: ${item.location}` : ''}
              </p>
            </li>
          ))}
        </ol>
      )}
      <Link to="/teilnahme/pass" className="font-semibold text-forest underline">
        Einlass-Pass anzeigen
      </Link>
    </div>
  );
}
