/**
 * Command palette (Ctrl/Cmd+K). Callers pass only commands the current user is
 * allowed to run; the server re-checks every action anyway. Commands with a
 * `confirm` text open a confirmation step before running.
 */
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { Command as CommandIcon } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { cn } from '../lib/cn';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from './overlay';
import { Button, Kbd, Notice } from './ui';

export interface PaletteCommand {
  readonly id: string;
  readonly group: string;
  readonly label: string;
  readonly keywords?: ReadonlyArray<string>;
  readonly icon?: ReactNode;
  readonly hint?: string;
  readonly confirm?: { readonly title: string; readonly text: string; readonly danger?: boolean };
  readonly run: () => Promise<unknown> | unknown;
}

export function CommandPalette({ commands }: { commands: ReadonlyArray<PaletteCommand> }) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<PaletteCommand | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const close = () => {
    setOpen(false);
    setPending(null);
    setError(null);
  };

  const execute = async (command: PaletteCommand) => {
    setBusy(true);
    setError(null);
    try {
      const result = await command.run();
      if (result === null) {
        setError('Die Aktion konnte nicht ausgeführt werden.');
        return;
      }
      close();
    } catch {
      setError('Die Aktion konnte nicht ausgeführt werden.');
    } finally {
      setBusy(false);
    }
  };

  const groups = [...new Set(commands.map((c) => c.group))];

  return (
    <>
      <Button
        variant="secondary"
        size="sm"
        className="w-full justify-between font-normal text-muted"
        onClick={() => setOpen(true)}
        aria-keyshortcuts="Control+K Meta+K"
      >
        <span className="inline-flex min-w-0 items-center gap-2 truncate">
          <CommandIcon className="size-4 shrink-0" aria-hidden="true" />
          Suchen &amp; Aktionen
        </span>
        <Kbd>Strg K</Kbd>
      </Button>
      <DialogPrimitive.Root open={open} onOpenChange={(v) => (v ? setOpen(true) : close())}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fk-overlay fixed inset-0 z-40 bg-ink/40" />
          <DialogPrimitive.Content
            className="fk-dialog fixed top-[10vh] left-1/2 z-50 w-[calc(100vw-2rem)] max-w-lg -translate-x-1/2 overflow-hidden rounded-lg border border-rule bg-surface shadow-xl"
            aria-describedby={undefined}
          >
            <DialogPrimitive.Title className="sr-only">Suchen und Aktionen</DialogPrimitive.Title>
            {pending?.confirm ? (
              <div className="grid gap-4 p-5">
                <div>
                  <p className="text-lg font-semibold">{pending.confirm.title}</p>
                  <p className="mt-1 text-sm text-muted">{pending.confirm.text}</p>
                </div>
                {error ? <Notice tone="danger">{error}</Notice> : null}
                <div className="flex justify-end gap-2">
                  <Button variant="secondary" onClick={() => setPending(null)}>
                    Zurück
                  </Button>
                  <Button
                    variant={pending.confirm.danger ? 'danger-solid' : 'primary'}
                    busy={busy}
                    autoFocus
                    onClick={() => void execute(pending)}
                  >
                    {pending.label}
                  </Button>
                </div>
              </div>
            ) : (
              <Command label="Suchen und Aktionen" loop>
                <CommandInput placeholder="Seite, Veranstaltung oder Aktion suchen …" />
                <CommandList className="max-h-[60vh]">
                  <CommandEmpty>Nichts gefunden.</CommandEmpty>
                  {groups.map((group) => (
                    <CommandGroup key={group} heading={group}>
                      {commands
                        .filter((c) => c.group === group)
                        .map((c) => (
                          <CommandItem
                            key={c.id}
                            value={`${c.group} ${c.label} ${(c.keywords ?? []).join(' ')} ${c.id}`}
                            onSelect={() => (c.confirm ? setPending(c) : void execute(c))}
                            className={cn(c.confirm?.danger && 'text-danger')}
                          >
                            <span
                              className="inline-flex size-4 items-center text-muted"
                              aria-hidden="true"
                            >
                              {c.icon}
                            </span>
                            <span className="min-w-0 flex-1 truncate">{c.label}</span>
                            {c.hint ? <span className="text-xs text-muted">{c.hint}</span> : null}
                          </CommandItem>
                        ))}
                    </CommandGroup>
                  ))}
                </CommandList>
                {error ? (
                  <div className="border-t border-rule p-2">
                    <Notice tone="danger">{error}</Notice>
                  </div>
                ) : null}
              </Command>
            )}
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
    </>
  );
}
