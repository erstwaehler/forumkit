/**
 * Generic table + form editor for event structure entities. Validation happens
 * on the server; the form only reflects server messages.
 */
import { type FormEvent, type ReactNode, useRef, useState } from 'react';
import type { ActionResult } from '../domain/errors';
import { useAction } from '../lib/actions';
import { Button, Field, Input, Notice, Panel, Select, Textarea } from './ui';

export interface FieldSpec {
  readonly name: string;
  readonly label: string;
  readonly type?: 'text' | 'number' | 'date' | 'time' | 'select' | 'textarea';
  readonly options?: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  readonly hint?: string;
  readonly required?: boolean;
  readonly maxLength?: number;
}

export interface Column<T> {
  readonly header: string;
  readonly cell: (row: T) => ReactNode;
  readonly numeric?: boolean;
}

interface Props<T extends { id: string }> {
  readonly title: string;
  readonly description?: ReactNode;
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
  readonly lockedReason?: string;
  readonly rowLabel: (row: T) => string;
  readonly addLabel: string;
}

export function EntityEditor<T extends { id: string }>(props: Props<T>) {
  const [editing, setEditing] = useState<T | 'new' | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const action = useAction();
  const formRef = useRef<HTMLFormElement>(null);
  const current = editing === 'new' ? null : editing;
  const values = props.toValues(current);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const next: Record<string, string> = {};
    for (const field of props.fields) next[field.name] = String(form.get(field.name) ?? '');
    const ok = await action.run(() => props.onSave(current?.id ?? null, next));
    if (ok !== null) {
      setSaved(current ? 'Änderungen gespeichert.' : 'Eintrag angelegt.');
      setEditing(null);
    }
  }

  async function remove(row: T) {
    if (!window.confirm(`„${props.rowLabel(row)}“ wirklich löschen?`)) return;
    const ok = await action.run(() => props.onDelete(row));
    if (ok !== null) setSaved('Eintrag gelöscht.');
  }

  return (
    <Panel
      title={props.title}
      description={props.description}
      actions={
        props.editable ? (
          <Button
            onClick={() => {
              setSaved(null);
              action.reset();
              setEditing('new');
            }}
          >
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
      {action.error && !editing ? (
        <div className="mb-4">
          <Notice tone="danger">{action.error}</Notice>
        </div>
      ) : null}
      {editing ? (
        <form
          ref={formRef}
          key={current?.id ?? 'new'}
          onSubmit={submit}
          className="mb-6 grid gap-4 rounded-md border border-rule-strong bg-paper p-4 sm:grid-cols-2"
          aria-label={current ? `${props.rowLabel(current)} bearbeiten` : props.addLabel}
        >
          {props.fields.map((field) => (
            <Field
              key={field.name}
              label={field.label}
              hint={field.hint}
              className={field.type === 'textarea' ? 'sm:col-span-2' : undefined}
            >
              {(p) =>
                field.type === 'select' ? (
                  <Select {...p} name={field.name} defaultValue={values[field.name] ?? ''}>
                    {(field.options ?? []).map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </Select>
                ) : field.type === 'textarea' ? (
                  <Textarea
                    {...p}
                    name={field.name}
                    defaultValue={values[field.name] ?? ''}
                    maxLength={field.maxLength}
                    className="font-sans"
                  />
                ) : (
                  <Input
                    {...p}
                    name={field.name}
                    type={field.type ?? 'text'}
                    defaultValue={values[field.name] ?? ''}
                    required={field.required ?? true}
                    maxLength={field.maxLength}
                    {...(field.type === 'number' ? { min: 1, inputMode: 'numeric' as const } : {})}
                  />
                )
              }
            </Field>
          ))}
          {action.error ? (
            <div className="sm:col-span-2">
              <Notice tone="danger">{action.error}</Notice>
            </div>
          ) : null}
          <div className="flex gap-2 sm:col-span-2">
            <Button type="submit" busy={action.busy}>
              Speichern
            </Button>
            <Button variant="secondary" onClick={() => setEditing(null)}>
              Abbrechen
            </Button>
          </div>
        </form>
      ) : null}
      {props.rows.length === 0 ? (
        <p className="text-sm text-muted">Noch keine Einträge.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="fk-table">
            <thead>
              <tr>
                {props.columns.map((c) => (
                  <th key={c.header} scope="col" className={c.numeric ? 'num' : undefined}>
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
                    <td key={c.header} className={c.numeric ? 'num' : undefined}>
                      {c.cell(row)}
                    </td>
                  ))}
                  {props.editable ? (
                    <td className="whitespace-nowrap text-right">
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`${props.rowLabel(row)} bearbeiten`}
                        onClick={() => {
                          setSaved(null);
                          action.reset();
                          setEditing(row);
                        }}
                      >
                        Bearbeiten
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-danger"
                        aria-label={`${props.rowLabel(row)} löschen`}
                        onClick={() => void remove(row)}
                      >
                        Löschen
                      </Button>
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
