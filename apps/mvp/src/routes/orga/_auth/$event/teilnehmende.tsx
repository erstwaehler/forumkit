import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { Ban, Copy, Download, Link2, RefreshCw } from 'lucide-react';
import { type ChangeEvent, type FormEvent, useState } from 'react';
import { ConfirmDialog, Dialog, DialogContent } from '../../../../components/overlay';
import {
  Badge,
  Button,
  Field,
  Input,
  Notice,
  PageHeader,
  Panel,
  Textarea,
} from '../../../../components/ui';
import { rosterTemplate } from '../../../../domain/csv';
import { rosterEditable } from '../../../../domain/phases';
import {
  commitImport,
  exportParticipantLinks,
  generateParticipants,
  issueParticipantLink,
  listParticipants,
  previewImport,
  revokeParticipantLink,
} from '../../../../functions/orga.functions';
import { downloadText, must, useAction } from '../../../../lib/actions';
import { LOCKED } from './einstellungen';

interface Search {
  q?: string;
  offset?: number;
}

export const Route = createFileRoute('/orga/_auth/$event/teilnehmende')({
  validateSearch: (search: Record<string, unknown>): Search => {
    const q = typeof search['q'] === 'string' ? search['q'].slice(0, 40) : '';
    const offset = Math.max(0, Math.min(100_000, Number(search['offset']) || 0));
    return { ...(q ? { q } : {}), ...(offset ? { offset } : {}) };
  },
  loaderDeps: ({ search }) => search,
  loader: async ({ deps, context }) =>
    must(
      await listParticipants({
        data: { eventId: context.event.id, search: deps.q ?? '', offset: deps.offset ?? 0 },
      }),
      '/orga/anmelden',
    ),
  component: Participants,
});

