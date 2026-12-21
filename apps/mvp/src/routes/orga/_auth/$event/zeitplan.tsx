import { createFileRoute } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { EntityEditor } from '../../../../components/entity-editor';
import { PageHeader, Panel } from '../../../../components/ui';
import { structureEditable } from '../../../../domain/phases';
import { formatTime, localParts } from '../../../../domain/time';
import {
  deleteEntity,
  getStructure,
  saveSession,
  saveSlot,
} from '../../../../functions/orga.functions';
import { must } from '../../../../lib/actions';
import { LOCKED } from './einstellungen';

export const Route = createFileRoute('/orga/_auth/$event/zeitplan')({
  loader: async ({ context }) =>
    must(await getStructure({ data: { eventId: context.event.id } }), '/orga/anmelden'),
  component: Schedule,
});

function Schedule() {
  const s = Route.useLoaderData();
  const tz = s.event.timeZone;
  const saveS = useServerFn(saveSlot);
  const saveX = useServerFn(saveSession);
  const del = useServerFn(deleteEntity);
  const editable = structureEditable(s.event.phase) && !s.event.archived;
  const slotLabel = (id: string) => {
    const slot = s.slots.find((x) => x.id === id);
    return slot
      ? `${slot.label} · ${formatTime(slot.startsAt, tz)}–${formatTime(slot.endsAt, tz)}`
      : '?';
  };
  const participants = s.schools.reduce((sum, x) => sum + x.participantCount, 0);
  const sessionRows = s.sessions.map((x) => ({
    ...x,
    topic: s.topics.find((t) => t.id === x.topicId)?.title ?? '?',
    room: s.rooms.find((r) => r.id === x.roomId),
  }));
  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Zeitplan"
        description="Zeitfenster und Gesprächsrunden. In Runden ohne Gespräch besuchen Teilnehmende den Politischen Markt."
      />
      <EntityEditor
        title="Zeitfenster"
        description={`Uhrzeiten in der Zeitzone ${tz}.`}
        rows={s.slots}
        rowLabel={(r) => r.label}
        addLabel="Zeitfenster hinzufügen"
        editable={editable}
        lockedReason={s.event.archived ? undefined : LOCKED}
        columns={[
          { header: 'Bezeichnung', cell: (r) => <span className="font-medium">{r.label}</span> },
          { header: 'Kürzel', cell: (r) => r.code, secondary: true },
          {
            header: 'Zeit',
            cell: (r) => `${formatTime(r.startsAt, tz)}–${formatTime(r.endsAt, tz)}`,
          },
        ]}
        fields={[
          { name: 'label', label: 'Bezeichnung', maxLength: 80 },
          { name: 'code', label: 'Kürzel', maxLength: 16, narrow: true },
          { name: 'date', label: 'Datum', type: 'date' },
          { name: 'start', label: 'Beginn', type: 'time' },
          { name: 'end', label: 'Ende', type: 'time' },
        ]}
        toValues={(r) => ({
          code: r?.code ?? '',
          label: r?.label ?? '',
          date: r ? localParts(r.startsAt, tz).date : s.event.startsOn,
          start: r ? localParts(r.startsAt, tz).time : '',
          end: r ? localParts(r.endsAt, tz).time : '',
        })}
        onSave={(id, v) =>
          saveS({
            data: {
              eventId: s.event.id,
              id,
              code: v['code']?.toUpperCase() ?? '',
              label: v['label'] ?? '',
              date: v['date'] ?? '',
              start: v['start'] ?? '',
              end: v['end'] ?? '',
            },
          })
        }
        onDelete={(r) => del({ data: { eventId: s.event.id, id: r.id, entity: 'slot' } })}
      />
      <Panel
        title="Raumkapazität je Zeitfenster"
        description={`Jede Person hat ${s.event.assignmentCount} Gespräche; in den übrigen Runden besucht sie den Markt. Der Plan wird nach der Wunschabgabe unter „Zuteilung“ berechnet.`}
      >
        <div className="overflow-x-auto">
          <table className="fk-table">
            <thead>
              <tr>
                <th scope="col">Zeitfenster</th>
                <th scope="col" className="num">
                  Verfügbare Räume
                </th>
                <th scope="col" className="num">
                  Plätze
                </th>
                <th scope="col" className="num">
                  Teilnehmende
                </th>
              </tr>
            </thead>
            <tbody>
              {s.slots.map((slot) => {
                const rooms = s.rooms.filter((r) => !r.unavailableSlotIds.includes(slot.id));
                return (
                  <tr key={slot.id}>
                    <td>{slotLabel(slot.id)}</td>
                    <td className="num">{rooms.length}</td>
                    <td className="num">{rooms.reduce((a, x) => a + x.capacity, 0)}</td>
                    <td className="num">{participants}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Panel>
      <EntityEditor
        title="Feste Vorgaben (optional)"
        description="Nur nötig, wenn ein Thema zwingend in einem bestimmten Raum und Zeitfenster stattfinden muss (z. B. Gast nur vormittags). Alles andere plant die Zuteilung nach der Wunschabgabe."
        rows={sessionRows}
        rowLabel={(r) => `${r.topic} in ${r.room?.name ?? '?'}`}
        addLabel="Vorgabe hinzufügen"
        empty="Keine festen Vorgaben – der Plan entsteht vollständig nach der Wunschabgabe."
        editable={editable}
        lockedReason={s.event.archived ? undefined : LOCKED}
        columns={[
          { header: 'Zeitfenster', cell: (r) => slotLabel(r.slotId) },
          { header: 'Thema', cell: (r) => r.topic },
          { header: 'Raum', cell: (r) => r.room?.name ?? '?' },
          {
            header: 'Plätze',
            cell: (r) => `${r.capacity} / ${r.room?.capacity ?? '?'}`,
            numeric: true,
          },
        ]}
        fields={[
          {
            name: 'slotId',
            label: 'Zeitfenster',
            type: 'select',
            options: s.slots.map((x) => ({ value: x.id, label: slotLabel(x.id) })),
          },
          {
            name: 'topicId',
            label: 'Thema',
            type: 'select',
            options: s.topics.map((t) => ({ value: t.id, label: t.title })),
          },
          {
            name: 'roomId',
            label: 'Raum',
            type: 'select',
            options: s.rooms.map((r) => ({ value: r.id, label: `${r.name} (max. ${r.capacity})` })),
          },
          { name: 'capacity', label: 'Plätze', type: 'number' },
        ]}
        toValues={(r) => ({
          slotId: r?.slotId ?? s.slots[0]?.id ?? '',
          topicId: r?.topicId ?? s.topics[0]?.id ?? '',
          roomId: r?.roomId ?? s.rooms[0]?.id ?? '',
          capacity: r ? String(r.capacity) : '',
        })}
        onSave={(id, v) =>
          saveX({
            data: {
              eventId: s.event.id,
              id,
              slotId: v['slotId'] ?? '',
              topicId: v['topicId'] ?? '',
              roomId: v['roomId'] ?? '',
              capacity: Number(v['capacity']),
            },
          })
        }
        onDelete={(r) => del({ data: { eventId: s.event.id, id: r.id, entity: 'session' } })}
      />
    </div>
  );
}
