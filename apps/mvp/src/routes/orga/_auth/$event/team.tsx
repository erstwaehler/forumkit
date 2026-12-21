import { createFileRoute } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { UserPlus } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { ConfirmDialog } from '../../../../components/overlay';
import { Badge, Button, Field, Input, Notice, PageHeader, Panel } from '../../../../components/ui';
import { addMember, getTeam, removeMember } from '../../../../functions/orga.functions';
import { must, useAction } from '../../../../lib/actions';
import { roleLabel } from '../../../../lib/orga';

export const Route = createFileRoute('/orga/_auth/$event/team')({
  loader: async ({ context }) =>
    must(await getTeam({ data: { eventId: context.event.id } }), '/orga/anmelden'),
  component: Team,
});

function Team() {
  const { members, canManage, me } = Route.useLoaderData();
  const { event } = Route.useRouteContext();
  const add = useServerFn(addMember);
  const remove = useServerFn(removeMember);
  const action = useAction();
  const [added, setAdded] = useState<string | null>(null);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setAdded(null);
    const form = e.currentTarget;
    const email = String(new FormData(form).get('email') ?? '');
    const r = await action.run(() => add({ data: { eventId: event.id, email } }));
    if (r) {
      setAdded(r.name);
      form.reset();
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Team"
        description="Leitung: alle Veranstaltungen der Organisation. Orga-Team: nur diese Veranstaltung."
      />
      <Panel title={`${members.length} Personen mit Zugriff`}>
        <ul className="divide-y divide-rule">
          {members.map((m) => (
            <li key={m.userId} className="flex flex-wrap items-center justify-between gap-2 py-3">
              <div className="min-w-0">
                <p className="font-medium">
                  {m.name} {m.userId === me ? <span className="text-muted">(du)</span> : null}
                </p>
                <p className="truncate text-sm text-muted">{m.email}</p>
              </div>
              <div className="flex items-center gap-2">
                <Badge tone={m.role === 'owner' ? 'info' : 'neutral'}>{roleLabel[m.role]}</Badge>
                {canManage && m.role === 'organizer' && m.userId !== me && !event.archived ? (
                  <ConfirmDialog
                    trigger={
                      <Button size="sm" variant="ghost" className="text-danger">
                        Entfernen
                      </Button>
                    }
                    title={`${m.name} entfernen?`}
                    description="Die Person verliert sofort den Zugriff auf diese Veranstaltung."
                    confirmLabel="Entfernen"
                    busy={action.busy}
                    error={action.error}
                    onConfirm={() =>
                      action.run(() => remove({ data: { eventId: event.id, userId: m.userId } }))
                    }
                  />
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      </Panel>
      {canManage && !event.archived ? (
        <Panel
          title="Person hinzufügen"
          description="Konten legt die Administration an; eine Selbstregistrierung gibt es nicht. Später: Anmeldung über SSO/OIDC (geplant)."
        >
          <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
            <Field label="E-Mail-Adresse des Kontos" className="min-w-64 flex-1">
              {(p) => <Input {...p} name="email" type="email" required maxLength={254} />}
            </Field>
            <Button type="submit" busy={action.busy}>
              <UserPlus className="size-4" aria-hidden="true" />
              Hinzufügen
            </Button>
          </form>
          <div className="mt-3" aria-live="polite">
            {action.error ? <Notice tone="danger">{action.error}</Notice> : null}
            {added ? <Notice tone="ok">{added} gehört jetzt zum Orga-Team.</Notice> : null}
          </div>
        </Panel>
      ) : !canManage ? (
        <Notice tone="info">Nur die Leitung der Organisation kann das Team ändern.</Notice>
      ) : null}
    </div>
  );
}
