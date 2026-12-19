import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { type ChangeEvent, type FormEvent, useState } from 'react';
import { Badge, Button, Field, Input, Notice, Panel, Textarea } from '../../../components/ui';
import { groupCode } from '../../../domain/codes';
import { rosterTemplate, toCsv } from '../../../domain/csv';
import { rosterEditable } from '../../../domain/phases';
import {
  commitImport,
  generateParticipants,
  issueInvites,
  listParticipants,
  previewImport,
  revokeInvitation,
} from '../../../functions/orga.functions';
import { downloadText, must, useAction } from '../../../lib/actions';
import { LOCKED } from './veranstaltung';

interface Search {
  q: string;
  offset: number;
}

export const Route = createFileRoute('/orga/_app/teilnehmer')({
  head: () => ({ meta: [{ title: 'Teilnehmende · ForumKit Orga' }] }),
  validateSearch: (search: Record<string, unknown>): Search => ({
    q: typeof search['q'] === 'string' ? search['q'].slice(0, 40) : '',
    offset: Math.max(0, Math.min(100_000, Number(search['offset']) || 0)),
  }),
  loaderDeps: ({ search }) => search,
  loader: async ({ deps }) =>
    must(
      await listParticipants({ data: { search: deps.q, offset: deps.offset } }),
      '/orga/anmelden',
    ),
  component: Participants,
});

type Issued = ReadonlyArray<{ ref: string | null; label: string; code: string }>;

