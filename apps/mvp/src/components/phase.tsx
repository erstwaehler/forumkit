import { useServerFn } from '@tanstack/react-start';
import { Check } from 'lucide-react';
import { type Phase, phaseLabel, transitions } from '../domain/phases';
import { setPhase } from '../functions/orga.functions';
import { useAction } from '../lib/actions';
import { cn } from '../lib/cn';
import { ConfirmDialog } from './overlay';
import { Button, Notice } from './ui';

export interface PhaseAction {
  readonly to: Phase;
  readonly label: string;
  /** Far-reaching changes are confirmed in a dialog. */
  readonly confirm?: string;
  readonly danger?: boolean;
}

const meta: Partial<Record<`${Phase}>${Phase}`, Omit<PhaseAction, 'to'>>> = {
  'draft>preferences_open': {
    label: 'Wunschabgabe öffnen',
    confirm: 'Teilnehmende können ab jetzt mit ihrem Link Wünsche abgeben.',
  },
  'preferences_open>preferences_closed': {
    label: 'Wunschabgabe schließen',
    confirm: 'Teilnehmende können danach nichts mehr ändern.',
  },
  'preferences_closed>preferences_open': { label: 'Wunschabgabe wieder öffnen' },
  'allocation_draft>preferences_open': {
    label: 'Wunschabgabe wieder öffnen',
    confirm: 'Bestehende Zuteilungsentwürfe veralten und müssen neu berechnet werden.',
  },
  'allocation_published>allocation_draft': {
    label: 'Veröffentlichung zurückziehen',
    confirm: 'Teilnehmende sehen ihren Zeitplan und Pass dann nicht mehr.',
    danger: true,
  },
  'allocation_published>admission': {
    label: 'Einlass öffnen',
    confirm: 'Scanner können ab jetzt Pässe einlösen.',
  },
  'admission>allocation_published': { label: 'Einlass schließen', danger: true },
};

export function phaseActions(phase: Phase): ReadonlyArray<PhaseAction> {
  return transitions[phase].map((to) => ({
    to,
    ...(meta[`${phase}>${to}`] ?? { label: phaseLabel[to] }),
  }));
}

/** Coarse steps shown to organizers (draft/closed sub-states fold into neighbours). */
const steps: ReadonlyArray<{ label: string; phases: ReadonlyArray<Phase> }> = [
  { label: 'Vorbereitung', phases: ['draft'] },
  { label: 'Wünsche', phases: ['preferences_open', 'preferences_closed'] },
  { label: 'Zuteilung', phases: ['allocation_draft'] },
  { label: 'Veröffentlicht', phases: ['allocation_published'] },
  { label: 'Einlass', phases: ['admission'] },
];

export function PhaseSteps({ phase }: { phase: Phase }) {
  const current = steps.findIndex((s) => s.phases.includes(phase));
  return (
    <ol className="flex flex-wrap items-center gap-x-1 gap-y-2 text-xs" aria-label="Ablauf">
      {steps.map((step, i) => (
        <li key={step.label} className="flex items-center gap-1">
          <span
            className={cn(
              'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-semibold',
              i < current && 'border-forest/30 bg-forest-wash text-forest',
              i === current && 'border-forest bg-forest text-white',
              i > current && 'border-rule text-muted',
            )}
            {...(i === current ? { 'aria-current': 'step' as const } : {})}
          >
            {i < current ? <Check className="size-3" aria-hidden="true" /> : null}
            {step.label}
            {i === current && phase === 'preferences_closed' ? ' (geschlossen)' : ''}
          </span>
          {i < steps.length - 1 ? (
            <span aria-hidden="true" className="text-rule-strong">
              ›
            </span>
          ) : null}
        </li>
      ))}
    </ol>
  );
}

/** Buttons for the allowed next phases. */
export function PhaseButtons({
  eventId,
  phase,
  version,
  disabled,
}: {
  eventId: string;
  phase: Phase;
  version: number;
  disabled?: boolean;
}) {
  const change = useServerFn(setPhase);
  const action = useAction();
  const run = (to: Phase) => action.run(() => change({ data: { eventId, version, to } }));
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        {phaseActions(phase).map((a) =>
          a.confirm ? (
            <ConfirmDialog
              key={a.to}
              trigger={
                <Button size="sm" variant={a.danger ? 'danger' : 'primary'} disabled={disabled}>
                  {a.label}
                </Button>
              }
              title={`${a.label}?`}
              description={a.confirm}
              confirmLabel={a.label}
              tone={a.danger ? 'danger' : 'primary'}
              busy={action.busy}
              error={action.error}
              onConfirm={() => run(a.to)}
            />
          ) : (
            <Button
              key={a.to}
              size="sm"
              variant={a.danger ? 'danger' : 'primary'}
              busy={action.busy}
              disabled={disabled}
              onClick={() => void run(a.to)}
            >
              {a.label}
            </Button>
          ),
        )}
      </div>
      {action.error ? <Notice tone="danger">{action.error}</Notice> : null}
    </div>
  );
}
