/** Shared organizer UI helpers: sign-out, role labels, palette commands. */
import { useNavigate, useRouter } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import {
  Archive,
  ArrowRightLeft,
  CalendarPlus,
  DoorOpen,
  FileSpreadsheet,
  KeyRound,
  LayoutDashboard,
  ListChecks,
  LogOut,
  MapPin,
  School,
  Settings,
  Shuffle,
  Timer,
  Users,
  UsersRound,
} from 'lucide-react';
import { useCallback } from 'react';
import type { PaletteCommand } from '../components/command-palette';
import { phaseActions } from '../components/phase';
import type { Phase } from '../domain/phases';
import { setEventArchived, setPhase } from '../functions/orga.functions';

export const roleLabel = { owner: 'Leitung', organizer: 'Orga-Team' } as const;

export function useSignOut() {
  const navigate = useNavigate();
  return useCallback(async () => {
    await fetch('/api/auth/sign-out', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    await navigate({ to: '/orga/anmelden' });
  }, [navigate]);
}

export interface EventLink {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly archived: boolean;
  readonly organizationName: string;
}

/** Pages of an event, in navigation order. */
export const eventPages = [
  { to: '/orga/$event', label: 'Übersicht', icon: LayoutDashboard, exact: true },
  { to: '/orga/$event/teilnehmende', label: 'Teilnehmende', icon: Users },
  { to: '/orga/$event/schulen', label: 'Schulen', icon: School },
  { to: '/orga/$event/themen', label: 'Themen', icon: ListChecks },
  { to: '/orga/$event/raeume', label: 'Räume', icon: MapPin },
  { to: '/orga/$event/zeitplan', label: 'Zeitplan', icon: Timer },
  { to: '/orga/$event/zuteilung', label: 'Zuteilung', icon: Shuffle },
  { to: '/orga/$event/einlass', label: 'Einlass', icon: DoorOpen },
  { to: '/orga/$event/zugaenge', label: 'Zugänge', icon: KeyRound },
  { to: '/orga/$event/team', label: 'Team', icon: UsersRound },
  { to: '/orga/$event/einstellungen', label: 'Einstellungen', icon: Settings },
] as const;

export function usePaletteCommands(input: {
  readonly events: ReadonlyArray<EventLink>;
  readonly current?: {
    readonly id: string;
    readonly slug: string;
    readonly phase: Phase;
    readonly version: number;
    readonly archived: boolean;
  };
}): ReadonlyArray<PaletteCommand> {
  const navigate = useNavigate();
  const router = useRouter();
  const signOut = useSignOut();
  const change = useServerFn(setPhase);
  const archive = useServerFn(setEventArchived);
  const { events, current } = input;
  const commands: PaletteCommand[] = [];
  if (current) {
    for (const page of eventPages) {
      commands.push({
        id: `page:${page.to}`,
        group: 'Seiten',
        label: page.label,
        icon: <page.icon className="size-4" />,
        run: () => navigate({ to: page.to, params: { event: current.slug } }),
      });
    }
    if (!current.archived) {
      for (const a of phaseActions(current.phase)) {
        commands.push({
          id: `phase:${a.to}`,
          group: 'Aktionen',
          label: a.label,
          icon: <ArrowRightLeft className="size-4" />,
          confirm: {
            title: `${a.label}?`,
            text: a.confirm ?? 'Die Phase der Veranstaltung wird geändert.',
            ...(a.danger ? { danger: true } : {}),
          },
          run: async () => {
            const r = await change({
              data: { eventId: current.id, version: current.version, to: a.to },
            });
            if (!r.ok) return null;
            await router.invalidate();
            return true;
          },
        });
      }
      commands.push(
        {
          id: 'action:import',
          group: 'Aktionen',
          label: 'Teilnehmende importieren (CSV)',
          icon: <FileSpreadsheet className="size-4" />,
          run: () => navigate({ to: '/orga/$event/teilnehmende', params: { event: current.slug } }),
        },
        {
          id: 'action:archive',
          group: 'Aktionen',
          label: 'Veranstaltung archivieren',
          icon: <Archive className="size-4" />,
          confirm: {
            title: 'Veranstaltung archivieren?',
            text: 'Archivierte Veranstaltungen sind nur noch lesbar. Du kannst sie wiederherstellen.',
            danger: true,
          },
          run: async () => {
            const r = await archive({
              data: { eventId: current.id, version: current.version, archived: true },
            });
            if (!r.ok) return null;
            await navigate({ to: '/orga' });
            await router.invalidate();
            return true;
          },
        },
      );
    }
  }
  commands.push({
    id: 'action:new-event',
    group: 'Aktionen',
    label: 'Neue Veranstaltung',
    icon: <CalendarPlus className="size-4" />,
    run: () => navigate({ to: '/orga', search: { neu: true } }),
  });
  for (const e of events.filter((x) => !x.archived)) {
    commands.push({
      id: `event:${e.slug}`,
      group: 'Veranstaltung wechseln',
      label: e.name,
      hint: e.organizationName,
      keywords: [e.slug],
      icon: <ArrowRightLeft className="size-4" />,
      run: () => navigate({ to: '/orga/$event', params: { event: e.slug } }),
    });
  }
  commands.push({
    id: 'action:events',
    group: 'Konto',
    label: 'Alle Veranstaltungen',
    icon: <LayoutDashboard className="size-4" />,
    run: () => navigate({ to: '/orga' }),
  });
  commands.push({
    id: 'action:signout',
    group: 'Konto',
    label: 'Abmelden',
    icon: <LogOut className="size-4" />,
    run: signOut,
  });
  return commands;
}
