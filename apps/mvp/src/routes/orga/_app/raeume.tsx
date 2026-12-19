import { createFileRoute } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { EntityEditor } from '../../../components/entity-editor';
import { structureEditable } from '../../../domain/phases';
import { deleteEntity, getStructure, saveRoom } from '../../../functions/orga.functions';
import { must } from '../../../lib/actions';
import { LOCKED } from './veranstaltung';

export const Route = createFileRoute('/orga/_app/raeume')({
  head: () => ({ meta: [{ title: 'Räume · ForumKit Orga' }] }),
  loader: async () => must(await getStructure(), '/orga/anmelden'),
  component: Rooms,
});

function Rooms() {
  const s = Route.useLoaderData();
  const save = useServerFn(saveRoom);
  const del = useServerFn(deleteEntity);
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">Räume</h1>
      <EntityEditor
        title="Räume und Kapazitäten"
        description="Die Kapazität eines Raums begrenzt die Plätze jeder Sitzung darin."
        rows={s.rooms}
        rowLabel={(r) => r.name}
        addLabel="Raum hinzufügen"
        editable={structureEditable(s.event.phase)}
        lockedReason={LOCKED}
        columns={[
          { header: 'Kürzel', cell: (r) => r.code },
          { header: 'Name', cell: (r) => r.name },
          { header: 'Kapazität', cell: (r) => r.capacity, numeric: true },
          {
            header: 'Sitzungen',
            cell: (r) => s.sessions.filter((x) => x.roomId === r.id).length,
            numeric: true,
          },
        ]}
        fields={[
          { name: 'code', label: 'Kürzel', hint: 'A–Z, 0–9 und -', maxLength: 16 },
          { name: 'name', label: 'Name', maxLength: 80 },
          { name: 'capacity', label: 'Kapazität (Personen)', type: 'number' },
        ]}
        toValues={(r) => ({
          code: r?.code ?? '',
          name: r?.name ?? '',
          capacity: r ? String(r.capacity) : '',
        })}
        onSave={(id, v) =>
          save({
            data: {
              eventId: s.event.id,
              id,
              code: v['code']?.toUpperCase() ?? '',
              name: v['name'] ?? '',
              capacity: Number(v['capacity']),
            },
          })
        }
        onDelete={(r) => del({ data: { eventId: s.event.id, id: r.id, entity: 'room' } })}
      />
    </div>
  );
}
