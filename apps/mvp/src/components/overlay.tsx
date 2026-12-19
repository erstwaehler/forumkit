/**
 * shadcn/ui-style composable overlays on Radix primitives and cmdk: Dialog,
 * ConfirmDialog, Choice (select), Combobox and the command list used by the
 * command palette. Radix provides focus trapping, keyboard handling and ARIA.
 */
import * as DialogPrimitive from '@radix-ui/react-dialog';
import * as PopoverPrimitive from '@radix-ui/react-popover';
import * as SelectPrimitive from '@radix-ui/react-select';
import { Command as CommandPrimitive } from 'cmdk';
import { Check, ChevronDown, ChevronsUpDown, Search, X } from 'lucide-react';
import { type ComponentProps, type ReactNode, useState } from 'react';
import { cn } from '../lib/cn';
import { Button, Field, Input, Notice } from './ui';

/* ---------- Dialog ---------- */

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;

export function DialogContent({
  title,
  description,
  children,
  className,
  wide = false,
}: {
  title: string;
  description?: ReactNode;
  children: ReactNode;
  className?: string;
  wide?: boolean;
}) {
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="fk-overlay fixed inset-0 z-40 bg-ink/40" />
      <DialogPrimitive.Content
        className={cn(
          'fk-dialog fixed top-[8vh] left-1/2 z-50 max-h-[84vh] w-[calc(100vw-2rem)] -translate-x-1/2 overflow-y-auto rounded-lg border border-rule bg-surface p-5 shadow-xl',
          wide ? 'max-w-2xl' : 'max-w-md',
          className,
        )}
      >
        <div className="mb-4 flex items-start justify-between gap-3">
          <div>
            <DialogPrimitive.Title className="text-lg font-semibold">{title}</DialogPrimitive.Title>
            {description ? (
              <DialogPrimitive.Description className="mt-1 text-sm text-muted">
                {description}
              </DialogPrimitive.Description>
            ) : (
              <DialogPrimitive.Description className="sr-only">{title}</DialogPrimitive.Description>
            )}
          </div>
          <DialogPrimitive.Close
            className="rounded p-1 text-muted hover:bg-forest-wash hover:text-ink"
            aria-label="Schließen"
          >
            <X className="size-5" aria-hidden="true" />
          </DialogPrimitive.Close>
        </div>
        {children}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}

/**
 * Confirmation for destructive or far-reaching actions. With `typeToConfirm`
 * the user must type the given text (e.g. the event address) first.
 */
export function ConfirmDialog({
  trigger,
  title,
  description,
  confirmLabel,
  tone = 'danger',
  typeToConfirm,
  onConfirm,
  busy,
  error,
}: {
  trigger: ReactNode;
  title: string;
  description: ReactNode;
  confirmLabel: string;
  tone?: 'danger' | 'primary';
  typeToConfirm?: string;
  onConfirm: (typed: string) => Promise<boolean | unknown> | undefined;
  busy?: boolean;
  error?: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const ready = !typeToConfirm || typed === typeToConfirm;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setTyped('');
      }}
    >
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent title={title} description={description}>
        <form
          className="grid gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!ready) return;
            const ok = await onConfirm(typed);
            if (ok) setOpen(false);
          }}
        >
          {typeToConfirm ? (
            <Field label={`Zur Bestätigung „${typeToConfirm}“ eingeben`}>
              {(p) => (
                <Input
                  {...p}
                  value={typed}
                  autoComplete="off"
                  onChange={(e) => setTyped(e.target.value)}
                />
              )}
            </Field>
          ) : null}
          {error ? <Notice tone="danger">{error}</Notice> : null}
          <div className="flex flex-wrap justify-end gap-2">
            <DialogClose asChild>
              <Button variant="secondary">Abbrechen</Button>
            </DialogClose>
            <Button
              type="submit"
              variant={tone === 'danger' ? 'danger-solid' : 'primary'}
              disabled={!ready}
              busy={busy ?? false}
            >
              {confirmLabel}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/* ---------- Choice (select) ---------- */

