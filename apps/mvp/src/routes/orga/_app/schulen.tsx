import { createFileRoute } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { EntityEditor } from '../../../components/entity-editor';
import { structureEditable } from '../../../domain/phases';
import { formatTime } from '../../../domain/time';
import { deleteEntity, getStructure, saveSchool } from '../../../functions/orga.functions';
import { must } from '../../../lib/actions';
import { LOCKED } from './veranstaltung';

export const Route = createFileRoute('/orga/_app/schulen')({
  head: () => ({ meta: [{ title: 'Schulen · ForumKit Orga' }] }),
  loader: async () => must(await getStructure(), '/orga/anmelden'),
  component: Schools,
});

function Schools() {
  const s = Route.useLoaderData();
  const save = useServerFn(saveSchool);
  const del = useServerFn(deleteEntity);
  const slotName = (id: string | null) => {
    const slot = s.slots.find((x) => x.id === id);
    return slot ? `${slot.label} (${formatTime(slot.startsAt, s.event.timeZone)})` : '–';
  };
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">Schulen</h1>
      <EntityEditor
        title="Teilnehmende Schulen"
        description={`Jede Schule besucht den „${s.event.marketName}“ in einem Zeitfenster; dort finden dann keine Gesprächsrunden für sie statt.`}
        rows={s.schools}
        rowLabel={(r) => r.name}
        addLabel="Schule hinzufügen"
        editable={structureEditable(s.event.phase)}
        lockedReason={LOCKED}
        columns={[
          { header: 'Kürzel', cell: (r) => r.code },
          { header: 'Name', cell: (r) => r.name },
          { header: s.event.marketName, cell: (r) => slotName(r.marketSlotId) },
          { header: 'Teilnehmende', cell: (r) => r.participantCount, numeric: true },
        ]}
        fields={[
          { name: 'code', label: 'Kürzel', hint: 'A–Z, 0–9 und -, max. 16 Zeichen', maxLength: 16 },
          { name: 'name', label: 'Name', maxLength: 120 },
          {
            name: 'marketSlotId',
            label: `Zeitfenster ${s.event.marketName}`,
            type: 'select',
            options: [
              { value: '', label: 'Kein Marktbesuch' },
              ...s.slots.map((x) => ({ value: x.id, label: slotName(x.id) })),
            ],
          },
        ]}
        toValues={(r) => ({
          code: r?.code ?? '',
          name: r?.name ?? '',
          marketSlotId: r?.marketSlotId ?? '',
        })}
        onSave={(id, v) =>
          save({
            data: {
              eventId: s.event.id,
              id,
              code: v['code']?.toUpperCase() ?? '',
              name: v['name'] ?? '',
              marketSlotId: v['marketSlotId'] || null,
            },
          })
        }
        onDelete={(r) => del({ data: { eventId: s.event.id, id: r.id, entity: 'school' } })}
      />
    </div>
  );
}
