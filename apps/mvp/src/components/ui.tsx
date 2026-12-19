/**
 * shadcn/ui-style primitives (copied-in components on Tailwind tokens; overlays
 * live in overlay.tsx). Every control has a visible label and focus state.
 */
import {
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
  useEffect,
  useId,
  useState,
} from 'react';

/** False during SSR and until hydration; actions stay disabled until JS can handle them. */
export function useHydrated() {
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  return hydrated;
}

import { cn } from '../lib/cn';

const cx = cn;

type Variant = 'primary' | 'secondary' | 'danger' | 'danger-solid' | 'ghost';

const variants: Record<Variant, string> = {
  primary: 'bg-forest text-white border-forest hover:bg-forest-dark',
  secondary: 'bg-surface text-ink border-rule-strong hover:bg-forest-wash',
  danger: 'bg-surface text-danger border-danger hover:bg-danger-wash',
  'danger-solid': 'bg-danger text-white border-danger hover:opacity-90',
  ghost: 'bg-transparent text-forest border-transparent hover:bg-forest-wash',
};

export function Button({
  variant = 'primary',
  busy = false,
  size = 'md',
  className,
  disabled,
  children,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: Variant;
  busy?: boolean;
  size?: 'sm' | 'md' | 'icon';
}) {
  const hydrated = useHydrated();
  return (
    <button
      type="button"
      {...props}
      disabled={disabled || busy || !hydrated}
      aria-busy={busy || undefined}
      className={cx(
        'inline-flex items-center justify-center gap-2 rounded-[0.35rem] border font-semibold disabled:cursor-not-allowed disabled:opacity-60',
        size === 'sm'
          ? 'min-h-9 px-3 text-sm'
          : size === 'icon'
            ? 'size-9 p-0'
            : 'min-h-11 px-4 text-[0.95rem]',
        variants[variant],
        className,
      )}
    >
      {busy ? <span aria-hidden="true">…</span> : null}
      {children}
    </button>
  );
}

interface FieldProps {
  readonly label: string;
  readonly hint?: string | undefined;
  readonly error?: string | null | undefined;
  readonly children: (props: {
    id: string;
    'aria-describedby'?: string;
    'aria-invalid'?: boolean;
  }) => ReactNode;
  readonly className?: string | undefined;
}

export function Field({ label, hint, error, children, className }: FieldProps) {
  const id = useId();
  const describedBy = [hint ? `${id}-hint` : null, error ? `${id}-error` : null]
    .filter(Boolean)
    .join(' ');
  return (
    <div className={cx('flex flex-col gap-1', className)}>
      <label htmlFor={id} className="text-sm font-semibold">
        {label}
      </label>
      {children({
        id,
        ...(describedBy ? { 'aria-describedby': describedBy } : {}),
        ...(error ? { 'aria-invalid': true } : {}),
      })}
      {hint ? (
        <p id={`${id}-hint`} className="text-xs text-muted">
          {hint}
        </p>
      ) : null}
      {error ? (
        <p id={`${id}-error`} className="text-sm text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function Input(props: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={cx('fk-input', props.className)} />;
}

export function Select(props: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...props} className={cx('fk-input', props.className)} />;
}

export function Textarea(props: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea {...props} className={cx('fk-input min-h-28 font-mono text-sm', props.className)} />
  );
}

export function Panel({
  title,
  description,
  actions,
  children,
  className,
}: {
  title?: string;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cx('rounded-md border border-rule bg-surface p-4 sm:p-5', className)}>
      {title ? (
        <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">{title}</h2>
            {description ? <div className="mt-1 text-sm text-muted">{description}</div> : null}
          </div>
          {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

type Tone = 'neutral' | 'ok' | 'warn' | 'danger' | 'info';
const tones: Record<Tone, string> = {
  neutral: 'bg-paper text-muted border-rule',
  ok: 'bg-forest-wash text-forest border-forest/30',
  warn: 'bg-alert-wash text-alert border-alert/30',
  danger: 'bg-danger-wash text-danger border-danger/30',
  info: 'bg-info-wash text-info border-info/30',
};

export function Badge({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return (
    <span
      className={cx(
        'inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-semibold',
        tones[tone],
      )}
    >
      {children}
    </span>
  );
}

/** Live-region notice; errors use role=alert, others role=status. */
export function Notice({
  tone = 'info',
  title,
  children,
}: {
  tone?: Tone;
  title?: string;
  children?: ReactNode;
}) {
  return (
    <div
      role={tone === 'danger' ? 'alert' : 'status'}
      className={cx('rounded-md border p-3 text-sm', tones[tone])}
    >
      {title ? <p className="font-semibold">{title}</p> : null}
      {children ? <div className={title ? 'mt-1' : ''}>{children}</div> : null}
    </div>
  );
}

export function Stat({
  label,
  value,
  detail,
}: {
  label: string;
  value: ReactNode;
  detail?: ReactNode;
}) {
  return (
    <div className="rounded-md border border-rule bg-surface p-3">
      <dt className="text-xs font-semibold uppercase tracking-wide text-muted">{label}</dt>
      <dd className="mt-1 text-2xl font-semibold tabular-nums">{value}</dd>
      {detail ? <dd className="mt-0.5 text-xs text-muted">{detail}</dd> : null}
    </div>
  );
}

/** Page title with optional description and actions; one h1 per page. */
export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="mb-5 flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        {description ? <div className="mt-1 text-sm text-muted">{description}</div> : null}
      </div>
      {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
    </header>
  );
}

/** Keyboard shortcut hint. */
export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="whitespace-nowrap rounded border border-rule bg-paper px-1.5 py-0.5 font-mono text-[0.7rem] text-muted">
      {children}
    </kbd>
  );
}

export function DemoBanner() {
  return (
    <div className="border-b border-alert/30 bg-alert-wash px-4 py-1.5 text-center text-xs font-semibold text-alert">
      Demo mit ausschließlich synthetischen Daten – nicht für echte Teilnehmende verwenden.
    </div>
  );
}

export function Meter({ value, max, label }: { value: number; max: number; label: string }) {
  const pct = max === 0 ? 0 : Math.min(100, Math.round((value / max) * 100));
  return (
    <div className={cx('bar', value > max && 'bar--over')} role="img" aria-label={label}>
      <span style={{ width: `${pct}%` }} />
    </div>
  );
}

export { cx };
