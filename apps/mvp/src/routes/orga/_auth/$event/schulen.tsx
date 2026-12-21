import { createFileRoute } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { EntityEditor } from '../../../../components/entity-editor';
import { Badge, PageHeader } from '../../../../components/ui';
import { structureEditable } from '../../../../domain/phases';
import { deleteEntity, getStructure, saveSchool } from '../../../../functions/orga.functions';
import { must } from '../../../../lib/actions';
import { LOCKED } from './einstellungen';

export const Route = createFileRoute('/orga/_auth/$event/schulen')({
  loader: async ({ context }) =>
    must(await getStructure({ data: { eventId: context.event.id } }), '/orga/anmelden'),
  component: Schools,
});

function Schools() {
  const s = Route.useLoaderData();
  const save = useServerFn(saveSchool);
  const del = useServerFn(deleteEntity);
  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Schulen"
        description="Das Kürzel wird aus dem Namen erzeugt (z. B. ATHE) und erscheint in Referenzen und Exporten."
      />
      <EntityEditor
        title={`${s.schools.length} ${s.schools.length === 1 ? 'Schule' : 'Schulen'}`}
        rows={s.schools}
        rowLabel={(r) => r.name}
        addLabel="Schule hinzufügen"
        editable={structureEditable(s.event.phase) && !s.event.archived}
        lockedReason={s.event.archived ? undefined : LOCKED}
        empty="Noch keine Schulen. Lege die teilnehmenden Schulen an, bevor du Teilnehmende importierst."
        columns={[
          {
            header: 'Name',
            cell: (r) => (
              <span className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{r.name}</span>
                <Badge>{r.code}</Badge>
              </span>
            ),
          },
          { header: 'Teilnehmende', cell: (r) => r.participantCount, numeric: true },
          {
            header: 'Rückmeldungen',
            cell: (r) => r.submissionCount,
            numeric: true,
            secondary: true,
          },
        ]}
        fields={[
          { name: 'name', label: 'Name', maxLength: 120, placeholder: 'z. B. Gymnasium Athenaeum' },
          {
            name: 'code',
            label: 'Kürzel',
            hint: 'leer = automatisch',
            maxLength: 16,
            required: false,
            narrow: true,
            placeholder: 'auto',
          },
        ]}
        toValues={(r) => ({ name: r?.name ?? '', code: r?.code ?? '' })}
        onSave={(id, v) =>
          save({
            data: {
              eventId: s.event.id,
              id,
              name: v['name'] ?? '',
              code: (v['code'] ?? '').trim().toUpperCase(),
            },
          })
        }
        onDelete={(r) => del({ data: { eventId: s.event.id, id: r.id, entity: 'school' } })}
      />
    </div>
  );
}
