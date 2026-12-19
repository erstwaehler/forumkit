import { createFileRoute, Link } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { useState } from 'react';
import { fmtPct, RatioCell } from '../../../../components/charts';
import { ConfirmDialog } from '../../../../components/overlay';
import { PhaseButtons } from '../../../../components/phase';
import { Button, Field, Input, Notice, PageHeader, Panel, Stat } from '../../../../components/ui';
import { formatDateTime } from '../../../../domain/time';
import {
  admitManually,
  getAdmission,
  grantReentry,
  lookupAdmission,
  revokeTicket,
} from '../../../../functions/orga.functions';
import { must, useAction } from '../../../../lib/actions';
import { ScanResultCard } from '../../../scan';

export const Route = createFileRoute('/orga/_auth/$event/einlass')({
  loader: async ({ context }) =>
    must(await getAdmission({ data: { eventId: context.event.id } }), '/orga/anmelden'),
  component: Admission,
});

type Lookup = Extract<Awaited<ReturnType<typeof lookupAdmission>>, { ok: true }>['data'];
type ManualResult = import('../../../../server/services/admission.server').ScanResult;

function Admission() {
  const { event, admission } = Route.useLoaderData();
  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Einlass"
        description={
          <>
            Scanner-Geräte und Info-Point erhalten ihren Zugang unter{' '}
            <Link
              to="/orga/$event/zugaenge"
              params={{ event: event.slug }}
              className="font-semibold text-forest underline"
            >
              Zugänge
            </Link>
            .
          </>
        }
        actions={
          !event.archived &&
          (event.phase === 'allocation_published' || event.phase === 'admission') ? (
            <PhaseButtons eventId={event.id} phase={event.phase} version={event.version} />
          ) : null
        }
      />
      <dl className="grid grid-cols-2 gap-3 md:grid-cols-3">
        <Stat
          label="Eingelassen"
          value={admission.admitted}
          detail={`von ${admission.participants} (${fmtPct(admission.admitted, admission.participants)})`}
        />
        <Stat label="Wiedereinlässe" value={admission.reentries} />
        <Stat label="Offene Freigaben" value={admission.openGrants} detail="für Wiedereinlass" />
      </dl>
      <Panel title="Einlass je Schule">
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
      {!event.archived ? <ParticipantDesk eventId={event.id} timeZone={event.timeZone} /> : null}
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
    setFound(await action.run(() => lookup({ data: { eventId, ref } }), { invalidate: false }));

  return (
    <Panel
      title="Person nachschlagen (Orga)"
      description="Ersatzweg ohne Handy: Person anhand der Referenz einlassen. Wiedereinlass ist nur nach Freigabe hier möglich."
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
            <ConfirmDialog
              trigger={
                <Button size="sm" variant="danger" disabled={found.ticket !== 'active'}>
                  Pass sperren
                </Button>
              }
              title="Pass sperren?"
              description="Beim nächsten Öffnen erhält die Person einen neuen Pass-Code."
              confirmLabel="Pass sperren"
              busy={action.busy}
              error={action.error}
              onConfirm={async () => {
                const r = await action.run(() => revoke({ data: { eventId, ref: found.ref } }));
                if (r) {
                  setNotice('Pass gesperrt.');
                  await refresh(found.ref);
                }
                return r;
              }}
            />
          </div>
        </div>
      ) : null}
    </Panel>
  );
}
