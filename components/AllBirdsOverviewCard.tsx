'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type {
  DailyBehaviorLogRow,
  HourlyBirdMetrics,
} from '@/app/api/behavior-results/hourly/route';
import { fetchHourlyBehaviorData } from '@/lib/hourly-behavior-client';
import { evaluateBirdBehaviors } from '@/lib/behavioral-thresholds';

interface BirdRowMeta {
  id: string;
  label: string;
  dotHex: string;
}

const ORDERED_FLOCK: BirdRowMeta[] = [
  { id: 'hen1_yellow', label: 'Hen 1 (Yellow)', dotHex: '#eab308' },
  { id: 'hen2_blue', label: 'Hen 2 (Blue)', dotHex: '#2563eb' },
  { id: 'hen3_red', label: 'Hen 3 (Red)', dotHex: '#dc2626' },
  { id: 'hen4_white', label: 'Hen 4 (White)', dotHex: '#cbd5e1' },
  { id: 'hen5_yellowgreen', label: 'Hen 5 (Yellow-green)', dotHex: '#84cc16' },
  { id: 'rooster', label: 'Rooster', dotHex: '#b91c1c' },
];

interface AllBirdsOverviewCardProps {
  activeDates: string[];
  eventsByBird: Record<string, number>;
  refreshVersion?: number;
  onSelectBirdDetails: (birdId: string, flaggedDate?: string | null) => void;
}

interface ComputedBirdRow {
  id: string;
  label: string;
  dotHex: string;
  feedingPct: number | null;
  drinkingPct: number | null;
  isolationPct: number | null;
  reducedMovementPct: number | null;
  events: number;
  needsCheck: boolean;
  flaggedDate: string | null;
}

