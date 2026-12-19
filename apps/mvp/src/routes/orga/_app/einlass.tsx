import { createFileRoute } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { type FormEvent, useState } from 'react';
import { fmtPct, RatioCell } from '../../../components/charts';
import { PhaseControls } from '../../../components/phase';
import { Badge, Button, Field, Input, Notice, Panel, Stat } from '../../../components/ui';
import { groupCode } from '../../../domain/codes';
import { formatDateTime } from '../../../domain/time';
import {
  admitManually,
  getAdmission,
  grantReentry,
  issueScannerInvite,
  lookupAdmission,
  revokeInvitation,
  revokeTicket,
} from '../../../functions/orga.functions';
import { must, useAction } from '../../../lib/actions';
import { ScanResultCard } from '../../scan';

export const Route = createFileRoute('/orga/_app/einlass')({
  head: () => ({ meta: [{ title: 'Einlass · ForumKit Orga' }] }),
  loader: async () => must(await getAdmission(), '/orga/anmelden'),
  component: Admission,
});

type Lookup = Extract<Awaited<ReturnType<typeof lookupAdmission>>, { ok: true }>['data'];
type ManualResult = import('../../../server/services/admission.server').ScanResult;

function Admission() {
  const { event, admission, scanners, scanUrl } = Route.useLoaderData();
  const issue = useServerFn(issueScannerInvite);
  const revoke = useServerFn(revokeInvitation);
  const action = useAction();
  const [newCode, setNewCode] = useState<string | null>(null);

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">Einlass</h1>
      <Panel title="Phase">
        <PhaseControls eventId={event.id} phase={event.phase} version={event.version} />
      </Panel>
      <dl className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat
          label="Eingelassen"
          value={admission.admitted}
          detail={`von ${admission.participants} (${fmtPct(admission.admitted, admission.participants)})`}
        />
        <Stat label="Wiedereinlässe" value={admission.reentries} />
        <Stat label="Offene Wiedereinlass-Freigaben" value={admission.openGrants} />
        <Stat
          label="Aktive Scanner-Geräte"
          value={scanners.reduce((a, s) => a + (s.revoked ? 0 : s.activeSessions), 0)}
        />
      </dl>
      <Panel title="Einlass nach Schule">
        <div className="overflow-x-auto">
          <table className="fk-table">
            <thead>
              <tr>
                <th scope="col">Schule</th>
                <th scope="col">Eingelassen</th>
              </tr>
            </thead>
            <tbody>
              {admission.bySchool.map((s) => (
                <tr key={s.code}>
                  <td>{s.code}</td>
                  <td>
                    <RatioCell count={s.admitted} of={s.participants} label={`Einlass ${s.code}`} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
      <Panel
        title="Scanner-Zugänge"
        description={`Scanner-Geräte öffnen ${scanUrl} und geben den Code ein. Sie sehen nur Einlassstatus, Anzeigename und ersten Raum – keine Wünsche und keine Listen.`}
      >
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={async (e: FormEvent<HTMLFormElement>) => {
            e.preventDefault();
            const label = String(new FormData(e.currentTarget).get('label') ?? '');
            const r = await action.run(() => issue({ data: { eventId: event.id, label } }));
            if (r) setNewCode(r.code);
          }}
        >
          <Field label="Bezeichnung des Geräts / Eingangs">
            {(p) => (
              <Input
                {...p}
                name="label"
                defaultValue="Eingang Nord"
                maxLength={80}
                className="w-64"
              />
            )}
          </Field>
          <Button type="submit" busy={action.busy}>
            Scanner-Code erzeugen
          </Button>
        </form>
        <div className="mt-3 flex flex-col gap-3" aria-live="polite">
          {action.error ? <Notice tone="danger">{action.error}</Notice> : null}
          {newCode ? (
            <Notice tone="warn" title="Scanner-Code (wird nur jetzt angezeigt)">
              <span className="font-mono text-base" data-testid="scanner-code">
                {groupCode(newCode)}
              </span>
            </Notice>
          ) : null}
        </div>
        {scanners.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="fk-table mt-4">
              <thead>
                <tr>
                  <th scope="col">Bezeichnung</th>
                  <th scope="col">Code-Ende</th>
                  <th scope="col">Gültig bis</th>
                  <th scope="col">Status</th>
                  <th scope="col">
                    <span className="sr-only">Aktionen</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {scanners.map((s) => (
                  <tr key={s.id}>
                    <td>{s.label}</td>
                    <td className="font-mono text-xs">…{s.hint}</td>
                    <td>{formatDateTime(s.expiresAt, event.timeZone)}</td>
                    <td>
                      {s.revoked ? (
                        <Badge tone="danger">widerrufen</Badge>
                      ) : (
                        <Badge tone="ok">{s.activeSessions} aktiv</Badge>
                      )}
                    </td>
                    <td className="text-right">
                      {s.revoked ? null : (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="text-danger"
                          onClick={() => {
                            if (
                              window.confirm(
                                `Scanner „${s.label}“ widerrufen? Angemeldete Geräte werden abgemeldet.`,
                              )
                            ) {
                              void action.run(() =>
                                revoke({ data: { eventId: event.id, invitationId: s.id } }),
                              );
                            }
                          }}
                        >
                          Widerrufen
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </Panel>
      <ParticipantDesk eventId={event.id} timeZone={event.timeZone} />
    </div>
  );
}

function ParticipantDesk({ eventId, timeZone }: { eventId: string; timeZone: string }) {
  const lookup = useServerFn(lookupAdmission);
  const reentry = useServerFn(grantReentry);
  const revoke = useServerFn(revokeTicket);
  const admit = useServerFn(admitManually);
  const action = useAction();
  const [found, setFound] = useState<Lookup | null>(null);
  const [manual, setManual] = useState<ManualResult | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = async (ref: string) =>
    setFound(await action.run(() => lookup({ data: { ref } }), { invalidate: false }));

  return (
    <Panel
      title="Infopunkt: Person nachschlagen"
      description="Manueller Ersatzweg, z. B. wenn kein Handy vorhanden ist: Person anhand der Referenz einlassen. Wiedereinlass ist nur nach ausdrücklicher Freigabe hier möglich."
    >
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={async (e) => {
          e.preventDefault();
          setManual(null);
          setNotice(null);
          await refresh(String(new FormData(e.currentTarget).get('ref') ?? '').trim());
        }}
      >
        <Field label="Referenz">
          {(p) => <Input {...p} name="ref" className="w-56 font-mono" maxLength={40} />}
        </Field>
        <Button type="submit" variant="secondary" busy={action.busy}>
          Suchen
        </Button>
      </form>
      <div className="mt-3 flex flex-col gap-3" aria-live="polite">
        {action.error ? <Notice tone="danger">{action.error}</Notice> : null}
        {notice ? <Notice tone="ok">{notice}</Notice> : null}
        {manual ? <ScanResultCard result={manual} timeZone={timeZone} /> : null}
      </div>
      {found ? (
        <div className="mt-4 rounded border border-rule p-3">
          <p className="font-medium">
            {found.label} ({found.ref}, {found.schoolCode})
          </p>
          <p className="mt-1 text-sm">
            Pass:{' '}
            {found.ticket === 'active'
              ? 'aktiv'
              : found.ticket === 'revoked'
                ? 'widerrufen'
                : 'noch nicht abgerufen'}{' '}
            ·{' '}
            {found.admissions.length === 0
              ? 'noch nicht eingelassen'
              : found.admissions
                  .map(
                    (a) =>
                      `${a.kind === 'entry' ? 'Einlass' : 'Wiedereinlass'} ${formatDateTime(a.at, timeZone)} (${a.method === 'qr' ? 'QR' : 'manuell'})`,
                  )
                  .join(', ')}
            {found.openGrant ? ' · Wiedereinlass freigegeben' : ''}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              size="sm"
              onClick={async () => {
                const r = await action.run(() => admit({ data: { eventId, ref: found.ref } }));
                if (r && r !== true) {
                  setManual(r);
                  await refresh(found.ref);
                }
              }}
            >
              Manuell einlassen
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={found.admissions.length === 0 || found.openGrant}
              onClick={async () => {
                const r = await action.run(() => reentry({ data: { eventId, ref: found.ref } }));
                if (r) {
                  setNotice('Ein Wiedereinlass wurde freigegeben.');
                  await refresh(found.ref);
                }
              }}
            >
              Wiedereinlass freigeben
            </Button>
            <Button
              size="sm"
              variant="danger"
              disabled={found.ticket !== 'active'}
              onClick={async () => {
                if (
                  !window.confirm(
                    'Pass widerrufen? Beim nächsten Öffnen erhält die Person einen neuen Code.',
                  )
                )
                  return;
                const r = await action.run(() => revoke({ data: { eventId, ref: found.ref } }));
                if (r) {
                  setNotice('Pass widerrufen.');
                  await refresh(found.ref);
                }
              }}
            >
              Pass widerrufen
            </Button>
          </div>
        </div>
      ) : null}
    </Panel>
  );
}
