import { Button } from '@forumkit/ui';
import { createFileRoute, notFound } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { Effect } from 'effect';
import { useState } from 'react';
import { getCoreStatus } from '../server/core.functions';

export const Route = createFileRoute('/')({
  beforeLoad: () => {
    if (!import.meta.env.DEV) {
      throw notFound();
    }
  },
  loader: () => getCoreStatus(),
  notFoundComponent: () => (
    <main className="mx-auto flex min-h-screen max-w-4xl items-center px-5 py-8 sm:px-10">
      <div>
        <h1 className="text-3xl font-semibold text-ink">Seite nicht gefunden</h1>
        <p className="mt-3 text-muted">Diese Seite ist in dieser Umgebung nicht verfügbar.</p>
      </div>
    </main>
  ),
  component: DevelopmentStatusPage,
});

function DevelopmentStatusPage() {
  const initialStatus = Route.useLoaderData();
  const [status, setStatus] = useState(initialStatus);
  const [checking, setChecking] = useState(false);
  const requestStatus = useServerFn(getCoreStatus);

  function checkAgain() {
    setChecking(true);
    void Effect.runPromise(
      Effect.match(
        Effect.tryPromise({
          try: () => requestStatus(),
          catch: () => new Error('Status-Anfrage fehlgeschlagen'),
        }),
        {
          onSuccess: setStatus,
          onFailure: () =>
            setStatus({
              available: false,
              message:
                'Der Core Service ist nicht erreichbar. Starte die lokale Umgebung mit just dev.',
            }),
        },
      ).pipe(Effect.ensuring(Effect.sync(() => setChecking(false)))),
    );
  }

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-4xl flex-col px-5 py-8 sm:px-10 sm:py-12">
      <header className="flex items-center justify-between border-b border-rule pb-5">
        <a className="brand-mark" href="/" aria-label="ForumKit Startseite">
          <span aria-hidden="true" className="brand-mark__glyph">
            F
          </span>
          <span>ForumKit</span>
        </a>
        <span className="text-sm text-muted">Lokale Entwicklung</span>
      </header>

      <section className="flex flex-1 flex-col justify-center py-16" aria-labelledby="page-title">
        <p className="mb-5 text-sm font-medium text-forest">
          Erstwählerforum App · Entwicklungsstatus
        </p>
        <h1
          id="page-title"
          className="max-w-2xl text-4xl font-semibold leading-tight tracking-tight text-ink sm:text-6xl"
        >
          Ein Gespräch beginnt mit einer Verbindung.
        </h1>
        <p className="mt-5 max-w-xl text-lg leading-8 text-muted">
          Diese lokale Seite fragt den Rust Core Service über gRPC ab. Die Antwort kommt über den
          Server der Web-App zurück.
        </p>

        <div
          className="mt-12 border-l-2 border-forest pl-5 sm:pl-7"
          aria-live="polite"
          aria-atomic="true"
        >
          <div className="flex flex-wrap items-center gap-3">
            <span
              className={`status-dot ${status.available ? 'status-dot--ok' : 'status-dot--down'}`}
              aria-hidden="true"
            />
            <h2 className="text-xl font-semibold text-ink">Core Service</h2>
            <span
              className={`status-label ${status.available ? 'status-label--ok' : 'status-label--down'}`}
            >
              {status.available ? 'Verbunden' : 'Nicht erreichbar'}
            </span>
          </div>

          {status.available ? (
            <dl className="mt-5 grid gap-3 text-sm sm:grid-cols-3">
              <StatusValue label="Dienst" value={status.service.serviceName} />
              <StatusValue label="Version" value={status.service.version} />
              <StatusValue label="Umgebung" value={status.service.environment} />
            </dl>
          ) : (
            <p className="mt-4 max-w-xl text-sm leading-6 text-muted">{status.message}</p>
          )}

          <Button className="mt-6" type="button" onClick={checkAgain} busy={checking}>
            {checking ? 'Prüfe Verbindung …' : 'Erneut prüfen'}
          </Button>
        </div>
      </section>

      <footer className="border-t border-rule pt-4 text-sm text-muted">
        Nur für die lokale Entwicklung. Diese Statusseite wird im Produktions-Build nicht
        bereitgestellt.
      </footer>
    </main>
  );
}

function StatusValue({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-muted">{label}</dt>
      <dd className="mt-1 font-medium text-ink">{value}</dd>
    </div>
  );
}