function Participants() {
  const { page, event, schools } = Route.useLoaderData();
  const search = Route.useSearch();
  const navigate = useNavigate({ from: '/orga/$event/teilnehmende' });
  const editable = rosterEditable(event.phase) && !event.archived;
  const names = event.collectNames;
  const [shown, setShown] = useState<{ ref: string; link: string } | null>(null);
  const issue = useServerFn(issueParticipantLink);
  const revoke = useServerFn(revokeParticipantLink);
  const action = useAction();

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Teilnehmende"
        description={
          names
            ? 'Erfasst werden Referenz, Name und Schule – keine Kontaktdaten.'
            : 'Erfasst werden nur Referenz und Schule – keine Namen, keine Kontaktdaten.'
        }
        actions={!event.archived ? <LinkExport eventId={event.id} /> : null}
      />
      <Panel title={`${page.total} Teilnehmende`}>
        {action.error ? (
          <div className="mb-3">
            <Notice tone="danger">{action.error}</Notice>
          </div>
        ) : null}
        {shown ? <ShownLink {...shown} onClose={() => setShown(null)} /> : null}
        <form
          aria-label="Teilnehmende suchen"
          className="mb-4 flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const q = String(new FormData(e.currentTarget).get('q') ?? '');
            void navigate({ search: { q, offset: 0 } });
          }}
        >
          <Field label={names ? 'Referenz oder Name' : 'Referenz'} className="min-w-56 flex-1">
            {(p) => (
              <Input
                {...p}
                name="q"
                defaultValue={search.q ?? ''}
                required={false}
                maxLength={40}
              />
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
                {names ? <th scope="col">Name</th> : null}
                <th scope="col">Schule</th>
                <th scope="col">Wünsche</th>
                <th scope="col">Einladungslink</th>
                <th scope="col">
                  <span className="sr-only">Aktionen</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {page.rows.map((r) => (
                <tr key={r.id}>
                  <td className="font-mono text-xs">{r.ref}</td>
                  {names ? <td>{r.name ?? '–'}</td> : null}
                  <td>{r.schoolCode}</td>
                  <td>{r.submitted ? <Badge tone="ok">abgegeben</Badge> : <Badge>offen</Badge>}</td>
                  <td>
                    {r.invitation ? (
                      <Badge tone={r.invitation.redeemed ? 'ok' : 'info'}>
                        {r.invitation.redeemed ? 'genutzt' : 'aktiv'}
                      </Badge>
                    ) : (
                      <Badge tone="warn">keiner</Badge>
                    )}
                  </td>
                  <td className="whitespace-nowrap text-right">
                    {!event.archived ? (
                      <>
                        <ConfirmDialog
                          trigger={
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-label={`Neuer Link für ${r.ref}`}
                            >
                              <RefreshCw className="size-4" aria-hidden="true" />
                              <span className="hidden sm:inline">Neuer Link</span>
                            </Button>
                          }
                          title={`Neuen Link für ${r.ref} erzeugen?`}
                          description="Der bisherige Link wird ungültig und offene Sitzungen werden beendet."
                          confirmLabel="Neuen Link erzeugen"
                          tone="primary"
                          busy={action.busy}
                          error={action.error}
                          onConfirm={async () => {
                            const created = await action.run(() =>
                              issue({ data: { eventId: event.id, participantId: r.id } }),
                            );
                            if (created) setShown(created);
                            return created !== null;
                          }}
                        />
                        {r.invitation ? (
                          <ConfirmDialog
                            trigger={
                              <Button
                                size="sm"
                                variant="ghost"
                                className="text-danger"
                                aria-label={`Link von ${r.ref} sperren`}
                              >
                                <Ban className="size-4" aria-hidden="true" />
                                <span className="hidden sm:inline">Sperren</span>
                              </Button>
                            }
                            title={`Link von ${r.ref} sperren?`}
                            description="Der Link funktioniert nicht mehr und angemeldete Geräte werden abgemeldet."
                            confirmLabel="Sperren"
                            busy={action.busy}
                            error={action.error}
                            onConfirm={() =>
                              action.run(() =>
                                revoke({ data: { eventId: event.id, participantId: r.id } }),
                              )
                            }
                          />
                        ) : null}
                      </>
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
              void navigate({
                search: { q: search.q ?? '', offset: Math.max(0, page.offset - 50) },
              })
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
            onClick={() =>
              void navigate({ search: { q: search.q ?? '', offset: page.offset + 50 } })
            }
          >
            Weiter
          </Button>
        </nav>
      </Panel>

      {editable ? (
        <>
          <CsvImport
            eventId={event.id}
            schoolCodes={schools.map((s) => s.code)}
            collectNames={names}
          />
          <Synthetic eventId={event.id} schoolCount={schools.length} />
        </>
      ) : !event.archived ? (
        <Notice tone="warn">{LOCKED}</Notice>
      ) : null}
    </div>
  );
}

/** A freshly issued link, shown once; only its digest is stored. */
function ShownLink({ ref, link, onClose }: { ref: string; link: string; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mb-4 rounded-md border border-alert/40 bg-alert-wash p-4" role="status">
      <p className="font-semibold">Neuer Einladungslink für {ref}</p>
      <p className="mt-1 text-sm">
        Wird nur jetzt angezeigt. Gib ihn nur über einen sicheren Kanal weiter.
      </p>
      <p className="mt-2 break-all font-mono text-sm" data-testid="issued-link">
        {link}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button
          size="sm"
          onClick={() => {
            void navigator.clipboard?.writeText(link).then(() => setCopied(true));
          }}
        >
          <Copy className="size-4" aria-hidden="true" />
          {copied ? 'Kopiert' : 'Kopieren'}
        </Button>
        <Button size="sm" variant="secondary" onClick={onClose}>
          Ausblenden
        </Button>
      </div>
    </div>
  );
}

/** Bulk export of fresh invitation links as CSV (synthetic data only). */
function LinkExport({ eventId }: { eventId: string }) {
  const exportLinks = useServerFn(exportParticipantLinks);
  const action = useAction();
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<'missing' | 'all'>('missing');
  const [count, setCount] = useState<number | null>(null);
  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        setOpen(v);
        setCount(null);
        action.reset();
      }}
    >
      <Button variant="secondary" onClick={() => setOpen(true)}>
        <Link2 className="size-4" aria-hidden="true" />
        Einladungslinks
      </Button>
      <DialogContent
        title="Einladungslinks exportieren"
        description="Erzeugt persönliche Links und lädt sie als CSV herunter. Gespeichert wird nur eine Prüfsumme – ein späterer Export erzeugt daher neue Links."
      >
        <form
          className="grid gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            const r = await action.run(() => exportLinks({ data: { eventId, scope } }));
            if (r) {
              setCount(r.count);
              if (r.count > 0) downloadText(r.filename, r.csv);
            }
          }}
        >
          <fieldset className="grid gap-2">
            <legend className="mb-1 text-sm font-semibold">Für wen?</legend>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="radio"
                name="scope"
                className="mt-1 accent-[var(--fk-forest)]"
                checked={scope === 'missing'}
                onChange={() => setScope('missing')}
              />
              <span>Alle ohne gültigen Link</span>
            </label>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="radio"
                name="scope"
                className="mt-1 accent-[var(--fk-forest)]"
                checked={scope === 'all'}
                onChange={() => setScope('all')}
              />
              <span>
                Alle – <strong>bisherige Links werden ungültig</strong>
              </span>
            </label>
          </fieldset>
          {action.error ? <Notice tone="danger">{action.error}</Notice> : null}
          {count !== null ? (
            <Notice tone="ok">
              {count === 0
                ? 'Alle haben bereits einen gültigen Link.'
                : `${count} Links exportiert.`}
            </Notice>
          ) : null}
          <div className="flex justify-end">
            <Button
              type="submit"
              busy={action.busy}
              variant={scope === 'all' ? 'danger-solid' : 'primary'}
            >
              <Download className="size-4" aria-hidden="true" />
              Links erzeugen und herunterladen
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function CsvImport({
  eventId,
  schoolCodes,
  collectNames,
}: {
  eventId: string;
  schoolCodes: ReadonlyArray<string>;
  collectNames: boolean;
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
          Spalten: <code>{collectNames ? 'schule,referenz[,name]' : 'schule,referenz'}</code>.
          Schulkürzel: {schoolCodes.join(', ') || '–'}. Leere Referenzen werden erzeugt. Fehlerhafte
          Dateien werden komplett abgelehnt – es wird nichts teilweise gespeichert.
        </>
      }
      actions={
        <Button
          variant="secondary"
          onClick={() => downloadText('vorlage-teilnehmende.csv', rosterTemplate(collectNames))}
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
