/**
 * Table + dialog editor for event structure entities (schools, topics, rooms,
 * time slots, sessions). Validation happens on the server; the dialog shows
 * the server's message. Deletes are confirmed.
 */
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { type FormEvent, type ReactNode, useState } from 'react';
import type { ActionResult } from '../domain/errors';
import { useAction } from '../lib/actions';
import { cn } from '../lib/cn';
import { Choice, ConfirmDialog, Dialog, DialogContent } from './overlay';
import { Button, Field, Input, Notice, Panel, Textarea } from './ui';

export interface FieldSpec {
  readonly name: string;
  readonly label: string;
  /** `checkboxes`: multiple choice; the value is a comma-separated list. */
  readonly type?: 'text' | 'number' | 'date' | 'time' | 'select' | 'textarea' | 'checkboxes';
  readonly options?: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  readonly hint?: string;
  readonly required?: boolean;
  readonly maxLength?: number;
  /** Compact secondary field (e.g. a short code) next to the main field. */
  readonly narrow?: boolean;
  readonly placeholder?: string;
  readonly className?: string;
}

export interface Column<T> {
  readonly header: string;
  readonly cell: (row: T) => ReactNode;
  readonly numeric?: boolean;
  /** Secondary columns are hidden on narrow screens. */
  readonly secondary?: boolean;
}

interface Props<T extends { id: string }> {
  readonly title: string;
  readonly description?: ReactNode | undefined;
  readonly rows: ReadonlyArray<T>;
  readonly columns: ReadonlyArray<Column<T>>;
  readonly fields: ReadonlyArray<FieldSpec>;
  readonly toValues: (row: T | null) => Record<string, string>;
  readonly onSave: (
    id: string | null,
    values: Record<string, string>,
  ) => Promise<ActionResult<unknown>>;
  readonly onDelete: (row: T) => Promise<ActionResult<unknown>>;
  readonly editable: boolean;
  readonly lockedReason?: string | undefined;
  readonly rowLabel: (row: T) => string;
  readonly addLabel: string;
  readonly empty?: ReactNode;
}

