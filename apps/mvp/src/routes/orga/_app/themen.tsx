import { createFileRoute } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { EntityEditor } from '../../../components/entity-editor';
import { structureEditable } from '../../../domain/phases';
import { deleteEntity, getStructure, saveTopic } from '../../../functions/orga.functions';
import { must } from '../../../lib/actions';
import { LOCKED } from './veranstaltung';

export const Route = createFileRoute('/orga/_app/themen')({
  head: () => ({ meta: [{ title: 'Themen · ForumKit Orga' }] }),
  loader: async () => must(await getStructure(), '/orga/anmelden'),
  component: Topics,
});

function Topics() {
  const s = Route.useLoaderData();
  const save = useServerFn(saveTopic);
  const del = useServerFn(deleteEntity);
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">Themen</h1>
      <EntityEditor
        title="Themen der Gesprächsrunden"
        description="Formuliere Themen neutral und überparteilich. Themen mit abgegebenen Wünschen können nicht gelöscht werden."
        rows={s.topics}
        rowLabel={(r) => r.title}
        addLabel="Thema hinzufügen"
        editable={structureEditable(s.event.phase)}
        lockedReason={LOCKED}
        columns={[
          { header: 'Kürzel', cell: (r) => r.code },
          { header: 'Titel', cell: (r) => <span className="font-medium">{r.title}</span> },
          {
            header: 'Beschreibung',
            cell: (r) => <span className="text-muted">{r.description}</span>,
          },
          {
            header: 'Sitzungen',
            cell: (r) => s.sessions.filter((x) => x.topicId === r.id).length,
            numeric: true,
          },
        ]}
        fields={[
          { name: 'code', label: 'Kürzel', hint: 'A–Z, 0–9 und -', maxLength: 16 },
          { name: 'title', label: 'Titel', maxLength: 120 },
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
        })}
        onSave={(id, v) =>
          save({
            data: {
              eventId: s.event.id,
              id,
              code: v['code']?.toUpperCase() ?? '',
              title: v['title'] ?? '',
              description: v['description'] ?? '',
            },
          })
        }
        onDelete={(r) => del({ data: { eventId: s.event.id, id: r.id, entity: 'topic' } })}
      />
    </div>
  );
}
