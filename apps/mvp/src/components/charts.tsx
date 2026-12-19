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

/** Demand per topic and rank versus offered seats (sums only, no individual wishes). */
export function TopicDemand({
  stats,
}: {
  stats: {
    preferenceCount: number;
    topics: ReadonlyArray<{
      topicId: string;
      code: string;
      title: string;
      byRank: ReadonlyArray<number>;
      seats: number;
    }>;
  };
}) {
  const ranks = Array.from({ length: stats.preferenceCount }, (_, i) => i + 1);
  return (
    <div className="overflow-x-auto">
      <table className="fk-table">
        <thead>
          <tr>
            <th scope="col">Thema</th>
            {ranks.map((rank) => (
              <th key={rank} scope="col" className="num">
                {rank}. Wunsch
              </th>
            ))}
            <th scope="col" className="num">
              Plätze
            </th>
            <th scope="col">Erstwünsche je Platz</th>
          </tr>
        </thead>
        <tbody>
          {stats.topics.map((t) => (
            <tr key={t.topicId}>
              <td>{t.title}</td>
              {ranks.map((rank) => (
                <td key={rank} className="num">
                  {t.byRank[rank - 1] ?? 0}
                </td>
              ))}
              <td className="num">{t.seats}</td>
              <td>
                <RatioCell count={t.byRank[0] ?? 0} of={t.seats} label={`Erstwünsche ${t.title}`} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