export default function AllBirdsOverviewCard({
  activeDates,
  eventsByBird,
  refreshVersion = 0,
  onSelectBirdDetails,
}: AllBirdsOverviewCardProps) {
  const datesKey = useMemo(() => [...activeDates].sort().join(','), [activeDates]);
  const [dayRows, setDayRows] = useState<DailyBehaviorLogRow[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const lastRefreshRef = useRef<number>(refreshVersion);

  useEffect(() => {
    if (!datesKey) {
      setDayRows([]);
      setError(null);
      return;
    }

    const isManualRefresh = refreshVersion !== lastRefreshRef.current;
    lastRefreshRef.current = refreshVersion;

    let cancelled = false;
    const load = async () => {
      setLoading(true);
      setError(null);
      try {
        const data = await fetchHourlyBehaviorData(datesKey.split(','), {
          needHours: false,
          forceRefresh: isManualRefresh,
        });
        if (cancelled) return;
        setDayRows(data.days);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load bird overview');
          setDayRows([]);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [datesKey, refreshVersion]);

  const rows: ComputedBirdRow[] = useMemo(() => {
    const computed = ORDERED_FLOCK.map((bird) => {
      const metricsList: Array<{ date: string; m: HourlyBirdMetrics }> = [];
      for (const day of dayRows) {
        if (day.integrity !== 'intact') continue;
        const m = day.birds[bird.id];
        if (m) metricsList.push({ date: day.date, m });
      }

      const events = eventsByBird[bird.id] || 0;
      if (metricsList.length === 0) {
        return {
          ...bird,
          feedingPct: null,
          drinkingPct: null,
          isolationPct: null,
          reducedMovementPct: null,
          events,
          needsCheck: false,
          flaggedDate: null,
        };
      }

      const avgRaw = (fn: (m: HourlyBirdMetrics) => number) =>
        metricsList.reduce((s, item) => s + fn(item.m), 0) / metricsList.length;
      const round1 = (v: number) => Math.round(v * 10) / 10;

      const totalValidS = metricsList.reduce((s, item) => s + (item.m.validObservationS || 0), 0);
      const exactRatio = (secFn: (m: HourlyBirdMetrics) => number, pctFn: (m: HourlyBirdMetrics) => number) =>
        totalValidS > 0
          ? (metricsList.reduce((s, item) => s + secFn(item.m), 0) / totalValidS) * 100
          : avgRaw(pctFn);

      const feedingRaw = exactRatio((m) => m.feedingS, (m) => m.feedingPct);
      const drinkingRaw = exactRatio((m) => m.drinkingS, (m) => m.drinkingPct);
      const isolationRaw = exactRatio((m) => m.isolationS, (m) => m.isolationPct);
      const reducedMovementRaw = exactRatio((m) => m.reducedMovementS, (m) => m.reducedMovementPct);

      const feedingPct = round1(avgRaw((m) => m.feedingPct));
      const drinkingPct = round1(avgRaw((m) => m.drinkingPct));
      const isolationPct = round1(avgRaw((m) => m.isolationPct));
      const reducedMovementPct = round1(avgRaw((m) => m.reducedMovementPct));

      // Find the most prominent flagged day for this bird (using individual Table 4.3 P5/P95 thresholds)
      let bestFlaggedDate: string | null = null;
      let bestFlagScore = -1;
      for (const item of metricsList) {
        const flagged =
          item.m.feedingBelowNormal ||
          item.m.drinkingBelowNormal ||
          item.m.isolationAboveNormal ||
          item.m.reducedMovementAboveNormal;
        if (flagged) {
          const score =
            (item.m.isolationAboveNormal ? item.m.isolationPct : 0) +
            (item.m.reducedMovementAboveNormal ? item.m.reducedMovementPct : 0) +
            (item.m.feedingBelowNormal ? 10 : 0) +
            (item.m.drinkingBelowNormal ? 10 : 0);
          if (score > bestFlagScore) {
            bestFlagScore = score;
            bestFlaggedDate = item.date;
          }
        }
      }

      const overallEval = evaluateBirdBehaviors(bird.id, {
        feedingPct: feedingRaw,
        drinkingPct: drinkingRaw,
        isolationPct: isolationRaw,
        reducedMovementPct: reducedMovementRaw,
      });

      const needsCheck = overallEval.hasAnyFlag || bestFlaggedDate !== null;

      return {
        ...bird,
        feedingPct,
        drinkingPct,
        isolationPct,
        reducedMovementPct,
        events,
        needsCheck,
        flaggedDate: bestFlaggedDate,
      };
    });

    // Keep fixed flock sequence: Hen 1 → Hen 5, then Rooster
    return computed;
  }, [dayRows, eventsByBird]);

  return (
    <div className="rounded-2xl border border-slate-200/90 bg-white p-5 sm:p-6 shadow-sm space-y-4">
      <div>
        <h3 className="text-lg font-bold text-slate-900 tracking-tight">All Birds</h3>
        <p className="mt-0.5 text-xs text-slate-500">
          Percent of the time each bird was clearly seen. Select a row to see the details.
        </p>
      </div>

      {loading ? (
        <div className="flex h-44 items-center justify-center rounded-xl border border-slate-100 bg-slate-50/50">
          <div className="flex items-center gap-2 text-xs font-medium text-slate-500">
            <RefreshCw className="h-4 w-4 animate-spin text-orange-500" />
            <span>Loading flock overview…</span>
          </div>
        </div>
      ) : error ? (
        <div className="rounded-xl border border-rose-200 bg-rose-50/60 px-4 py-3 text-xs text-rose-700">
          Could not load bird overview ({error}).
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-slate-200/80">
          <table className="w-full min-w-[680px] border-collapse text-left text-xs">
            <thead>
              <tr className="bg-slate-50/90 text-[11px] font-semibold text-slate-500 border-b border-slate-200/80">
                <th className="py-3 pl-4 pr-3 font-semibold">Bird</th>
                <th className="py-3 px-3 font-semibold text-right">Feeding</th>
                <th className="py-3 px-3 font-semibold text-right">Drinking</th>
                <th className="py-3 px-3 font-semibold text-right">Isolation</th>
                <th className="py-3 px-3 font-semibold text-right">Reduced movement</th>
                <th className="py-3 px-3 font-semibold text-right">Events</th>
                <th className="py-3 pl-3 pr-4 font-semibold text-center w-28">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map((row) => (
                <tr
                  key={row.id}
                  onClick={() => onSelectBirdDetails(row.id, null)}
                  className="cursor-pointer hover:bg-orange-50/35 transition-colors"
                >
                  <td className="py-3.5 pl-4 pr-3 font-semibold text-slate-900 whitespace-nowrap">
                    <span className="inline-flex items-center gap-2.5">
                      <span
                        className="h-2 w-2 rounded-full shrink-0"
                        style={{ backgroundColor: row.dotHex }}
                      />
                      <span>{row.label}</span>
                    </span>
                  </td>
                  <td className="py-3.5 px-3 text-right font-medium text-slate-700 tabular-nums whitespace-nowrap">
                    {row.feedingPct !== null ? `${row.feedingPct.toFixed(1)} %` : '—'}
                  </td>
                  <td className="py-3.5 px-3 text-right font-medium text-slate-700 tabular-nums whitespace-nowrap">
                    {row.drinkingPct !== null ? `${row.drinkingPct.toFixed(1)} %` : '—'}
                  </td>
                  <td className="py-3.5 px-3 text-right font-medium text-slate-700 tabular-nums whitespace-nowrap">
                    {row.isolationPct !== null ? `${row.isolationPct.toFixed(1)} %` : '—'}
                  </td>
                  <td className="py-3.5 px-3 text-right font-medium text-slate-700 tabular-nums whitespace-nowrap">
                    {row.reducedMovementPct !== null ? `${row.reducedMovementPct.toFixed(1)} %` : '—'}
                  </td>
                  <td className="py-3.5 px-3 text-right font-medium text-slate-700 tabular-nums whitespace-nowrap">
                    {row.events.toLocaleString()}
                  </td>
                  <td className="py-3.5 pl-3 pr-4 text-center whitespace-nowrap">
                    {row.needsCheck ? (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectBirdDetails(row.id, row.flaggedDate);
                        }}
                        title={
                          row.flaggedDate
                            ? `Inspect flagged details for ${row.label} on ${row.flaggedDate}`
                            : `Inspect details for ${row.label}`
                        }
                        className="inline-flex items-center justify-center rounded-lg bg-amber-100/90 px-3.5 py-1 text-xs font-semibold text-amber-800 transition hover:bg-amber-200 hover:text-amber-950 focus:outline-none focus:ring-2 focus:ring-amber-300"
                      >
                        Check
                      </button>
                    ) : (
                      <span className="inline-flex items-center justify-center rounded-lg bg-emerald-100/80 px-3 py-1 text-xs font-semibold text-emerald-700">
                        Normal
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
