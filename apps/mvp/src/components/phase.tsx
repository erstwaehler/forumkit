import { useServerFn } from '@tanstack/react-start';
import { type Phase, phaseLabel, transitions } from '../domain/phases';
import { setPhase } from '../functions/orga.functions';
import { useAction } from '../lib/actions';
import { Badge, Button, Notice } from './ui';

const actionLabel: Partial<
  Record<`${Phase}>${Phase}`, { label: string; confirm?: string; danger?: boolean }>
> = {
  'draft>preferences_open': { label: 'Wunschabgabe öffnen' },
  'preferences_open>preferences_closed': {
    label: 'Wunschabgabe schließen',
    confirm: 'Wunschabgabe jetzt schließen? Teilnehmende können danach nichts mehr ändern.',
  },
  'preferences_closed>preferences_open': { label: 'Wunschabgabe wieder öffnen' },
  'allocation_draft>preferences_open': {
    label: 'Wunschabgabe wieder öffnen',
    confirm:
      'Bestehende Zuteilungsentwürfe werden dadurch veraltet und müssen neu berechnet werden. Fortfahren?',
  },
  'allocation_published>allocation_draft': {
    label: 'Veröffentlichung zurückziehen',
    confirm: 'Teilnehmende sehen ihren Zeitplan und Pass dann nicht mehr. Fortfahren?',
    danger: true,
  },
  'allocation_published>admission': { label: 'Einlass öffnen' },
  'admission>allocation_published': { label: 'Einlass schließen' },
};

export function PhaseControls({
  eventId,
  phase,
  version,
}: {
  eventId: string;
  phase: Phase;
  version: number;
}) {
  const change = useServerFn(setPhase);
  const action = useAction();
  const options = transitions[phase];
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm">
        Aktuelle Phase: <Badge tone="info">{phaseLabel[phase]}</Badge>
      </p>
      <div className="flex flex-wrap gap-2">
        {options.map((to) => {
          const meta = actionLabel[`${phase}>${to}`] ?? { label: phaseLabel[to] };
          return (
            <Button
              key={to}
              variant={meta.danger ? 'danger' : 'primary'}
              busy={action.busy}
              onClick={() => {
                if (meta.confirm && !window.confirm(meta.confirm)) return;
                void action.run(() => change({ data: { eventId, version, to } }));
              }}
            >
              {meta.label}
            </Button>
          );
        })}
      </div>
      {phase === 'preferences_closed' ? (
        <p className="text-sm text-muted">
          Nächster Schritt: Zuteilung berechnen (Seite „Zuteilung“).
        </p>
      ) : null}
      {phase === 'allocation_draft' ? (
        <p className="text-sm text-muted">
          Nächster Schritt: Entwurf prüfen und veröffentlichen (Seite „Zuteilung“).
        </p>
      ) : null}
      {action.error ? <Notice tone="danger">{action.error}</Notice> : null}
    </div>
  );
}
