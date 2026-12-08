'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Calendar, RefreshCw } from 'lucide-react';
import { formatLongDay, formatRange } from '@/lib/date-range';
import type {
  DailyBehaviorLogRow,
  HourlyBirdMetrics,
} from '@/app/api/behavior-results/hourly/route';
import { fetchHourlyBehaviorData } from '@/lib/hourly-behavior-client';
import { buildPotentialStressAnalysis } from '@/lib/behavioral-thresholds';
import type { SensorFallbackReading } from '@/components/BehaviorEventsLogCard';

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
  sensorByDate?: Record<string, SensorFallbackReading>;
  parentLoading?: boolean;
  refreshVersion?: number;
  unitMode?: 'percent' | 'duration';
  onUnitModeChange?: (mode: 'percent' | 'duration') => void;
  onSelectBirdDetails: (birdId: string, flaggedDate?: string | null) => void;
}

function formatDurationCompact(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hrs > 0) {
    if (mins === 0) return `${hrs}h`;
    return `${hrs}h ${mins}m`;
  }
  if (mins === 0) return `${secs}s`;
  if (secs === 0) return `${mins}m`;
  return `${mins}m ${secs}s`;
}

interface ComputedBirdRow {
  id: string;
  label: string;
  dotHex: string;
  feedingPct: number | null;
  drinkingPct: number | null;
  isolationPct: number | null;
  reducedMovementPct: number | null;
  feedingS: number | null;
  drinkingS: number | null;
  isolationS: number | null;
  reducedMovementS: number | null;
  events: number;
  hasSufficientData: boolean;
  needsCheck: boolean;
  flaggedDate: string | null;
}