export function EntityEditor<T extends { id: string }>(props: Props<T>) {
  const [editing, setEditing] = useState<T | 'new' | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const del = useAction();

  const open = (row: T | 'new') => {
    setSaved(null);
    del.reset();
    setEditing(row);
  };

  return (
    <Panel
      title={props.title}
      description={props.description}
      actions={
        props.editable ? (
          <Button onClick={() => open('new')}>
            <Plus className="size-4" aria-hidden="true" />
            {props.addLabel}
          </Button>
        ) : null
      }
    >
      {!props.editable && props.lockedReason ? (
        <div className="mb-4">
          <Notice tone="warn">{props.lockedReason}</Notice>
        </div>
      ) : null}
      {saved ? (
        <div className="mb-4">
          <Notice tone="ok">{saved}</Notice>
        </div>
      ) : null}
      {del.error ? (
        <div className="mb-4">
          <Notice tone="danger">{del.error}</Notice>
        </div>
      ) : null}
      {editing ? (
        <EditDialog
          {...props}
          row={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(text) => {
            setSaved(text);
            setEditing(null);
          }}
        />
      ) : null}
      {props.rows.length === 0 ? (
        <div className="text-sm text-muted">{props.empty ?? 'Noch keine Einträge.'}</div>
      ) : (
        <div className="overflow-x-auto">
          <table className="fk-table">
            <thead>
              <tr>
                {props.columns.map((c) => (
                  <th
                    key={c.header}
                    scope="col"
                    className={cn(c.numeric && 'num', c.secondary && 'hidden sm:table-cell')}
                  >
                    {c.header}
                  </th>
                ))}
                {props.editable ? (
                  <th scope="col">
                    <span className="sr-only">Aktionen</span>
                  </th>
                ) : null}
              </tr>
            </thead>
            <tbody>
              {props.rows.map((row) => (
                <tr key={row.id}>
                  {props.columns.map((c) => (
                    <td
                      key={c.header}
                      className={cn(c.numeric && 'num', c.secondary && 'hidden sm:table-cell')}
                    >
                      {c.cell(row)}
                    </td>
                  ))}
                  {props.editable ? (
                    <td className="whitespace-nowrap text-right">
                      <Button
                        size="icon"
                        variant="ghost"
                        aria-label={`${props.rowLabel(row)} bearbeiten`}
                        title="Bearbeiten"
                        onClick={() => open(row)}
                      >
                        <Pencil className="size-4" aria-hidden="true" />
                      </Button>
                      <ConfirmDialog
                        trigger={
                          <Button
                            size="icon"
                            variant="ghost"
                            className="text-danger"
                            aria-label={`${props.rowLabel(row)} löschen`}
                            title="Löschen"
                          >
                            <Trash2 className="size-4" aria-hidden="true" />
                          </Button>
                        }
                        title={`„${props.rowLabel(row)}“ löschen?`}
                        description="Das lässt sich nicht rückgängig machen."
                        confirmLabel="Löschen"
                        busy={del.busy}
                        error={del.error}
                        onConfirm={async () => {
                          const ok = await del.run(() => props.onDelete(row));
                          if (ok !== null) setSaved('Eintrag gelöscht.');
                          return ok !== null;
                        }}
                      />
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

function EditDialog<T extends { id: string }>(
  props: Props<T> & { row: T | null; onClose: () => void; onSaved: (text: string) => void },
) {
  const action = useAction();
  const initial = props.toValues(props.row);
  const [choices, setChoices] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      props.fields
        .filter((f) => f.type === 'select' || f.type === 'checkboxes')
        .map((f) => [f.name, initial[f.name] ?? '']),
    ),
  );

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const next: Record<string, string> = {};
    for (const field of props.fields) {
      next[field.name] =
        field.type === 'select' || field.type === 'checkboxes'
          ? (choices[field.name] ?? '')
          : String(form.get(field.name) ?? '');
    }
    const ok = await action.run(() => props.onSave(props.row?.id ?? null, next));
    if (ok !== null) props.onSaved(props.row ? 'Änderungen gespeichert.' : 'Eintrag angelegt.');
  }

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : props.onClose())}>
      <DialogContent
        title={props.row ? `${props.rowLabel(props.row)} bearbeiten` : props.addLabel}
        wide={props.fields.length > 3}
      >
        <form onSubmit={submit} className="grid gap-4 sm:grid-cols-4">
          {props.fields.map((field) =>
            field.type === 'checkboxes' ? (
              <fieldset key={field.name} className="grid gap-2 sm:col-span-4">
                <legend className="mb-1 text-sm font-semibold">{field.label}</legend>
                {field.hint ? <p className="text-xs text-muted">{field.hint}</p> : null}
                <div className="flex flex-wrap gap-x-4 gap-y-2">
                  {(field.options ?? []).map((o) => {
                    const selected = (choices[field.name] ?? '').split(',').filter(Boolean);
                    return (
                      <label key={o.value} className="flex items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          className="size-4 accent-[var(--fk-forest)]"
                          checked={selected.includes(o.value)}
                          onChange={(e) =>
                            setChoices((c) => ({
                              ...c,
                              [field.name]: (e.target.checked
                                ? [...selected, o.value]
                                : selected.filter((v) => v !== o.value)
                              ).join(','),
                            }))
                          }
                        />
                        {o.label}
                      </label>
                    );
                  })}
                </div>
              </fieldset>
            ) : (
              <Field
                key={field.name}
                label={field.label}
                hint={field.hint}
                className={cn(
                  field.narrow
                    ? 'sm:col-span-1'
                    : field.type !== 'textarea' && props.fields.some((f) => f.narrow)
                      ? 'sm:col-span-3'
                      : 'sm:col-span-4',
                  field.className,
                )}
              >
                {(p) =>
                  field.type === 'select' ? (
                    <Choice
                      {...p}
                      value={choices[field.name] ?? ''}
                      onValueChange={(v) => setChoices((c) => ({ ...c, [field.name]: v }))}
                      options={(field.options ?? []).filter((o) => o.value !== '')}
                      {...((field.options ?? []).some((o) => o.value === '')
                        ? { allowEmpty: field.options?.find((o) => o.value === '')?.label ?? '–' }
                        : {})}
                    />
                  ) : field.type === 'textarea' ? (
                    <Textarea
                      {...p}
                      name={field.name}
                      defaultValue={initial[field.name] ?? ''}
                      maxLength={field.maxLength}
                      className="font-sans"
                    />
                  ) : (
                    <Input
                      {...p}
                      name={field.name}
                      type={field.type ?? 'text'}
                      defaultValue={initial[field.name] ?? ''}
                      required={field.required ?? true}
                      maxLength={field.maxLength}
                      placeholder={field.placeholder}
                      className={field.narrow ? 'font-mono uppercase' : undefined}
                      {...(field.type === 'number'
                        ? { min: 1, inputMode: 'numeric' as const }
                        : {})}
                    />
                  )
                }
              </Field>
            ),
          )}
          {action.error ? (
            <div className="sm:col-span-4">
              <Notice tone="danger">{action.error}</Notice>
            </div>
          ) : null}
          <div className="flex justify-end gap-2 sm:col-span-4">
            <Button variant="secondary" onClick={props.onClose}>
              Abbrechen
            </Button>
            <Button type="submit" busy={action.busy}>
              Speichern
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