export interface ChoiceOption {
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean;
  readonly hint?: string;
}

const NONE = '__none__';

/**
 * Accessible single-choice control (Radix Select): keyboard navigation,
 * typeahead, works with screen readers and touch. Use inside `Field`, which
 * provides the id for the visible label. `allowEmpty` adds an explicit empty
 * entry (Radix items cannot use the empty string as value).
 */
export function Choice({
  id,
  value,
  onValueChange,
  options,
  placeholder = 'Bitte wählen',
  allowEmpty,
  name,
  disabled,
  required,
  className,
  ...aria
}: {
  id?: string;
  value: string;
  onValueChange: (value: string) => void;
  options: ReadonlyArray<ChoiceOption>;
  placeholder?: string;
  allowEmpty?: string;
  name?: string;
  disabled?: boolean;
  required?: boolean;
  className?: string;
  'aria-describedby'?: string;
  'aria-invalid'?: boolean;
}) {
  return (
    <SelectPrimitive.Root
      value={value === '' ? (allowEmpty ? NONE : undefined) : value}
      onValueChange={(v) => onValueChange(v === NONE ? '' : v)}
      {...(name ? { name } : {})}
      {...(disabled ? { disabled } : {})}
      {...(required ? { required } : {})}
    >
      <SelectPrimitive.Trigger
        id={id}
        {...aria}
        className={cn('fk-input flex items-center justify-between gap-2 text-left', className)}
      >
        <SelectPrimitive.Value placeholder={placeholder} />
        <SelectPrimitive.Icon>
          <ChevronDown className="size-4 text-muted" aria-hidden="true" />
        </SelectPrimitive.Icon>
      </SelectPrimitive.Trigger>
      <SelectPrimitive.Portal>
        <SelectPrimitive.Content
          position="popper"
          sideOffset={4}
          className="fk-popover z-50 max-h-[min(24rem,var(--radix-select-content-available-height))] min-w-[var(--radix-select-trigger-width)] overflow-hidden rounded-md border border-rule bg-surface shadow-lg"
        >
          <SelectPrimitive.Viewport className="p-1">
            {allowEmpty ? <ChoiceItem value={NONE} label={allowEmpty} /> : null}
            {options.map((o) => (
              <ChoiceItem key={o.value} {...o} />
            ))}
          </SelectPrimitive.Viewport>
        </SelectPrimitive.Content>
      </SelectPrimitive.Portal>
    </SelectPrimitive.Root>
  );
}

function ChoiceItem({ value, label, disabled, hint }: ChoiceOption) {
  return (
    <SelectPrimitive.Item
      value={value}
      {...(disabled ? { disabled } : {})}
      className="relative flex min-h-10 cursor-default items-center rounded py-2 pr-3 pl-8 text-[0.95rem] outline-none select-none data-[disabled]:opacity-45 data-[highlighted]:bg-forest-wash data-[highlighted]:text-ink"
    >
      <SelectPrimitive.ItemIndicator className="absolute left-2 inline-flex">
        <Check className="size-4 text-forest" aria-hidden="true" />
      </SelectPrimitive.ItemIndicator>
      <SelectPrimitive.ItemText>{label}</SelectPrimitive.ItemText>
      {hint ? <span className="ml-2 text-xs text-muted">{hint}</span> : null}
    </SelectPrimitive.Item>
  );
}

/* ---------- Command (cmdk) ---------- */

export function Command({ className, ...props }: ComponentProps<typeof CommandPrimitive>) {
  return (
    <CommandPrimitive
      className={cn('flex flex-col overflow-hidden rounded-md bg-surface', className)}
      {...props}
    />
  );
}