function Participants() {
  const { page, event, schools } = Route.useLoaderData();
  const search = Route.useSearch();
  const navigate = useNavigate({ from: '/orga/teilnehmer' });
  const editable = rosterEditable(event.phase);
  const [issued, setIssued] = useState<Issued | null>(null);
  const issue = useServerFn(issueInvites);
  const revoke = useServerFn(revokeInvitation);
  const action = useAction();

  async function issueAll() {
    const codes = await action.run(() =>
      issue({ data: { eventId: event.id, participantIds: null } }),
    );
    if (codes) setIssued(codes);
  }
  async function reissue(id: string, label: string) {
    if (!window.confirm(`Neuen Code für „${label}“ erzeugen? Der bisherige Code wird ungültig.`))
      return;
    const codes = await action.run(() =>
      issue({ data: { eventId: event.id, participantIds: [id] } }),
    );
    if (codes) setIssued(codes);
  }
  async function revokeOne(invitationId: string, label: string) {
    if (!window.confirm(`Einladung von „${label}“ widerrufen? Laufende Sitzungen werden beendet.`))
      return;
    await action.run(() => revoke({ data: { eventId: event.id, invitationId } }));
  }

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">Teilnehmende</h1>
      <Notice tone="warn" title="Nur synthetische Daten">
        Erfasst werden nur eine Referenz, ein Anzeigename und die Schule – keine Kontaktdaten, Fotos
        oder politischen Merkmale. Echte Anmeldung, Einwilligung der Schulen und Rechtsgrundlage
        sind noch nicht geklärt.
      </Notice>

      <Panel
        title={`Liste (${page.total})`}
        actions={
          <Button onClick={() => void issueAll()} busy={action.busy}>
            Codes für alle ohne Einladung erzeugen
          </Button>
        }
      >
        {action.error ? (
          <div className="mb-3">
            <Notice tone="danger">{action.error}</Notice>
          </div>
        ) : null}
        {issued ? <IssuedCodes codes={issued} onClose={() => setIssued(null)} /> : null}
        <form
          aria-label="Teilnehmende suchen"
          className="mb-4 flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const q = String(new FormData(e.currentTarget).get('q') ?? '');
            void navigate({ search: { q, offset: 0 } });
          }}
        >
          <Field label="Suche nach Referenz oder Anzeigename" className="min-w-64 flex-1">
            {(p) => (
              <Input {...p} name="q" defaultValue={search.q} required={false} maxLength={40} />
            )}
          </Field>
          <Button type="submit" variant="secondary">
            Suchen
          </Button>
        </form>
        <div className="overflow-x-auto">
          <table className="fk-table">
            <thead>
              <tr>
                <th scope="col">Referenz</th>
                <th scope="col">Anzeigename</th>
                <th scope="col">Schule</th>
                <th scope="col">Wünsche</th>
                <th scope="col">Einladung</th>
                <th scope="col">
                  <span className="sr-only">Aktionen</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {page.rows.map((r) => (
                <tr key={r.id}>
                  <td className="font-mono text-xs">{r.ref}</td>
                  <td>{r.label}</td>
                  <td>{r.schoolCode}</td>
                  <td>{r.submitted ? <Badge tone="ok">abgegeben</Badge> : <Badge>offen</Badge>}</td>
                  <td>
                    {r.invitation ? (
                      <span className="text-xs">
                        …{r.invitation.hint} {r.invitation.redeemed ? '(genutzt)' : ''}
                      </span>
                    ) : (
                      <Badge tone="warn">keine</Badge>
                    )}
                  </td>
                  <td className="whitespace-nowrap text-right">
                    <Button size="sm" variant="ghost" onClick={() => void reissue(r.id, r.label)}>
                      Neuer Code
                    </Button>
                    {r.invitation ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-danger"
                        onClick={() => void revokeOne(r.invitation?.id ?? '', r.label)}
                      >
                        Widerrufen
                      </Button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {page.rows.length === 0 ? (
          <p className="mt-3 text-sm text-muted">Keine Teilnehmenden gefunden.</p>
        ) : null}
        <nav aria-label="Seiten" className="mt-4 flex items-center gap-2 text-sm">
          <Button
            size="sm"
            variant="secondary"
            disabled={page.offset === 0}
            onClick={() =>
              void navigate({ search: { q: search.q, offset: Math.max(0, page.offset - 50) } })
            }
          >
            Zurück
          </Button>
          <span>
            {page.total === 0 ? 0 : page.offset + 1}–{Math.min(page.total, page.offset + 50)} von{' '}
            {page.total}
          </span>
          <Button
            size="sm"
            variant="secondary"
            disabled={page.offset + 50 >= page.total}
            onClick={() => void navigate({ search: { q: search.q, offset: page.offset + 50 } })}
          >
            Weiter
          </Button>
        </nav>
      </Panel>

      {editable ? (
        <>
          <CsvImport eventId={event.id} schoolCodes={schools.map((s) => s.code)} />
          <Synthetic eventId={event.id} schoolCount={schools.length} />
        </>
      ) : (
        <Notice tone="warn">{LOCKED}</Notice>
      )}
    </div>
  );
}

function IssuedCodes({ codes, onClose }: { codes: Issued; onClose: () => void }) {
  return (
    <div className="mb-4 rounded-md border border-alert/40 bg-alert-wash p-4">
      <p className="font-semibold" role="status">
        {codes.length} neue Code(s) erzeugt.
      </p>
      <p className="mt-1 text-sm">
        Codes werden nur jetzt angezeigt und nur als Prüfsumme gespeichert. Lade die Liste herunter
        und gib sie nur über einen sicheren Kanal weiter.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button
          size="sm"
          onClick={() =>
            downloadText(
              'einladungscodes.csv',
              toCsv([
                ['referenz', 'anzeigename', 'code'],
                ...codes.map((c) => [c.ref, c.label, groupCode(c.code)]),
              ]),
            )
          }
        >
          Als CSV herunterladen
        </Button>
        <Button size="sm" variant="secondary" onClick={onClose}>
          Ausblenden
        </Button>
      </div>
      {codes.length <= 10 ? (
        <ul className="mt-3 font-mono text-sm">
          {codes.map((c) => (
            <li key={c.code}>
              {c.ref}: <span data-testid="issued-code">{groupCode(c.code)}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function CsvImport({
  eventId,
  schoolCodes,
}: {
  eventId: string;
  schoolCodes: ReadonlyArray<string>;
}) {
  const preview = useServerFn(previewImport);
  const commit = useServerFn(commitImport);
  const action = useAction();
  const [csv, setCsv] = useState('');
  const [result, setResult] = useState<Awaited<ReturnType<typeof previewImport>> | null>(null);
  const [done, setDone] = useState<number | null>(null);

  async function onFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 512 * 1024) {
      setResult({ ok: false, code: 'invalid_input', message: 'Die Datei ist größer als 512 KB.' });
      return;
    }
    setCsv(await file.text());
    setResult(null);
  }
  async function runPreview(e: FormEvent) {
    e.preventDefault();
    setDone(null);
    const r = await action.run(() => preview({ data: { eventId, csv } }), { invalidate: false });
    setResult(r ? { ok: true, data: r } : null);
  }
  async function runCommit() {
    const r = await action.run(() => commit({ data: { eventId, csv } }));
    if (r) {
      setDone(r.inserted);
      setResult(null);
      setCsv('');
    }
  }
  const data = result?.ok ? result.data : null;
  const canCommit = data !== null && data.errors.length === 0 && data.validRows > 0;

  return (
    <Panel
      title="CSV-Import"
      description={
        <>
          Spalten: <code>schule,referenz,anzeigename</code>. Schulkürzel:{' '}
          {schoolCodes.join(', ') || '–'}. Leere Referenzen werden erzeugt. Fehlerhafte Dateien
          werden komplett abgelehnt – es wird nichts teilweise gespeichert.
        </>
      }
      actions={
        <Button
          variant="secondary"
          onClick={() => downloadText('vorlage-teilnehmende.csv', rosterTemplate)}
        >
          Vorlage herunterladen
        </Button>
      }
    >
      <form onSubmit={runPreview} className="flex flex-col gap-3">
        <Field label="CSV-Datei auswählen" hint="Höchstens 512 KB und 5.000 Zeilen">
          {(p) => (
            <input
              {...p}
              type="file"
              accept=".csv,text/csv"
              onChange={(e) => void onFile(e)}
              className="text-sm"
            />
          )}
        </Field>
        <Field label="oder CSV-Inhalt einfügen">
          {(p) => (
            <Textarea
              {...p}
              value={csv}
              onChange={(e) => {
                setCsv(e.target.value);
                setResult(null);
              }}
              rows={6}
              spellCheck={false}
            />
          )}
        </Field>
        <div className="flex gap-2">
          <Button
            type="submit"
            variant="secondary"
            busy={action.busy}
            disabled={csv.trim().length === 0}
          >
            Vorschau prüfen
          </Button>
          <Button onClick={() => void runCommit()} disabled={!canCommit} busy={action.busy}>
            {data ? `${data.validRows} Teilnehmende importieren` : 'Importieren'}
          </Button>
        </div>
      </form>
      <div className="mt-4 flex flex-col gap-3" aria-live="polite">
        {action.error ? <Notice tone="danger">{action.error}</Notice> : null}
        {result && !result.ok ? <Notice tone="danger">{result.message}</Notice> : null}
        {done !== null ? <Notice tone="ok">{done} Teilnehmende importiert.</Notice> : null}
        {data ? (
          <>
            <Notice tone={data.errors.length > 0 ? 'danger' : 'ok'} title="Vorschau">
              {data.validRows} gültige Zeile(n), {data.errors.length} fehlerhafte Zeile(n).
              {data.bySchool.length > 0
                ? ` Je Schule: ${data.bySchool.map((s) => `${s.schoolCode} ${s.count}`).join(', ')}.`
                : ''}
            </Notice>
            {data.errors.length > 0 ? (
              <ul className="max-h-60 overflow-auto rounded border border-danger/30 p-3 text-sm">
                {data.errors.map((e) => (
                  <li key={e.line}>
                    Zeile {e.line}: {e.message}
                  </li>
                ))}
              </ul>
            ) : null}
          </>
        ) : null}
        {action.issues.length > 0 ? (
          <ul className="text-sm text-danger">
            {action.issues.slice(0, 20).map((i) => (
              <li key={`${i.line}-${i.message}`}>
                Zeile {i.line}: {i.message}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </Panel>
  );
}

function Synthetic({ eventId, schoolCount }: { eventId: string; schoolCount: number }) {
  const generate = useServerFn(generateParticipants);
  const action = useAction();
  const [done, setDone] = useState<number | null>(null);
  return (
    <Panel
      title="Synthetische Teilnehmende erzeugen"
      description="Für Demos: erzeugt fiktive Einträge je Schule."
    >
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={async (e) => {
          e.preventDefault();
          const perSchool = Number(new FormData(e.currentTarget).get('perSchool'));
          const r = await action.run(() => generate({ data: { eventId, perSchool } }));
          if (r) setDone(r.inserted);
        }}
      >
        <Field label="Anzahl je Schule" hint={`${schoolCount} Schulen`}>
          {(p) => (
            <Input
              {...p}
              name="perSchool"
              type="number"
              min={1}
              max={500}
              defaultValue={10}
              className="w-32"
            />
          )}
        </Field>
        <Button type="submit" variant="secondary" busy={action.busy}>
          Erzeugen
        </Button>
      </form>
      <div className="mt-3" aria-live="polite">
        {action.error ? <Notice tone="danger">{action.error}</Notice> : null}
        {done !== null ? (
          <Notice tone="ok">{done} synthetische Teilnehmende angelegt.</Notice>
        ) : null}
      </div>
    </Panel>
  );
}
