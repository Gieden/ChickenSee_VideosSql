'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type {
  DailyBehaviorLogRow,
  HourlyBehaviorLogRow,
  HourlyBirdMetrics,
} from '@/app/api/behavior-results/hourly/route';

interface HourlyBehaviorLogsCardProps {
  selectedBirdId: string;
  selectedBirdName: string;
  activeDates: string[];
  activeRangeDescription?: string;
}

const PERIOD_GROUPS: Array<{ key: 'MORNING' | 'MID-DAY' | 'AFTERNOON'; hours: number[] }> = [
  { key: 'MORNING', hours: [7, 8, 9, 10, 11] },
  { key: 'MID-DAY', hours: [12] },
  { key: 'AFTERNOON', hours: [13, 14, 15, 16, 17] },
];

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatDateMedium(iso: string): string {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return iso;
  const monthIdx = Number.parseInt(m[2], 10) - 1;
  const day = Number.parseInt(m[3], 10);
  return `${MONTHS_SHORT[monthIdx] || m[2]} ${day}, ${m[1]}`;
}

function formatDurationCompact(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  if (mins === 0) return `${secs}s`;
  if (secs === 0) return `${mins}m`;
  return `${mins}m ${secs}s`;
}

function formatHourFallback(h: number): string {
  const period = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12} ${period}`;
}

export default function HourlyBehaviorLogsCard({
  selectedBirdId,
  selectedBirdName,
  activeDates,
  activeRangeDescription,
}: HourlyBehaviorLogsCardProps) {
  const isMultiDay = activeDates.length > 1;
  const datesKey = useMemo(() => [...activeDates].sort().join(','), [activeDates]);
  const [unitMode, setUnitMode] = useState<'percent' | 'duration'>('percent');
  const [hourRows, setHourRows] = useState<HourlyBehaviorLogRow[]>([]);
  const [dayRows, setDayRows] = useState<DailyBehaviorLogRow[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const cacheRef = useRef<Map<string, { hours: HourlyBehaviorLogRow[]; days: DailyBehaviorLogRow[] }>>(new Map());

  useEffect(() => {
    if (!datesKey) {
      setHourRows([]);
      setDayRows([]);
      setError(null);
      return;
    }

    const cached = cacheRef.current.get(datesKey);
    if (cached) {
      setHourRows(cached.hours);
      setDayRows(cached.days);
      setError(null);
      return;
    }

    let cancelled = false;
    const load = async () => {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch(`/api/behavior-results/hourly?dates=${encodeURIComponent(datesKey)}`, {
          cache: 'no-store',
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (cancelled) return;
        const nextHours: HourlyBehaviorLogRow[] = Array.isArray(data?.hours) ? data.hours : [];
        const nextDays: DailyBehaviorLogRow[] = Array.isArray(data?.days) ? data.days : [];
        cacheRef.current.set(datesKey, { hours: nextHours, days: nextDays });
        setHourRows(nextHours);
        setDayRows(nextDays);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load behavior logs');
          setHourRows([]);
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
  }, [datesKey]);

  const rowByHour = useMemo(() => {
    const map = new Map<number, HourlyBehaviorLogRow>();
    for (const r of hourRows) map.set(r.hour, r);
    return map;
  }, [hourRows]);

  const renderMetricValue = (
    metrics: HourlyBirdMetrics | undefined,
    pctKey: 'feedingPct' | 'drinkingPct' | 'isolationPct' | 'reducedMovementPct',
    secKey: 'feedingS' | 'drinkingS' | 'isolationS' | 'reducedMovementS',
    aboveNormal?: boolean,
  ) => {
    if (!metrics) {
      return <span className="text-slate-400">—</span>;
    }
    const text =
      unitMode === 'percent'
        ? `${metrics[pctKey].toFixed(1)} %`
        : formatDurationCompact(metrics[secKey]);
    return (
      <span className="inline-flex flex-wrap items-center gap-2">
        <span className="font-medium text-slate-800 tabular-nums">{text}</span>
        {aboveNormal && (
          <span className="inline-flex items-center rounded-full bg-amber-100/90 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800">
            Above normal
          </span>
        )}
      </span>
    );
  };

  const renderIntegrityBadge = (integrity: 'intact' | 'corrupted' | 'unavailable', videoCount?: number) => {
    if (integrity === 'intact') {
      return (
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-flex items-center rounded-full bg-emerald-100/80 px-3 py-0.5 text-[11px] font-semibold text-emerald-700">
            Available
          </span>
          {isMultiDay && videoCount && videoCount > 0 ? (
            <span className="text-[11px] text-slate-400">
              {videoCount} {videoCount === 1 ? 'hr' : 'hrs'}
            </span>
          ) : null}
        </span>
      );
    }
    if (integrity === 'corrupted') {
      return (
        <span className="inline-flex items-center rounded-full bg-rose-100 px-3 py-0.5 text-[11px] font-semibold text-rose-700">
          Corrupted
        </span>
      );
    }
    return (
      <span className="inline-flex items-center rounded-full bg-slate-100 px-3 py-0.5 text-[11px] font-semibold text-slate-500">
        Unavailable
      </span>
    );
  };

  return (
    <div className="rounded-2xl border border-slate-200/90 bg-white p-5 sm:p-6 shadow-sm space-y-5">
      {/* Header Row — Synced with Telemetry & Behavior Range Filter */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h3 className="text-lg font-bold text-slate-900 tracking-tight">
            {isMultiDay ? 'Daily average behavior logs' : 'Hourly behavior logs'}
          </h3>
          <p className="mt-0.5 text-xs text-slate-500">
            {selectedBirdName}, compared with normal range
            {activeRangeDescription ? ` · ${activeRangeDescription}` : ''}.
          </p>
        </div>

        {/* Percent / Duration Segmented Toggle */}
        <div className="inline-flex items-center self-start sm:self-auto rounded-xl bg-slate-100 p-1 border border-slate-200/70">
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

      {/* Table */}
      {loading ? (
        <div className="flex h-48 items-center justify-center rounded-xl border border-slate-100 bg-slate-50/50">
          <div className="flex items-center gap-2 text-xs font-medium text-slate-500">
            <RefreshCw className="h-4 w-4 animate-spin text-orange-500" />
            <span>{isMultiDay ? 'Loading daily average behavior logs…' : 'Loading hourly behavior logs…'}</span>
          </div>
        </div>
      ) : error ? (
        <div className="rounded-xl border border-rose-200 bg-rose-50/60 px-4 py-3 text-xs text-rose-700">
          Could not load behavior logs ({error}).
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[680px] border-collapse text-left text-xs">
            <thead>
              <tr className="text-[11px] font-semibold text-slate-500 border-b border-slate-100">
                <th className="py-2.5 pr-4 font-semibold w-32">{isMultiDay ? 'Date' : 'Hour'}</th>
                <th className="py-2.5 px-3 font-semibold">Feeding</th>
                <th className="py-2.5 px-3 font-semibold">Drinking</th>
                <th className="py-2.5 px-3 font-semibold">Isolation</th>
                <th className="py-2.5 px-3 font-semibold">Reduced movement</th>
                <th className="py-2.5 pl-3 font-semibold text-right sm:text-left w-40">Video integrity</th>
              </tr>
            </thead>
            <tbody>
              {isMultiDay
                ? dayRows.map((row) => {
                    const isIntact = row.integrity === 'intact';
                    const metrics = isIntact
                      ? row.birds[selectedBirdId] ||
                        (selectedBirdId === 'all_chicken' ? row.birds['all_chicken'] : undefined)
                      : undefined;
                    return (
                      <tr
                        key={row.date}
                        className="border-b border-slate-100 last:border-b-0 hover:bg-slate-50/70 transition-colors"
                      >
                        <td className="py-3 pr-4 font-semibold text-slate-800 whitespace-nowrap">
                          {formatDateMedium(row.date)}
                        </td>
                        <td className="py-3 px-3 whitespace-nowrap">
                          {renderMetricValue(metrics, 'feedingPct', 'feedingS')}
                        </td>
                        <td className="py-3 px-3 whitespace-nowrap">
                          {renderMetricValue(metrics, 'drinkingPct', 'drinkingS')}
                        </td>
                        <td className="py-3 px-3 whitespace-nowrap">
                          {renderMetricValue(
                            metrics,
                            'isolationPct',
                            'isolationS',
                            metrics?.isolationAboveNormal,
                          )}
                        </td>
                        <td className="py-3 px-3 whitespace-nowrap">
                          {renderMetricValue(
                            metrics,
                            'reducedMovementPct',
                            'reducedMovementS',
                            metrics?.reducedMovementAboveNormal,
                          )}
                        </td>
                        <td className="py-3 pl-3 text-right sm:text-left whitespace-nowrap">
                          {renderIntegrityBadge(row.integrity, row.videoCount)}
                        </td>
                      </tr>
                    );
                  })
                : PERIOD_GROUPS.map((group) => (
                    <React.Fragment key={group.key}>
                      <tr>
                        <td colSpan={6} className="pt-2 pb-1">
                          <div className="rounded-lg bg-slate-100/90 py-2 text-center text-[11px] font-bold tracking-wider text-slate-600 uppercase">
                            {group.key}
                          </div>
                        </td>
                      </tr>
                      {group.hours.map((h) => {
                        const row = rowByHour.get(h);
                        const integrity = row?.integrity || 'unavailable';
                        const isIntact = integrity === 'intact';
                        const metrics = isIntact
                          ? row?.birds[selectedBirdId] ||
                            (selectedBirdId === 'all_chicken' ? row?.birds['all_chicken'] : undefined)
                          : undefined;

                        return (
                          <tr
                            key={h}
                            className="border-b border-slate-100 last:border-b-0 hover:bg-slate-50/70 transition-colors"
                          >
                            <td className="py-3 pr-4 font-medium text-slate-700 whitespace-nowrap">
                              {row?.hourLabel || formatHourFallback(h)}
                            </td>
                            <td className="py-3 px-3 whitespace-nowrap">
                              {renderMetricValue(metrics, 'feedingPct', 'feedingS')}
                            </td>
                            <td className="py-3 px-3 whitespace-nowrap">
                              {renderMetricValue(metrics, 'drinkingPct', 'drinkingS')}
                            </td>
                            <td className="py-3 px-3 whitespace-nowrap">
                              {renderMetricValue(
                                metrics,
                                'isolationPct',
                                'isolationS',
                                metrics?.isolationAboveNormal,
                              )}
                            </td>
                            <td className="py-3 px-3 whitespace-nowrap">
                              {renderMetricValue(
                                metrics,
                                'reducedMovementPct',
                                'reducedMovementS',
                                metrics?.reducedMovementAboveNormal,
                              )}
                            </td>
                            <td className="py-3 pl-3 text-right sm:text-left whitespace-nowrap">
                              {renderIntegrityBadge(integrity)}
                            </td>
                          </tr>
                        );
                      })}
                    </React.Fragment>
                  ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Footer Note */}
      <p className="pt-1 text-[11px] text-slate-400">
        {isMultiDay
          ? 'Showing daily average per hour for each recorded date. Switch to Specific Day for the 7 AM–5 PM hourly breakdown.'
          : '— indicates data are unavailable.'}
      </p>
    </div>
  );
}
