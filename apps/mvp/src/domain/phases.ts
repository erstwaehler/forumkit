/** Event lifecycle. Transitions are validated server-side in one place. */

export const PHASES = [
  'draft',
  'preferences_open',
  'preferences_closed',
  'allocation_draft',
  'allocation_published',
  'admission',
] as const;

export type Phase = (typeof PHASES)[number];

export const phaseLabel: Record<Phase, string> = {
  draft: 'Entwurf',
  preferences_open: 'Wünsche geöffnet',
  preferences_closed: 'Wünsche geschlossen',
  allocation_draft: 'Zuteilung im Entwurf',
  allocation_published: 'Zuteilung veröffentlicht',
  admission: 'Einlass geöffnet',
};

/** Explicit allowed transitions. Generating and publishing runs move phases too. */
export const transitions: Record<Phase, ReadonlyArray<Phase>> = {
  draft: ['preferences_open'],
  preferences_open: ['preferences_closed'],
  preferences_closed: ['preferences_open'],
  allocation_draft: ['preferences_open'],
  allocation_published: ['allocation_draft', 'admission'],
  admission: ['allocation_published'],
};

export function canTransition(from: Phase, to: Phase): boolean {
  return transitions[from].includes(to);
}

/** Rooms, slots, topics and sessions may change only before publication. */
export function structureEditable(phase: Phase): boolean {
  return phase !== 'allocation_published' && phase !== 'admission';
}

/** Roster import and invitation changes, also blocked once assignments are published. */
export function rosterEditable(phase: Phase): boolean {
  return structureEditable(phase);
}

export function scheduleVisible(phase: Phase): boolean {
  return phase === 'allocation_published' || phase === 'admission';
}

export function isPhase(value: string): value is Phase {
  return (PHASES as ReadonlyArray<string>).includes(value);
}
