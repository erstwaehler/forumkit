import { createFileRoute } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { EntityEditor } from '../../../../components/entity-editor';
import { PageHeader } from '../../../../components/ui';
import { structureEditable } from '../../../../domain/phases';
import { deleteEntity, getStructure, saveTopic } from '../../../../functions/orga.functions';
import { must } from '../../../../lib/actions';
import { LOCKED } from './einstellungen';

export const Route = createFileRoute('/orga/_auth/$event/themen')({
  loader: async ({ context }) =>
    must(await getStructure({ data: { eventId: context.event.id } }), '/orga/anmelden'),
  component: Topics,
});

function Topics() {
  const s = Route.useLoaderData();
  const save = useServerFn(saveTopic);
  const del = useServerFn(deleteEntity);
  return (
    <div className="flex flex-col gap-5">
      <PageHeader title="Themen" />
      <EntityEditor
        title="Themen der Gesprächsrunden"
        description="Formuliere Themen neutral und überparteilich. Themen mit abgegebenen Wünschen können nicht gelöscht werden."
        rows={s.topics}
        rowLabel={(r) => r.title}
        addLabel="Thema hinzufügen"
        editable={structureEditable(s.event.phase) && !s.event.archived}
        lockedReason={s.event.archived ? undefined : LOCKED}
        columns={[
          {
            header: 'Thema',
            cell: (r) => (
              <span className="block">
                <span className="font-medium">{r.title}</span>
                <span className="block text-muted">{r.description}</span>
              </span>
            ),
          },
          { header: 'Kürzel', cell: (r) => r.code, secondary: true },
          {
            header: 'Max. ×',
            cell: (r) => r.maxOfferings,
            numeric: true,
          },
        ]}
        fields={[
          { name: 'title', label: 'Titel', maxLength: 120 },
          { name: 'code', label: 'Kürzel', hint: 'A–Z, 0–9, -', maxLength: 16, narrow: true },
          {
            name: 'maxOfferings',
            label: 'Höchstens angeboten',
            type: 'number',
            hint: '1 = einmal; mehr nur bei großer Nachfrage',
          },
          {
            name: 'description',
            label: 'Kurzbeschreibung für Teilnehmende',
            type: 'textarea',
            maxLength: 600,
          },
        ]}
        toValues={(r) => ({
          code: r?.code ?? '',
          title: r?.title ?? '',
          description: r?.description ?? '',
          maxOfferings: r ? String(r.maxOfferings) : '1',
        })}
        onSave={(id, v) =>
          save({
            data: {
              eventId: s.event.id,
              id,
              code: v['code']?.toUpperCase() ?? '',
              title: v['title'] ?? '',
              description: v['description'] ?? '',
              maxOfferings: Math.max(1, Math.min(10, Number(v['maxOfferings']) || 1)),
            },
          })
        }
        onDelete={(r) => del({ data: { eventId: s.event.id, id: r.id, entity: 'topic' } })}
      />
    </div>
  );
}
