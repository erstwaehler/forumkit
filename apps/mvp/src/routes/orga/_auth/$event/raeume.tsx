import { createFileRoute } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { EntityEditor } from '../../../../components/entity-editor';
import { PageHeader } from '../../../../components/ui';
import { structureEditable } from '../../../../domain/phases';
import { deleteEntity, getStructure, saveRoom } from '../../../../functions/orga.functions';
import { must } from '../../../../lib/actions';
import { LOCKED } from './einstellungen';

export const Route = createFileRoute('/orga/_auth/$event/raeume')({
  loader: async ({ context }) =>
    must(await getStructure({ data: { eventId: context.event.id } }), '/orga/anmelden'),
  component: Rooms,
});

function Rooms() {
  const s = Route.useLoaderData();
  const save = useServerFn(saveRoom);
  const del = useServerFn(deleteEntity);
  return (
    <div className="flex flex-col gap-5">
      <PageHeader title="Räume" />
      <EntityEditor
        title="Räume und Kapazitäten"
        description="Die Kapazität eines Raums begrenzt die Plätze jeder Sitzung darin."
        rows={s.rooms}
        rowLabel={(r) => r.name}
        addLabel="Raum hinzufügen"
        editable={structureEditable(s.event.phase) && !s.event.archived}
        lockedReason={s.event.archived ? undefined : LOCKED}
        columns={[
          { header: 'Name', cell: (r) => <span className="font-medium">{r.name}</span> },
          { header: 'Kürzel', cell: (r) => r.code, secondary: true },
          { header: 'Kapazität', cell: (r) => r.capacity, numeric: true },
          {
            header: 'Runden',
            cell: (r) => s.sessions.filter((x) => x.roomId === r.id).length,
            numeric: true,
          },
        ]}
        fields={[
          { name: 'name', label: 'Name', maxLength: 80 },
          { name: 'code', label: 'Kürzel', hint: 'A–Z, 0–9, -', maxLength: 16, narrow: true },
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