export default function AllBirdsOverviewCard({
  activeDates,
  eventsByBird,
  sensorByDate = {},
  parentLoading = false,
  refreshVersion = 0,
  unitMode: controlledUnitMode,
  onUnitModeChange,
  onSelectBirdDetails,
}: AllBirdsOverviewCardProps) {
  const datesKey = useMemo(() => [...activeDates].sort().join(','), [activeDates]);
  const [dayRows, setDayRows] = useState<DailyBehaviorLogRow[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [internalUnitMode, setInternalUnitMode] = useState<'percent' | 'duration'>('percent');
  const unitMode = controlledUnitMode ?? internalUnitMode;
  const setUnitMode = onUnitModeChange ?? setInternalUnitMode;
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
      const metricsList: Array<{ date: string; hasSufficientData: boolean; m: HourlyBirdMetrics }> = [];
      for (const day of dayRows) {
        if (day.integrity !== 'intact') continue;
        const m = day.birds[bird.id];
        if (m) metricsList.push({ date: day.date, hasSufficientData: Boolean(day.hasSufficientData), m });
      }

      const events = eventsByBird[bird.id] || 0;
      if (metricsList.length === 0) {
        return {
          ...bird,
          feedingPct: null,
          drinkingPct: null,
          isolationPct: null,
          reducedMovementPct: null,
          feedingS: null,
          drinkingS: null,
          isolationS: null,
          reducedMovementS: null,
          events,
          hasSufficientData: false,
          needsCheck: false,
          flaggedDate: null,
        };
      }

      const hasSufficientData = metricsList.some((item) => item.hasSufficientData);

      const avgRaw = (fn: (m: HourlyBirdMetrics) => number) =>
        metricsList.reduce((s, item) => s + fn(item.m), 0) / metricsList.length;
      const avgInt = (fn: (m: HourlyBirdMetrics) => number) =>
        Math.round(metricsList.reduce((s, item) => s + fn(item.m), 0) / metricsList.length);
      const round1 = (v: number) => Math.round(v * 10) / 10;

      const feedingPct = round1(avgRaw((m) => m.feedingPct));
      const drinkingPct = round1(avgRaw((m) => m.drinkingPct));
      const isolationPct = round1(avgRaw((m) => m.isolationPct));
      const reducedMovementPct = round1(avgRaw((m) => m.reducedMovementPct));
      const feedingS = avgInt((m) => m.feedingS);
      const drinkingS = avgInt((m) => m.drinkingS);
      const isolationS = avgInt((m) => m.isolationS);
      const reducedMovementS = avgInt((m) => m.reducedMovementS);

      // Flagging basis: Table 4.3 P5/P95 + 2-consecutive AM/PM persistence AND environmental-behavior
      // correlational analysis (Image 1) on sufficient days.
      let bestFlaggedDate: string | null = null;
      let bestFlagScore = -1;
      for (const item of metricsList) {
        if (!item.hasSufficientData) continue;
        const env = sensorByDate[item.date];
        const analysis = buildPotentialStressAnalysis({
          birdName: bird.label,
          hasSufficientData: item.hasSufficientData,
          feedingFlagged: item.m.feedingBelowNormal,
          drinkingFlagged: item.m.drinkingBelowNormal,
          isolationFlagged: item.m.isolationAboveNormal,
          inactivityFlagged: item.m.reducedMovementAboveNormal,
          tempC: env?.temp ?? null,
          humidityPct: env?.humidity ?? null,
          ammoniaPpm: env?.ammonia ?? null,
          soundDb: env?.sound ?? null,
        });
        if (analysis.hasPotentialStress) {
          const score =
            analysis.reasons.length * 10 +
            (item.m.isolationAboveNormal ? item.m.isolationPct : 0) +
            (item.m.reducedMovementAboveNormal ? item.m.reducedMovementPct : 0);
          if (score > bestFlagScore) {
            bestFlagScore = score;
            bestFlaggedDate = item.date;
          }
        }
      }

      const needsCheck = hasSufficientData && bestFlaggedDate !== null;

      return {
        ...bird,
        feedingPct,
        drinkingPct,
        isolationPct,
        reducedMovementPct,
        feedingS,
        drinkingS,
        isolationS,
        reducedMovementS,
        events,
        hasSufficientData,
        needsCheck,
        flaggedDate: bestFlaggedDate,
      };
    });

    // Keep fixed flock sequence: Hen 1 → Hen 5, then Rooster
    return computed;
  }, [dayRows, eventsByBird, sensorByDate]);

  const sortedDates = useMemo(() => [...activeDates].sort(), [activeDates]);
  const dateRangeBadge = useMemo(() => {
    if (sortedDates.length === 0) return null;
    if (sortedDates.length === 1) return formatLongDay(sortedDates[0]);
    return `${formatRange(sortedDates[0], sortedDates[sortedDates.length - 1])} · ${sortedDates.length} days`;
  }, [sortedDates]);

  return (
    <div className="rounded-2xl border border-slate-200/90 bg-white p-5 sm:p-6 shadow-sm space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h3 className="text-lg font-bold text-slate-900 tracking-tight">All Birds</h3>
          <p className="mt-0.5 text-xs text-slate-500">
            {unitMode === 'percent'
              ? 'Percent of the time each bird was clearly seen. Select a row to see the details.'
              : 'Average recorded duration per day for each behavior. Select a row to see the details.'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          {!parentLoading && dateRangeBadge && (
            <span className="inline-flex w-fit items-center gap-1.5 rounded-xl border border-slate-200/90 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-700 whitespace-nowrap">
              <Calendar className="h-3.5 w-3.5 text-orange-500 shrink-0" />
              <span>{dateRangeBadge}</span>
            </span>
          )}
          {/* Percent / Duration Segmented Toggle */}
          <div className="inline-flex items-center rounded-xl bg-slate-100 p-1 border border-slate-200/70">
            <button
              type="button"
              onClick={() => setUnitMode('percent')}
              className={`rounded-lg px-3.5 py-1 text-xs font-semibold transition ${
                unitMode === 'percent'
                  ? 'bg-white text-orange-600 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Percent
            </button>
            <button
              type="button"
              onClick={() => setUnitMode('duration')}
              className={`rounded-lg px-3.5 py-1 text-xs font-semibold transition ${
                unitMode === 'duration'
                  ? 'bg-white text-orange-600 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Duration
            </button>
          </div>
        </div>
      </div>

      {parentLoading || loading ? (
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
                    {unitMode === 'percent'
                      ? row.feedingPct !== null
                        ? `${row.feedingPct.toFixed(1)} %`
                        : '—'
                      : row.feedingS !== null
                        ? formatDurationCompact(row.feedingS)
                        : '—'}
                  </td>
                  <td className="py-3.5 px-3 text-right font-medium text-slate-700 tabular-nums whitespace-nowrap">
                    {unitMode === 'percent'
                      ? row.drinkingPct !== null
                        ? `${row.drinkingPct.toFixed(1)} %`
                        : '—'
                      : row.drinkingS !== null
                        ? formatDurationCompact(row.drinkingS)
                        : '—'}
                  </td>
                  <td className="py-3.5 px-3 text-right font-medium text-slate-700 tabular-nums whitespace-nowrap">
                    {unitMode === 'percent'
                      ? row.isolationPct !== null
                        ? `${row.isolationPct.toFixed(1)} %`
                        : '—'
                      : row.isolationS !== null
                        ? formatDurationCompact(row.isolationS)
                        : '—'}
                  </td>
                  <td className="py-3.5 px-3 text-right font-medium text-slate-700 tabular-nums whitespace-nowrap">
                    {unitMode === 'percent'
                      ? row.reducedMovementPct !== null
                        ? `${row.reducedMovementPct.toFixed(1)} %`
                        : '—'
                      : row.reducedMovementS !== null
                        ? formatDurationCompact(row.reducedMovementS)
                        : '—'}
                  </td>
                  <td className="py-3.5 px-3 text-right font-medium text-slate-700 tabular-nums whitespace-nowrap">
                    {row.events.toLocaleString()}
                  </td>
                  <td className="py-3.5 pl-3 pr-4 text-center whitespace-nowrap">
                    {!row.hasSufficientData ? (
                      <span
                        title="Requires at least 2 consecutive Morning (7 AM–12 PM) and 2 consecutive Afternoon (12 PM–5 PM) hours"
                        className="inline-flex items-center justify-center rounded-lg bg-slate-100 px-3 py-1 text-xs font-semibold text-slate-600"
                      >
                        Insufficient data
                      </span>
                    ) : row.needsCheck ? (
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
