import { createFileRoute } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { EntityEditor } from '../../../components/entity-editor';
import { Panel } from '../../../components/ui';
import { structureEditable } from '../../../domain/phases';
import { formatTime, localParts } from '../../../domain/time';
import {
  deleteEntity,
  getStructure,
  saveSession,
  saveSlot,
} from '../../../functions/orga.functions';
import { must } from '../../../lib/actions';
import { LOCKED } from './veranstaltung';

export const Route = createFileRoute('/orga/_app/zeitplan')({
  head: () => ({ meta: [{ title: 'Zeitplan · ForumKit Orga' }] }),
  loader: async () => must(await getStructure(), '/orga/anmelden'),
  component: Schedule,
});

function Schedule() {
  const s = Route.useLoaderData();
  const tz = s.event.timeZone;
  const saveS = useServerFn(saveSlot);
  const saveX = useServerFn(saveSession);
  const del = useServerFn(deleteEntity);
  const editable = structureEditable(s.event.phase);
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
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">Zeitplan</h1>
      <EntityEditor
        title="Zeitfenster"
        description={`Uhrzeiten in der Zeitzone ${tz}.`}
        rows={s.slots}
        rowLabel={(r) => r.label}
        addLabel="Zeitfenster hinzufügen"
        editable={editable}
        lockedReason={LOCKED}
        columns={[
          { header: 'Kürzel', cell: (r) => r.code },
          { header: 'Bezeichnung', cell: (r) => r.label },
          {
            header: 'Zeit',
            cell: (r) => `${formatTime(r.startsAt, tz)}–${formatTime(r.endsAt, tz)}`,
          },
        ]}
        fields={[
          { name: 'code', label: 'Kürzel', maxLength: 16 },
          { name: 'label', label: 'Bezeichnung', maxLength: 80 },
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
        title="Plätze je Zeitfenster"
        description="Teilnehmende ohne Marktbesuch im Zeitfenster brauchen dort einen Platz, wenn sie alle übrigen Zeitfenster belegen müssen."
      >
        <div className="overflow-x-auto">
          <table className="fk-table">
            <thead>
              <tr>
                <th scope="col">Zeitfenster</th>
                <th scope="col" className="num">
                  Sitzungen
                </th>
                <th scope="col" className="num">
                  Plätze
                </th>
                <th scope="col" className="num">
                  Verfügbare Teilnehmende
                </th>
              </tr>
            </thead>
            <tbody>
              {s.slots.map((slot) => {
                const inSlot = s.sessions.filter((x) => x.slotId === slot.id);
                const atMarket = s.schools
                  .filter((x) => x.marketSlotId === slot.id)
                  .reduce((a, x) => a + x.participantCount, 0);
                return (
                  <tr key={slot.id}>
                    <td>{slotLabel(slot.id)}</td>
                    <td className="num">{inSlot.length}</td>
                    <td className="num">{inSlot.reduce((a, x) => a + x.capacity, 0)}</td>
                    <td className="num">{participants - atMarket}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Panel>
      <EntityEditor
        title="Sitzungen"
        description="Eine Sitzung verbindet Thema, Raum und Zeitfenster. Ein Raum kann zur selben Zeit nur einmal belegt werden; die Plätze dürfen die Raumkapazität nicht überschreiten."
        rows={sessionRows}
        rowLabel={(r) => `${r.topic} in ${r.room?.name ?? '?'}`}
        addLabel="Sitzung hinzufügen"
        editable={editable}
        lockedReason={LOCKED}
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
