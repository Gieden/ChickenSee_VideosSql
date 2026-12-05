'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type {
  DailyBehaviorLogRow,
  HourlyBehaviorLogRow,
  HourlyBirdMetrics,
} from '@/app/api/behavior-results/hourly/route';
import { fetchHourlyBehaviorData } from '@/lib/hourly-behavior-client';
import { getBirdBehavioralThreshold } from '@/lib/behavioral-thresholds';

interface HourlyBehaviorLogsCardProps {
  selectedBirdId: string;
  selectedBirdName: string;
  activeDates: string[];
  activeRangeDescription?: string;
  refreshVersion?: number;
}

const PERIOD_GROUPS: Array<{ key: 'MORNING' | 'MID-DAY' | 'AFTERNOON'; hours: number[] }> = [
  { key: 'MORNING', hours: [7, 8, 9] },
  { key: 'MID-DAY', hours: [10, 11, 12, 13] },
  { key: 'AFTERNOON', hours: [14, 15, 16, 17] },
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
  refreshVersion = 0,
}: HourlyBehaviorLogsCardProps) {
  const isMultiDay = activeDates.length > 1;
  const datesKey = useMemo(() => [...activeDates].sort().join(','), [activeDates]);
  const [unitMode, setUnitMode] = useState<'percent' | 'duration'>('percent');
  const [hourRows, setHourRows] = useState<HourlyBehaviorLogRow[]>([]);
  const [dayRows, setDayRows] = useState<DailyBehaviorLogRow[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const lastRefreshRef = useRef<number>(refreshVersion);

  useEffect(() => {
    if (!datesKey) {
      setHourRows([]);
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
          needHours: !isMultiDay,
          forceRefresh: isManualRefresh,
        });
        if (cancelled) return;
        setHourRows(data.hours);
        setDayRows(data.days);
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
  }, [datesKey, isMultiDay, refreshVersion]);

  const rowByHour = useMemo(() => {
    const map = new Map<number, HourlyBehaviorLogRow>();
    for (const r of hourRows) map.set(r.hour, r);
    return map;
  }, [hourRows]);

  // Compute overall summary metrics across all available rows in the active date / range
  const overallSummary = useMemo(() => {
    const sourceRows = isMultiDay ? dayRows : hourRows;
    const activeMetrics: HourlyBirdMetrics[] = [];
    for (const r of sourceRows) {
      if (r.integrity !== 'intact') continue;
      const m =
        r.birds[selectedBirdId] ||
        (selectedBirdId === 'all_chicken' ? r.birds['all_chicken'] : undefined);
      if (m) activeMetrics.push(m);
    }
    if (activeMetrics.length === 0) return null;

    const avgRaw = (fn: (m: HourlyBirdMetrics) => number) =>
      activeMetrics.reduce((s, m) => s + fn(m), 0) / activeMetrics.length;
    const avg1 = (fn: (m: HourlyBirdMetrics) => number) =>
      Math.round(avgRaw(fn) * 10) / 10;
    const avgInt = (fn: (m: HourlyBirdMetrics) => number) =>
      Math.round(activeMetrics.reduce((s, m) => s + fn(m), 0) / activeMetrics.length);

    const feedingPct = avg1((m) => m.feedingPct);
    const drinkingPct = avg1((m) => m.drinkingPct);
    const isolationPct = avg1((m) => m.isolationPct);
    const reducedMovementPct = avg1((m) => m.reducedMovementPct);

    const feedingS = avgInt((m) => m.feedingS);
    const drinkingS = avgInt((m) => m.drinkingS);
    const isolationS = avgInt((m) => m.isolationS);
    const reducedMovementS = avgInt((m) => m.reducedMovementS);

    // Day-level flagging basis: strictly requires 2 consecutive abnormal hours in Morning (7 AM–12 PM)
    // AND 2 consecutive abnormal hours in Afternoon (12 PM–5 PM) on at least one day in the selected range.
    const activeDayMetrics: HourlyBirdMetrics[] = [];
    let hasSufficientData = false;
    for (const d of dayRows) {
      if (d.integrity !== 'intact') continue;
      if (d.hasSufficientData) hasSufficientData = true;
      const dm =
        d.birds[selectedBirdId] ||
        (selectedBirdId === 'all_chicken' ? d.birds['all_chicken'] : undefined);
      if (dm) activeDayMetrics.push(dm);
    }

    const feedingBelow = hasSufficientData && activeDayMetrics.some((m) => m.feedingBelowNormal);
    const drinkingBelow = hasSufficientData && activeDayMetrics.some((m) => m.drinkingBelowNormal);
    const isolationAbove = hasSufficientData && activeDayMetrics.some((m) => m.isolationAboveNormal);
    const reducedMovementAbove = hasSufficientData && activeDayMetrics.some((m) => m.reducedMovementAboveNormal);
    const threshold = getBirdBehavioralThreshold(selectedBirdId);

    const belowNames: string[] = [];
    if (feedingBelow) belowNames.push('Feeding');
    if (drinkingBelow) belowNames.push('Drinking');
    const aboveNames: string[] = [];
    if (isolationAbove) aboveNames.push('Isolation');
    if (reducedMovementAbove) aboveNames.push('Reduced movement');
    const flaggedNames = [...belowNames, ...aboveNames];

    return {
      feedingPct,
      drinkingPct,
      isolationPct,
      reducedMovementPct,
      feedingS,
      drinkingS,
      isolationS,
      reducedMovementS,
      hasSufficientData,
      feedingBelow,
      drinkingBelow,
      isolationAbove,
      reducedMovementAbove,
      threshold,
      belowNames,
      aboveNames,
      flaggedNames,
    };
  }, [isMultiDay, dayRows, hourRows, selectedBirdId]);

  const renderMetricValue = (
    metrics: HourlyBirdMetrics | undefined,
    pctKey: 'feedingPct' | 'drinkingPct' | 'isolationPct' | 'reducedMovementPct',
    secKey: 'feedingS' | 'drinkingS' | 'isolationS' | 'reducedMovementS',
    flagState?: 'above' | 'below' | null,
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
        {flagState === 'above' && (
          <span className="inline-flex items-center rounded-full bg-amber-100/90 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800">
            Above normal
          </span>
        )}
        {flagState === 'below' && (
          <span className="inline-flex items-center rounded-full bg-amber-100/90 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800">
            Below normal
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
    <div className="rounded-2xl border border-slate-200/90 bg-white p-5 sm:p-6 shadow-sm space-y-6">
      {/* Top Bird Behavior Summary Block (No date sorter — synced with main filter) */}
      {!loading && !error && overallSummary && (
        <div className="space-y-4 border-b border-slate-100 pb-6">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
            <div>
              <h3 className="text-base font-bold text-slate-900 tracking-tight">
                {selectedBirdName}
              </h3>
              <p className="mt-0.5 text-xs text-slate-600">
                {!overallSummary.hasSufficientData ? (
                  <>
                    Insufficient hourly coverage to evaluate normal vs. abnormal status (requires at least 2 consecutive hours in Morning 7 AM–12 PM and 2 consecutive hours in Afternoon 12 PM–5 PM).
                  </>
                ) : overallSummary.flaggedNames.length === 0 ? (
                  <>All monitored behaviors (feeding, drinking, isolation, and movement) are within normal range.</>
                ) : (
                  <>
                    {overallSummary.belowNames.length > 0 && (
                      <>
                        <span className="font-bold text-slate-800">
                          {overallSummary.belowNames.join(' and ')}
                        </span>{' '}
                        {overallSummary.belowNames.length === 1 ? 'is' : 'are'} at or below baseline (P5).{' '}
                      </>
                    )}
                    {overallSummary.aboveNames.length > 0 && (
                      <>
                        <span className="font-bold text-slate-800">
                          {overallSummary.aboveNames.join(' and ')}
                        </span>{' '}
                        {overallSummary.aboveNames.length === 1 ? 'is' : 'are'} above baseline (P95).{' '}
                      </>
                    )}
                    Other monitored behaviors are within normal range.
                  </>
                )}
              </p>
            </div>

            {!overallSummary.hasSufficientData ? (
              <span className="inline-flex self-start items-center rounded-full bg-slate-100 px-3 py-1 text-xs font-semibold text-slate-600 whitespace-nowrap">
                Insufficient data
              </span>
            ) : overallSummary.flaggedNames.length > 0 ? (
              <span className="inline-flex self-start items-center rounded-full bg-amber-100/90 px-3 py-1 text-xs font-semibold text-amber-800 whitespace-nowrap">
                {overallSummary.flaggedNames.length}{' '}
                {overallSummary.flaggedNames.length === 1 ? 'item' : 'items'} to check
              </span>
            ) : (
              <span className="inline-flex self-start items-center rounded-full bg-emerald-100/80 px-3 py-1 text-xs font-semibold text-emerald-700 whitespace-nowrap">
                All normal
              </span>
            )}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {/* Time feeding */}
            <div
              title={`Lower baseline threshold (P5): ≤ ${overallSummary.threshold.feedingAtOrBelowPct.toFixed(3)}%`}
              className={`rounded-xl border p-4 ${
                overallSummary.feedingBelow
                  ? 'border-amber-200/90 bg-amber-50/50'
                  : 'border-slate-200/80 bg-slate-50/40'
              }`}
            >
              <p className="text-xs font-medium text-slate-500">Time feeding</p>
              <p className="mt-1.5 text-2xl font-bold text-slate-900 tabular-nums">
                {unitMode === 'percent'
                  ? `${overallSummary.feedingPct.toFixed(1)} %`
                  : formatDurationCompact(overallSummary.feedingS)}
              </p>
              {!overallSummary.hasSufficientData ? (
                <span className="mt-2 inline-flex items-center rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-semibold text-slate-600">
                  Insufficient data
                </span>
              ) : overallSummary.feedingBelow ? (
                <span className="mt-2 inline-flex items-center rounded-full bg-amber-100/90 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800">
                  Below normal range
                </span>
              ) : (
                <span className="mt-2 inline-flex items-center rounded-full bg-emerald-100/80 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700">
                  Normal
                </span>
              )}
            </div>

            {/* Time drinking */}
            <div
              title={`Lower baseline threshold (P5): ≤ ${overallSummary.threshold.drinkingAtOrBelowPct.toFixed(3)}%`}
              className={`rounded-xl border p-4 ${
                overallSummary.drinkingBelow
                  ? 'border-amber-200/90 bg-amber-50/50'
                  : 'border-slate-200/80 bg-slate-50/40'
              }`}
            >
              <p className="text-xs font-medium text-slate-500">Time drinking</p>
              <p className="mt-1.5 text-2xl font-bold text-slate-900 tabular-nums">
                {unitMode === 'percent'
                  ? `${overallSummary.drinkingPct.toFixed(1)} %`
                  : formatDurationCompact(overallSummary.drinkingS)}
              </p>
              {!overallSummary.hasSufficientData ? (
                <span className="mt-2 inline-flex items-center rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-semibold text-slate-600">
                  Insufficient data
                </span>
              ) : overallSummary.drinkingBelow ? (
                <span className="mt-2 inline-flex items-center rounded-full bg-amber-100/90 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800">
                  Below normal range
                </span>
              ) : (
                <span className="mt-2 inline-flex items-center rounded-full bg-emerald-100/80 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700">
                  Normal
                </span>
              )}
            </div>

            {/* Time isolated */}
            <div
              title={`Upper baseline threshold (P95): > ${overallSummary.threshold.isolationAbovePct.toFixed(3)}%`}
              className={`rounded-xl border p-4 ${
                overallSummary.isolationAbove
                  ? 'border-amber-200/90 bg-amber-50/50'
                  : 'border-slate-200/80 bg-slate-50/40'
              }`}
            >
              <p className="text-xs font-medium text-slate-500">Time isolated</p>
              <p className="mt-1.5 text-2xl font-bold text-slate-900 tabular-nums">
                {unitMode === 'percent'
                  ? `${overallSummary.isolationPct.toFixed(1)} %`
                  : formatDurationCompact(overallSummary.isolationS)}
              </p>
              {!overallSummary.hasSufficientData ? (
                <span className="mt-2 inline-flex items-center rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-semibold text-slate-600">
                  Insufficient data
                </span>
              ) : overallSummary.isolationAbove ? (
                <span className="mt-2 inline-flex items-center rounded-full bg-amber-100/90 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800">
                  Above normal range
                </span>
              ) : (
                <span className="mt-2 inline-flex items-center rounded-full bg-emerald-100/80 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700">
                  Normal
                </span>
              )}
            </div>

            {/* Time reduced movement */}
            <div
              title={`Upper baseline threshold (P95): > ${overallSummary.threshold.inactivityAbovePct.toFixed(3)}%`}
              className={`rounded-xl border p-4 ${
                overallSummary.reducedMovementAbove
                  ? 'border-amber-200/90 bg-amber-50/50'
                  : 'border-slate-200/80 bg-slate-50/40'
              }`}
            >
              <p className="text-xs font-medium text-slate-500">Time reduced movement</p>
              <p className="mt-1.5 text-2xl font-bold text-slate-900 tabular-nums">
                {unitMode === 'percent'
                  ? `${overallSummary.reducedMovementPct.toFixed(1)} %`
                  : formatDurationCompact(overallSummary.reducedMovementS)}
              </p>
              {!overallSummary.hasSufficientData ? (
                <span className="mt-2 inline-flex items-center rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-semibold text-slate-600">
                  Insufficient data
                </span>
              ) : overallSummary.reducedMovementAbove ? (
                <span className="mt-2 inline-flex items-center rounded-full bg-amber-100/90 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800">
                  Above normal range
                </span>
              ) : (
                <span className="mt-2 inline-flex items-center rounded-full bg-emerald-100/80 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700">
                  Normal
                </span>
              )}
            </div>
          </div>

          <p className="text-[11px] text-slate-500">
            Thresholds ({overallSummary.threshold.shortId}): Feeding ≤ {overallSummary.threshold.feedingAtOrBelowPct.toFixed(3)}%, Drinking ≤ {overallSummary.threshold.drinkingAtOrBelowPct.toFixed(3)}%, Isolation &gt; {overallSummary.threshold.isolationAbovePct.toFixed(3)}%, Inactivity &gt; {overallSummary.threshold.inactivityAbovePct.toFixed(3)}%. Flagging requires 2 consecutive abnormal hours in Morning (7 AM–12 PM) and 2 consecutive abnormal hours in Afternoon (12 PM–5 PM).
          </p>
        </div>
      )}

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
                          {renderMetricValue(
                            metrics,
                            'feedingPct',
                            'feedingS',
                            metrics?.feedingBelowNormal ? 'below' : null,
                          )}
                        </td>
                        <td className="py-3 px-3 whitespace-nowrap">
                          {renderMetricValue(
                            metrics,
                            'drinkingPct',
                            'drinkingS',
                            metrics?.drinkingBelowNormal ? 'below' : null,
                          )}
                        </td>
                        <td className="py-3 px-3 whitespace-nowrap">
                          {renderMetricValue(
                            metrics,
                            'isolationPct',
                            'isolationS',
                            metrics?.isolationAboveNormal ? 'above' : null,
                          )}
                        </td>
                        <td className="py-3 px-3 whitespace-nowrap">
                          {renderMetricValue(
                            metrics,
                            'reducedMovementPct',
                            'reducedMovementS',
                            metrics?.reducedMovementAboveNormal ? 'above' : null,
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
                              {renderMetricValue(
                                metrics,
                                'feedingPct',
                                'feedingS',
                                metrics?.feedingBelowNormal ? 'below' : null,
                              )}
                            </td>
                            <td className="py-3 px-3 whitespace-nowrap">
                              {renderMetricValue(
                                metrics,
                                'drinkingPct',
                                'drinkingS',
                                metrics?.drinkingBelowNormal ? 'below' : null,
                              )}
                            </td>
                            <td className="py-3 px-3 whitespace-nowrap">
                              {renderMetricValue(
                                metrics,
                                'isolationPct',
                                'isolationS',
                                metrics?.isolationAboveNormal ? 'above' : null,
                              )}
                            </td>
                            <td className="py-3 px-3 whitespace-nowrap">
                              {renderMetricValue(
                                metrics,
                                'reducedMovementPct',
                                'reducedMovementS',
                                metrics?.reducedMovementAboveNormal ? 'above' : null,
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
