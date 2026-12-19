import { createFileRoute, Link } from '@tanstack/react-router';

export const Route = createFileRoute('/')({
  head: () => ({ meta: [{ title: 'ForumKit Demo' }] }),
  component: Home,
});

const entries = [
  {
    to: '/teilnahme',
    title: 'Teilnahme',
    text: 'Mit deinem Einladungscode Themen wählen, Zeitplan und Einlass-Pass ansehen.',
  },
  {
    to: '/orga',
    title: 'Organisation',
    text: 'Veranstaltung planen, Teilnehmende verwalten, Zuteilung prüfen und veröffentlichen.',
  },
  { to: '/scan', title: 'Einlass', text: 'Pässe am Eingang scannen oder Codes manuell eingeben.' },
] as const;

function Home() {
  return (
    <main id="inhalt" className="mx-auto max-w-3xl px-4 py-10 sm:py-16">
      <p className="text-sm font-semibold text-forest">ForumKit · Demo</p>
      <h1 className="mt-2 text-3xl font-semibold">Erstwählerforum planen und durchführen</h1>
      <p className="mt-3 max-w-prose text-muted">
        Überparteiliche Veranstaltung zur politischen Bildung: Themenwünsche, Zuteilung zu
        Gesprächsrunden und Einlass. Diese Demo enthält nur erfundene Daten.
      </p>
      <ul className="mt-8 grid gap-3 sm:grid-cols-3">
        {entries.map((entry) => (
          <li key={entry.to}>
            <Link
              to={entry.to}
              className="block h-full rounded-md border border-rule bg-surface p-4 hover:border-forest"
            >
              <span className="text-lg font-semibold text-forest">{entry.title}</span>
              <span className="mt-1 block text-sm text-muted">{entry.text}</span>
            </Link>
          </li>
        ))}
      </ul>
    </main>
  );
}
