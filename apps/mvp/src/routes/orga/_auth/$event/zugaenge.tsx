import { createFileRoute } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { Copy, Plus } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { Choice, ConfirmDialog } from '../../../../components/overlay';
import { Badge, Button, Field, Input, Notice, PageHeader, Panel } from '../../../../components/ui';
import { formatDateTime } from '../../../../domain/time';
import {
  getAccessLinks,
  issueStaffLink,
  revokeInvitation,
} from '../../../../functions/orga.functions';
import { must, useAction } from '../../../../lib/actions';

export const Route = createFileRoute('/orga/_auth/$event/zugaenge')({
  loader: async ({ context }) =>
    must(await getAccessLinks({ data: { eventId: context.event.id } }), '/orga/anmelden'),
  component: AccessLinks,
});

const kindLabel = { scanner: 'Einlass-Scanner', infopoint: 'Info-Point' } as const;

function AccessLinks() {
  const { event, invites } = Route.useLoaderData();
  const issue = useServerFn(issueStaffLink);
  const revoke = useServerFn(revokeInvitation);
  const action = useAction();
  const [kind, setKind] = useState<'scanner' | 'infopoint'>('scanner');
  const [issued, setIssued] = useState<{ label: string; link: string } | null>(null);
  const [copied, setCopied] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setCopied(false);
    const label = String(new FormData(e.currentTarget).get('label') ?? '');
    const r = await action.run(() => issue({ data: { eventId: event.id, kind, label } }));
    if (r) setIssued(r);
  }

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Zugänge"
        description="Links für Helfende ohne Konto. Der Einlass-Scanner sieht nur den Einlassstatus; der Info-Point sieht Zeitplan, Raum und Pass-Status einzelner Personen – nie ihre Wünsche."
      />
      {!event.archived ? (
        <Panel title="Neuen Zugang erzeugen">
          <form onSubmit={submit} className="grid gap-3 sm:grid-cols-[14rem_1fr_auto] sm:items-end">
            <Field label="Rolle">
              {(p) => (
                <Choice
                  {...p}
                  value={kind}
                  onValueChange={(v) => setKind(v === 'infopoint' ? 'infopoint' : 'scanner')}
                  options={[
                    { value: 'scanner', label: kindLabel.scanner },
                    { value: 'infopoint', label: kindLabel.infopoint },
                  ]}
                />
              )}
            </Field>
            <Field label="Bezeichnung (Gerät oder Ort)">
              {(p) => (
                <Input
                  {...p}
                  name="label"
                  defaultValue={kind === 'scanner' ? 'Eingang Nord' : 'Info-Point Foyer'}
                  key={kind}
                  maxLength={80}
                />
              )}
            </Field>
            <Button type="submit" busy={action.busy}>
              <Plus className="size-4" aria-hidden="true" />
              Link erzeugen
            </Button>
          </form>
          <div className="mt-3 flex flex-col gap-3" aria-live="polite">
            {action.error ? <Notice tone="danger">{action.error}</Notice> : null}
            {issued ? (
              <div className="rounded-md border border-alert/40 bg-alert-wash p-4">
                <p className="font-semibold">
                  Link für „{issued.label}“ (wird nur jetzt angezeigt)
                </p>
                <p className="mt-2 break-all font-mono text-sm" data-testid="staff-link">
                  {issued.link}
                </p>
                <Button
                  size="sm"
                  className="mt-3"
                  onClick={() =>
                    void navigator.clipboard?.writeText(issued.link).then(() => setCopied(true))
                  }
                >
                  <Copy className="size-4" aria-hidden="true" />
                  {copied ? 'Kopiert' : 'Kopieren'}
                </Button>
              </div>
            ) : null}
          </div>
        </Panel>
      ) : null}
      <Panel title="Bestehende Zugänge">
        {invites.length === 0 ? (
          <p className="text-sm text-muted">Noch keine Zugänge.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="fk-table">
              <thead>
                <tr>
                  <th scope="col">Bezeichnung</th>
                  <th scope="col">Rolle</th>
                  <th scope="col" className="hidden sm:table-cell">
                    Gültig bis
                  </th>
                  <th scope="col">Status</th>
                  <th scope="col">
                    <span className="sr-only">Aktionen</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {invites.map((s) => (
                  <tr key={s.id}>
                    <td>{s.label}</td>
                    <td>{kindLabel[s.kind]}</td>
                    <td className="hidden sm:table-cell">
                      {formatDateTime(s.expiresAt, event.timeZone)}
                    </td>
                    <td>
                      {s.revoked ? (
                        <Badge tone="danger">gesperrt</Badge>
                      ) : (
                        <Badge tone="ok">{s.activeSessions} Geräte</Badge>
                      )}
                    </td>
                    <td className="text-right">
                      {s.revoked || event.archived ? null : (
                        <ConfirmDialog
                          trigger={
                            <Button size="sm" variant="ghost" className="text-danger">
                              Sperren
                            </Button>
                          }
                          title={`„${s.label}“ sperren?`}
                          description="Der Link funktioniert nicht mehr; angemeldete Geräte werden abgemeldet."
                          confirmLabel="Sperren"
                          busy={action.busy}
                          error={action.error}
                          onConfirm={() =>
                            action.run(() =>
                              revoke({ data: { eventId: event.id, invitationId: s.id } }),
                            )
                          }
                        />
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}
