import { createFileRoute, Link, Outlet, useNavigate } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { Button } from '../../components/ui';
import { getParticipantHome, leaveParticipant } from '../../functions/access.functions';
import { must } from '../../lib/actions';

export const Route = createFileRoute('/teilnahme/_p')({
  beforeLoad: async () => ({ home: must(await getParticipantHome(), '/teilnahme') }),
  component: ParticipantLayout,
});

const tabs = [
  { to: '/teilnahme/themen', label: 'Themen' },
  { to: '/teilnahme/zeitplan', label: 'Zeitplan' },
  { to: '/teilnahme/pass', label: 'Pass' },
] as const;

function ParticipantLayout() {
  const { home } = Route.useRouteContext();
  const leave = useServerFn(leaveParticipant);
  const navigate = useNavigate();
  return (
    <div className="mx-auto min-h-screen max-w-xl">
      <header className="border-b border-rule bg-surface px-4 py-3">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-sm font-semibold text-forest">{home.event.name}</p>
            <p className="text-xs text-muted">Angemeldet als {home.participantLabel}</p>
          </div>
          <Button
            size="sm"
            variant="ghost"
            onClick={async () => {
              await leave();
              await navigate({ to: '/teilnahme' });
            }}
          >
            Abmelden
          </Button>
        </div>
        <nav aria-label="Teilnahme" className="mt-3">
          <ul className="grid grid-cols-3 gap-1">
            {tabs.map((t) => (
              <li key={t.to}>
                <Link
                  to={t.to}
                  className="block rounded py-2 text-center text-sm font-medium hover:bg-forest-wash"
                  activeProps={{
                    className: 'bg-forest-wash text-forest font-semibold',
                    'aria-current': 'page',
                  }}
                >
                  {t.label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
      </header>
      <main id="inhalt" className="px-4 py-5">
        <Outlet />
      </main>
    </div>
  );
}
