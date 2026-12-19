import { createFileRoute } from '@tanstack/react-router';
import { Badge, Notice } from '../../../components/ui';
import { getPass } from '../../../functions/access.functions';
import { must } from '../../../lib/actions';

export const Route = createFileRoute('/teilnahme/_p/pass')({
  head: () => ({ meta: [{ title: 'Einlass-Pass · ForumKit Demo' }] }),
  loader: async () => must(await getPass(), '/teilnahme'),
  pendingComponent: () => <p role="status">Pass wird geladen …</p>,
  component: Pass,
});

function Pass() {
  const p = Route.useLoaderData();
  if (!p.available || !p.svg) {
    return (
      <Notice tone="info" title="Noch kein Pass">
        Dein Einlass-Pass erscheint hier, sobald die Zuteilung veröffentlicht ist.
      </Notice>
    );
  }
  return (
    <div className="flex flex-col items-center gap-4 text-center">
      <h1 className="text-xl font-semibold">Einlass-Pass</h1>
      <p className="text-sm text-muted">{p.eventName}</p>
      {p.admitted ? <Badge tone="ok">Bereits eingelassen</Badge> : null}
      <figure className="w-full max-w-xs">
        {/* SVG generated server-side by the qrcode library from an opaque ticket code only. */}
        <div
          role="img"
          aria-label="QR-Code für den Einlass"
          className="rounded-md border border-rule bg-white p-2"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: library-generated SVG from a server-side opaque code
          dangerouslySetInnerHTML={{ __html: p.svg }}
        />
        <figcaption className="mt-3 text-sm">
          Falls der Scan nicht klappt, nenne diesen Code:
          <span
            className="mt-1 block font-mono text-base font-semibold tracking-wider"
            data-testid="ticket-code"
          >
            {p.displayCode}
          </span>
        </figcaption>
      </figure>
      <p className="max-w-sm text-xs text-muted">
        Der Code enthält keine Namen, E-Mail-Adressen oder Themenwünsche. Zeig ihn nur am Einlass.
        Bei Verlust kann das Organisationsteam ihn sperren und neu ausstellen.
      </p>
    </div>
  );
}
