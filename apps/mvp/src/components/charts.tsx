/**
 * Simple bar rows. Every bar has a numeric text equivalent next to it, and the
 * surrounding table is the accessible representation.
 */
import { Meter } from './ui';

export function fmtPct(count: number, of: number) {
  if (of === 0) return '–';
  return `${new Intl.NumberFormat('de-DE', { maximumFractionDigits: 1 }).format((count / of) * 100)} %`;
}

export function RatioCell({ count, of, label }: { count: number; of: number; label: string }) {
  return (
    <div className="flex min-w-32 items-center gap-2">
      <div className="flex-1">
        <Meter value={count} max={of} label={`${label}: ${count} von ${of}`} />
      </div>
      <span className="w-24 text-right text-xs tabular-nums">
        {count} / {of}
      </span>
    </div>
  );
}