export function CommandInput({
  className,
  ...props
}: ComponentProps<typeof CommandPrimitive.Input>) {
  return (
    <div className="flex items-center gap-2 border-b border-rule px-3">
      <Search className="size-4 shrink-0 text-muted" aria-hidden="true" />
      <CommandPrimitive.Input
        className={cn('h-11 w-full bg-transparent text-[0.95rem] outline-none', className)}
        {...props}
      />
    </div>
  );
}

export function CommandList({ className, ...props }: ComponentProps<typeof CommandPrimitive.List>) {
  return (
    <CommandPrimitive.List
      className={cn('max-h-80 overflow-y-auto overscroll-contain p-1', className)}
      {...props}
    />
  );
}

export const CommandEmpty = (props: ComponentProps<typeof CommandPrimitive.Empty>) => (
  <CommandPrimitive.Empty className="px-3 py-6 text-center text-sm text-muted" {...props} />
);

export function CommandGroup({
  className,
  ...props
}: ComponentProps<typeof CommandPrimitive.Group>) {
  return (
    <CommandPrimitive.Group
      className={cn(
        'p-1 [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:text-muted',
        className,
      )}
      {...props}
    />
  );
}

export function CommandItem({ className, ...props }: ComponentProps<typeof CommandPrimitive.Item>) {
  return (
    <CommandPrimitive.Item
      className={cn(
        'flex min-h-10 cursor-default items-center gap-2 rounded px-2 py-2 text-[0.95rem] outline-none select-none data-[disabled=true]:opacity-45 data-[selected=true]:bg-forest-wash',
        className,
      )}
      {...props}
    />
  );
}

/* ---------- Combobox ---------- */

/** Searchable single choice (Popover + cmdk), e.g. the event switcher. */
export function Combobox({
  label,
  value,
  options,
  onSelect,
  placeholder = 'Suchen …',
  footer,
  className,
}: {
  label: string;
  value: string;
  options: ReadonlyArray<ChoiceOption & { readonly group?: string }>;
  onSelect: (value: string) => void;
  placeholder?: string;
  footer?: ReactNode;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const current = options.find((o) => o.value === value);
  const groups = [...new Set(options.map((o) => o.group ?? ''))];
  return (
    <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
      <PopoverPrimitive.Trigger asChild>
        <button
          type="button"
          role="combobox"
          aria-expanded={open}
          aria-label={`${label}: ${current?.label ?? 'keine Auswahl'}`}
          className={cn(
            'fk-input flex min-w-0 items-center justify-between gap-2 text-left text-sm',
            className,
          )}
        >
          <span className="min-w-0 truncate">{current?.label ?? label}</span>
          <ChevronsUpDown className="size-4 shrink-0 text-muted" aria-hidden="true" />
        </button>
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          align="start"
          sideOffset={4}
          className="fk-popover z-50 w-[min(22rem,calc(100vw-2rem))] rounded-md border border-rule bg-surface shadow-lg"
        >
          <Command label={label}>
            <CommandInput placeholder={placeholder} />
            <CommandList>
              <CommandEmpty>Nichts gefunden.</CommandEmpty>
              {groups.map((group) => (
                <CommandGroup key={group || 'all'} {...(group ? { heading: group } : {})}>
                  {options
                    .filter((o) => (o.group ?? '') === group)
                    .map((o) => (
                      <CommandItem
                        key={o.value}
                        value={`${o.label} ${o.hint ?? ''} ${o.value}`}
                        {...(o.disabled ? { disabled: true } : {})}
                        onSelect={() => {
                          setOpen(false);
                          onSelect(o.value);
                        }}
                      >
                        <Check
                          className={cn(
                            'size-4 text-forest',
                            o.value === value ? 'opacity-100' : 'opacity-0',
                          )}
                          aria-hidden="true"
                        />
                        <span className="min-w-0 flex-1 truncate">{o.label}</span>
                        {o.hint ? <span className="text-xs text-muted">{o.hint}</span> : null}
                      </CommandItem>
                    ))}
                </CommandGroup>
              ))}
            </CommandList>
            {footer ? <div className="border-t border-rule p-1">{footer}</div> : null}
          </Command>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
