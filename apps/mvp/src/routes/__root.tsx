import { createRootRoute, HeadContent, Link, Outlet, Scripts } from '@tanstack/react-router';
import { type ReactNode, useEffect } from 'react';
import { DemoBanner } from '../components/ui';
import appCss from '../styles.css?url';

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      { name: 'theme-color', content: '#f9fcfa' },
      { name: 'robots', content: 'noindex, nofollow' },
      { title: 'ForumKit Demo' },
    ],
    links: [{ rel: 'stylesheet', href: appCss }],
  }),
  component: RootComponent,
  notFoundComponent: NotFound,
  errorComponent: ({ error }) => (
    <main className="mx-auto max-w-xl px-4 py-12">
      <h1 className="text-2xl font-semibold">Etwas ist schiefgelaufen</h1>
      <p className="mt-3 text-muted" role="alert">
        {error instanceof Error && error.message ? error.message : 'Bitte lade die Seite neu.'}
      </p>
      <Link to="/" className="mt-6 inline-block font-semibold text-forest underline">
        Zur Startseite
      </Link>
    </main>
  ),
});

function NotFound() {
  return (
    <main className="mx-auto max-w-xl px-4 py-12">
      <h1 className="text-2xl font-semibold">Seite nicht gefunden</h1>
      <Link to="/" className="mt-6 inline-block font-semibold text-forest underline">
        Zur Startseite
      </Link>
    </main>
  );
}

function RootComponent() {
  return (
    <RootDocument>
      <Outlet />
    </RootDocument>
  );
}

function RootDocument({ children }: Readonly<{ children: ReactNode }>) {
  useEffect(() => {
    // Marker for automated tests and progressive enhancement checks.
    document.documentElement.dataset['hydrated'] = 'true';
  }, []);
  return (
    <html lang="de">
      <head>
        <HeadContent />
      </head>
      <body className="text-ink">
        <a href="#inhalt" className="skip-link">
          Zum Inhalt springen
        </a>
        <DemoBanner />
        {children}
        <Scripts />
      </body>
    </html>
  );
}
