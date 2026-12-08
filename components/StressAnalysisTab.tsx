'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Calendar,
  CheckCircle2,
  Droplets,
  Info,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Thermometer,
  Volume2,
  Wind,
} from 'lucide-react';
import type { DailyBehaviorLogRow, HourlyBirdMetrics } from '@/app/api/behavior-results/hourly/route';
import { fetchHourlyBehaviorData, clearHourlyBehaviorClientCache } from '@/lib/hourly-behavior-client';
import {
  BIRD_BEHAVIORAL_THRESHOLDS,
  ENVIRONMENTAL_BEHAVIOR_CORRELATIONS,
  buildPotentialStressAnalysis,
  formatCorrelationR,
  type CorrelationEnvParam,
  type PotentialStressReason,
} from '@/lib/behavioral-thresholds';
import { formatLongDay, formatRange, formatShortDay } from '@/lib/date-range';

interface BirdDef {
  id: string;
  name: string;
  shortId: string;
  dotHex: string;
}

const FLOCK: BirdDef[] = [
  { id: 'hen1_yellow', name: 'Hen 1 (Yellow)', shortId: 'H1', dotHex: '#eab308' },
  { id: 'hen2_blue', name: 'Hen 2 (Blue)', shortId: 'H2', dotHex: '#2563eb' },
  { id: 'hen3_red', name: 'Hen 3 (Red)', shortId: 'H3', dotHex: '#dc2626' },
  { id: 'hen4_white', name: 'Hen 4 (White)', shortId: 'H4', dotHex: '#cbd5e1' },
  { id: 'hen5_yellowgreen', name: 'Hen 5 (Yellow-green)', shortId: 'H5', dotHex: '#84cc16' },
  { id: 'rooster', name: 'Rooster', shortId: 'R1', dotHex: '#b91c1c' },
];

interface DayEnvReading {
  temp: number | null;
  humidity: number | null;
  ammonia: number | null;
  sound: number | null;
}

interface StressDetectionCase {
  key: string;
  bird: BirdDef;
  date: string;
  flaggedBehaviors: string[];
  metrics: HourlyBirdMetrics;
  env: DayEnvReading;
  reasons: PotentialStressReason[];
}

interface StressAnalysisTabProps {
  isActive?: boolean;
  onInspectBird?: (birdId: string, date?: string | null) => void;
}

function envIcon(param: CorrelationEnvParam) {
  switch (param) {
    case 'temperature':
      return <Thermometer className="h-3.5 w-3.5 text-orange-600 shrink-0" />;
    case 'humidity':
      return <Droplets className="h-3.5 w-3.5 text-sky-600 shrink-0" />;
    case 'ammonia':
      return <Wind className="h-3.5 w-3.5 text-emerald-600 shrink-0" />;
    case 'sound':
      return <Volume2 className="h-3.5 w-3.5 text-violet-600 shrink-0" />;
  }
}

export default function StressAnalysisTab({ isActive = true, onInspectBird }: StressAnalysisTabProps) {
  const [availableDates, setAvailableDates] = useState<string[]>([]);
  const [sensorByDate, setSensorByDate] = useState<Record<string, DayEnvReading>>({});
  const [dayRows, setDayRows] = useState<DailyBehaviorLogRow[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [filterMode, setFilterMode] = useState<'all' | 'single'>('all');
  const [selectedDate, setSelectedDate] = useState<string>('');
  const [selectedBirdFilter, setSelectedBirdFilter] = useState<string>('all');
  const [refreshNonce, setRefreshNonce] = useState<number>(0);

  const loadData = useCallback(async (forceRefresh = false) => {
    setLoading(true);
    setError(null);
    try {
      if (forceRefresh) {
        clearHourlyBehaviorClientCache();
      }
      const res = await fetch(
        forceRefresh ? `/api/behavior-results?refresh=true&t=${Date.now()}` : '/api/behavior-results',
        { cache: forceRefresh ? 'no-store' : 'default' },
      );
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || `Failed to load behavior telemetry (${res.status})`);
      }

      const intervals = Array.isArray(data.intervals) ? data.intervals : [];
      const dates = Array.from<string>(
        new Set([
          ...(Array.isArray(data.availableDates) ? data.availableDates : []),
          ...intervals.map((iv: { date?: string }) => iv.date).filter(Boolean),
        ]),
      ).sort();

      // Compute per-date average sensor readings
      const envAccum: Record<string, { t: number[]; h: number[]; a: number[]; s: number[] }> = {};
      for (const iv of intervals) {
        if (!iv?.date) continue;
        const acc = (envAccum[iv.date] ||= { t: [], h: [], a: [], s: [] });
        if (iv.tempC != null && Number.isFinite(iv.tempC)) acc.t.push(iv.tempC);
        if (iv.humidityPct != null && Number.isFinite(iv.humidityPct)) acc.h.push(iv.humidityPct);
        if (iv.ammoniaPpm != null && Number.isFinite(iv.ammoniaPpm)) acc.a.push(iv.ammoniaPpm);
        if (iv.soundDb != null && Number.isFinite(iv.soundDb)) acc.s.push(iv.soundDb);
      }
      const avg = (arr: number[], dec: number) => {
        if (!arr.length) return null;
        const m = arr.reduce((x, y) => x + y, 0) / arr.length;
        const f = Math.pow(10, dec);
        return Math.round(m * f) / f;
      };
      const envMap: Record<string, DayEnvReading> = {};
      for (const [d, acc] of Object.entries(envAccum)) {
        envMap[d] = {
          temp: avg(acc.t, 1),
          humidity: avg(acc.h, 1),
          ammonia: avg(acc.a, 5),
          sound: avg(acc.s, 1),
        };
      }

      setAvailableDates(dates);
      setSensorByDate(envMap);
      setSelectedDate((prev) => (prev && dates.includes(prev) ? prev : dates[dates.length - 1] || ''));

      if (dates.length > 0) {
        const hourlyData = await fetchHourlyBehaviorData(dates, {
          needHours: false,
          forceRefresh,
        });
        setDayRows(hourlyData.days || []);
      } else {
        setDayRows([]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load stress analysis data.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData(refreshNonce > 0);
  }, [loadData, refreshNonce]);

  const activeDayRows = useMemo(() => {
    if (filterMode === 'single' && selectedDate) {
      return dayRows.filter((d) => d.date === selectedDate);
    }
    return dayRows;
  }, [dayRows, filterMode, selectedDate]);

  // Evaluate every bird × active day using Table 4.3 P5/P95 + 2-consecutive AM/PM persistence + correlation matrix
  const { allCases, birdSummaries, sufficientDayCount, topFactor } = useMemo(() => {
    const cases: StressDetectionCase[] = [];
    const factorCounts: Record<string, number> = {};
    let sufficientDays = 0;

    for (const day of activeDayRows) {
      if (day.integrity === 'intact' && day.hasSufficientData) {
        sufficientDays += 1;
      }
    }

    const summaries = FLOCK.map((bird) => {
      const birdMetrics: Array<{ date: string; hasSufficientData: boolean; m: HourlyBirdMetrics }> = [];
      const flaggedDates: string[] = [];

      for (const day of activeDayRows) {
        if (day.integrity !== 'intact') continue;
        const m = day.birds[bird.id];
        if (!m) continue;
        birdMetrics.push({ date: day.date, hasSufficientData: Boolean(day.hasSufficientData), m });

        if (!day.hasSufficientData) continue;
        const env: DayEnvReading = sensorByDate[day.date] || {
          temp: null,
          humidity: null,
          ammonia: null,
          sound: null,
        };
        const analysis = buildPotentialStressAnalysis({
          birdName: bird.name,
          hasSufficientData: true,
          feedingFlagged: m.feedingBelowNormal,
          drinkingFlagged: m.drinkingBelowNormal,
          isolationFlagged: m.isolationAboveNormal,
          inactivityFlagged: m.reducedMovementAboveNormal,
          tempC: env.temp,
          humidityPct: env.humidity,
          ammoniaPpm: env.ammonia,
          soundDb: env.sound,
        });

        if (analysis.hasPotentialStress) {
          flaggedDates.push(day.date);
          const flaggedBehaviors: string[] = [];
          if (m.feedingBelowNormal) flaggedBehaviors.push('Reduced Feeding');
          if (m.drinkingBelowNormal) flaggedBehaviors.push('Reduced Drinking');
          if (m.isolationAboveNormal) flaggedBehaviors.push('Social Isolation');
          if (m.reducedMovementAboveNormal) flaggedBehaviors.push('Reduced Movement');

          for (const r of analysis.reasons) {
            factorCounts[r.envLabel] = (factorCounts[r.envLabel] || 0) + 1;
          }

          cases.push({
            key: `${bird.id}:${day.date}`,
            bird,
            date: day.date,
            flaggedBehaviors,
            metrics: m,
            env,
            reasons: analysis.reasons,
          });
        }
      }

      const avg = (fn: (m: HourlyBirdMetrics) => number) =>
        birdMetrics.length > 0
          ? Math.round((birdMetrics.reduce((s, x) => s + fn(x.m), 0) / birdMetrics.length) * 10) / 10
          : null;

      const hasSufficientData = birdMetrics.some((x) => x.hasSufficientData);
      const sortedFlagged = [...flaggedDates].sort();

      return {
        bird,
        threshold: BIRD_BEHAVIORAL_THRESHOLDS[bird.id],
        hasSufficientData,
        flaggedDates: sortedFlagged,
        latestFlaggedDate: sortedFlagged.length ? sortedFlagged[sortedFlagged.length - 1] : null,
        feedingPct: avg((m) => m.feedingPct),
        drinkingPct: avg((m) => m.drinkingPct),
        isolationPct: avg((m) => m.isolationPct),
        reducedMovementPct: avg((m) => m.reducedMovementPct),
      };
    });

    // Sort cases newest date first, then flock order
    cases.sort((a, b) => b.date.localeCompare(a.date));

    const topEnvEntry = Object.entries(factorCounts).sort((a, b) => b[1] - a[1])[0];

    return {
      allCases: cases,
      birdSummaries: summaries,
      sufficientDayCount: sufficientDays,
      topFactor: topEnvEntry ? topEnvEntry[0] : 'None',
    };
  }, [activeDayRows, sensorByDate]);

  const filteredCases = useMemo(() => {
    if (selectedBirdFilter === 'all') return allCases;
    return allCases.filter((c) => c.bird.id === selectedBirdFilter);
  }, [allCases, selectedBirdFilter]);

  const affectedBirdsCount = useMemo(
    () => birdSummaries.filter((b) => b.flaggedDates.length > 0).length,
    [birdSummaries],
  );

  const earliestDate = availableDates[0] || '';
  const latestDate = availableDates[availableDates.length - 1] || '';

  return (
    <div className="space-y-6 text-slate-800" data-active={isActive ? 'true' : 'false'}>
      {/* ── HEADER & DATE FILTER ───────────────────────────────────────────── */}
      <div className="rounded-2xl border border-slate-200/90 bg-white p-5 sm:p-6 shadow-sm space-y-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-100 text-amber-700">
              <ShieldAlert className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-lg font-bold tracking-tight text-slate-900">
                Potential Stress-Related Behavior Analysis
              </h2>
              <p className="mt-0.5 text-xs text-slate-500">
                Flags chickens exceeding individual Table 4.3 P5/P95 thresholds for 2+ consecutive Morning and 2+ consecutive Afternoon hours, paired with pen environmental correlations.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setRefreshNonce((n) => n + 1)}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              {loading ? 'Analyzing…' : 'Refresh'}
            </button>

            <button
              type="button"
              onClick={() => setFilterMode('all')}
              className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold transition ${
                filterMode === 'all'
                  ? 'bg-orange-600 text-white shadow-sm'
                  : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>
                {availableDates.length > 1
                  ? `All Recorded Dates · ${formatShortDay(earliestDate)} – ${formatShortDay(latestDate)}`
                  : 'All Recorded Dates'}
              </span>
            </button>

            <div className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-2.5 py-1 text-xs">
              <Calendar className="h-3.5 w-3.5 text-orange-500 shrink-0" />
              <select
                aria-label="Filter stress analysis by specific date"
                value={filterMode === 'single' ? selectedDate : ''}
                onChange={(e) => {
                  if (!e.target.value) {
                    setFilterMode('all');
                  } else {
                    setSelectedDate(e.target.value);
                    setFilterMode('single');
                  }
                }}
                className="bg-transparent text-xs font-semibold text-slate-700 focus:outline-none"
              >
                <option value="">Specific Day…</option>
                {[...availableDates].reverse().map((d) => (
                  <option key={d} value={d}>
                    {formatLongDay(d)}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>

        {/* Bird Filter Pills */}
        <div className="flex flex-wrap items-center gap-1.5 border-t border-slate-100 pt-3">
          <button
            type="button"
            onClick={() => setSelectedBirdFilter('all')}
            className={`rounded-lg px-3 py-1 text-xs font-semibold transition ${
              selectedBirdFilter === 'all'
                ? 'bg-orange-600 text-white shadow-xs'
                : 'border border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100'
            }`}
          >
            All Birds ({allCases.length})
          </button>
          {FLOCK.map((bird) => {
            const count = allCases.filter((c) => c.bird.id === bird.id).length;
            const active = selectedBirdFilter === bird.id;
            return (
              <button
                key={bird.id}
                type="button"
                onClick={() => setSelectedBirdFilter(bird.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 text-xs font-semibold transition ${
                  active
                    ? 'border border-orange-300 bg-orange-50 text-orange-800'
                    : 'border border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                }`}
              >
                <span className="h-2 w-2 rounded-full shrink-0" style={{ backgroundColor: bird.dotHex }} />
                <span>{bird.name}</span>
                {count > 0 && (
                  <span className="rounded-full bg-amber-100 px-1.5 py-0.2 text-[10px] font-bold text-amber-800">
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* ── 4 SUMMARY KPI CARDS ────────────────────────────────────────────── */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div
          className={`rounded-2xl border p-4 shadow-xs ${
            allCases.length > 0
              ? 'border-amber-200/90 bg-amber-50/50'
              : 'border-emerald-200/90 bg-emerald-50/40'
          }`}
        >
          <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
            Potential Stress Cases
          </p>
          <p
            className={`mt-1.5 text-2xl font-extrabold tabular-nums ${
              allCases.length > 0 ? 'text-amber-800' : 'text-emerald-700'
            }`}
          >
            {loading ? '—' : allCases.length}
          </p>
          <p className="mt-1 text-[11px] text-slate-500">
            {allCases.length > 0
              ? 'Flagged bird-day detections requiring review'
              : 'No stress-related behavior detected'}
          </p>
        </div>

        <div className="rounded-2xl border border-slate-200/90 bg-white p-4 shadow-xs">
          <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
            Birds Affected
          </p>
          <p className="mt-1.5 text-2xl font-extrabold text-slate-900 tabular-nums">
            {loading ? '—' : `${affectedBirdsCount} / ${FLOCK.length}`}
          </p>
          <p className="mt-1 text-[11px] text-slate-500">
            {affectedBirdsCount === 0
              ? 'All 6 designated birds within normal range'
              : `${FLOCK.length - affectedBirdsCount} birds completely normal`}
          </p>
        </div>

        <div className="rounded-2xl border border-slate-200/90 bg-white p-4 shadow-xs">
          <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
            Evaluated Days
          </p>
          <p className="mt-1.5 text-2xl font-extrabold text-slate-900 tabular-nums">
            {loading ? '—' : `${sufficientDayCount} / ${activeDayRows.length}`}
          </p>
          <p className="mt-1 text-[11px] text-slate-500">
            Days with ≥2 consecutive AM &amp; ≥2 PM hours
          </p>
        </div>

        <div className="rounded-2xl border border-slate-200/90 bg-white p-4 shadow-xs">
          <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
            Top Associated Factor
          </p>
          <p className="mt-1.5 text-2xl font-extrabold text-slate-900 truncate">
            {loading ? '—' : topFactor}
          </p>
          <p className="mt-1 text-[11px] text-slate-500">
            Most frequent correlated pen condition
          </p>
        </div>
      </div>

      {/* ── MAIN RESULTS: DETECTED POTENTIAL STRESS-RELATED BEHAVIOR CARDS ── */}
      {loading ? (
        <div className="flex h-44 items-center justify-center rounded-2xl border border-slate-200/90 bg-white shadow-xs">
          <div className="flex items-center gap-2 text-xs font-semibold text-slate-500">
            <RefreshCw className="h-4 w-4 animate-spin text-orange-500" />
            <span>Evaluating potential stress-related behavior across recorded days…</span>
          </div>
        </div>
      ) : error ? (
        <div className="rounded-2xl border border-rose-200 bg-rose-50/70 p-4 text-xs font-medium text-rose-700">
          Could not load stress analysis ({error}).
        </div>
      ) : filteredCases.length === 0 ? (
        <div className="rounded-2xl border border-emerald-200/90 bg-emerald-50/50 p-6 shadow-xs">
          <div className="flex items-center gap-3.5">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-100 text-emerald-700">
              <CheckCircle2 className="h-5 w-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-emerald-950">
                No Potential Stress-Related Behavior
              </h3>
              <p className="mt-0.5 text-xs text-emerald-800/80">
                {filterMode === 'single' && selectedDate
                  ? `No bird exceeded Table 4.3 thresholds persistently on ${formatLongDay(selectedDate)}.`
                  : availableDates.length > 0
                    ? `No bird met the persistent stress flagging criteria across ${formatRange(earliestDate, latestDate)}.`
                    : 'No recorded dates available yet.'}
              </p>
            </div>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold uppercase tracking-wider text-slate-700">
              Detected Potential Stress Cases ({filteredCases.length})
            </h3>
          </div>

          {filteredCases.map((item) => (
            <div
              key={item.key}
              className="rounded-2xl border border-amber-200/90 bg-amber-50/45 p-5 shadow-xs space-y-4"
            >
              <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div className="flex items-start gap-3">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-100 text-amber-700">
                    <AlertTriangle className="h-5 w-5" />
                  </div>
                  <div>
                    <h4 className="text-base font-bold text-amber-950">
                      Might Be Potential Stress-Related Behavior
                    </h4>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-600">
                      <span className="inline-flex items-center gap-1.5 font-semibold text-slate-800">
                        <span
                          className="h-2.5 w-2.5 rounded-full shrink-0"
                          style={{ backgroundColor: item.bird.dotHex }}
                        />
                        {item.bird.name}
                      </span>
                      <span>·</span>
                      <span className="font-medium">{formatLongDay(item.date)}</span>
                      {item.flaggedBehaviors.map((b) => (
                        <span
                          key={b}
                          className="rounded-full bg-amber-100/90 px-2.5 py-0.5 text-[11px] font-semibold text-amber-900"
                        >
                          {b}
                        </span>
                      ))}
                    </div>
                  </div>
                </div>

                {onInspectBird && (
                  <button
                    type="button"
                    onClick={() => onInspectBird(item.bird.id, item.date)}
                    className="inline-flex shrink-0 items-center gap-1.5 self-start rounded-xl border border-amber-300 bg-white px-3.5 py-1.5 text-xs font-semibold text-amber-900 shadow-2xs transition hover:bg-amber-100/60"
                  >
                    <span>View Detailed Logs</span>
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              {item.reasons.length > 0 && (
                <div className="space-y-2">
                  <p className="text-[11px] font-bold uppercase tracking-wider text-amber-900/80">
                    Possible Reasons
                  </p>
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                    {item.reasons.map((reason, idx) => (
                      <div
                        key={`${item.key}-r-${idx}`}
                        title={`Statistical correlation: r = ${formatCorrelationR(reason.r)}, p = ${reason.p.toFixed(3)}`}
                        className="rounded-xl border border-amber-200/80 bg-white/95 p-4 shadow-2xs space-y-2"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="inline-flex items-center gap-2">
                            {envIcon(reason.envParam)}
                            <span className="text-xs font-bold text-slate-900">{reason.envLabel}</span>
                            <span className="rounded-md bg-slate-100 px-2 py-0.5 font-mono text-xs font-bold text-slate-800">
                              {reason.measuredText}
                            </span>
                          </div>
                          <span
                            className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                              reason.conditionTone === 'warning'
                                ? 'bg-amber-100 text-amber-900'
                                : 'bg-emerald-50 text-emerald-700 border border-emerald-200/70'
                            }`}
                          >
                            {reason.conditionBadge}
                          </span>
                        </div>
                        <p className="text-xs leading-relaxed text-slate-700">
                          {reason.explanation}
                        </p>
                        <p className="rounded-lg bg-slate-50 px-2.5 py-1.5 text-[11px] font-medium text-slate-600">
                          <span className="font-bold text-slate-700">Tip:</span> {reason.actionTip}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* ── FLOCK STRESS STATUS & INDIVIDUAL THRESHOLDS (TABLE 4.3) ────────── */}
      <div className="rounded-2xl border border-slate-200/90 bg-white p-5 sm:p-6 shadow-sm space-y-4">
        <div>
          <h3 className="text-base font-bold text-slate-900">
            Flock Stress Status &amp; Individual Thresholds (Table 4.3)
          </h3>
          <p className="mt-0.5 text-xs text-slate-500">
            Measured averages compared against each bird&apos;s individual P5 (lower) and P95 (upper) baseline thresholds.
          </p>
        </div>

        <div className="overflow-x-auto rounded-xl border border-slate-200/80">
          <table className="w-full min-w-[760px] border-collapse text-left text-xs">
            <thead>
              <tr className="bg-slate-50/90 text-[11px] font-semibold text-slate-500 border-b border-slate-200/80">
                <th className="py-3 pl-4 pr-3">Bird</th>
                <th className="py-3 px-3 text-right">Feeding (P5 ≤)</th>
                <th className="py-3 px-3 text-right">Drinking (P5 ≤)</th>
                <th className="py-3 px-3 text-right">Isolation (P95 &gt;)</th>
                <th className="py-3 px-3 text-right">Reduced Mov. (P95 &gt;)</th>
                <th className="py-3 px-3 text-center">Flagged Days</th>
                <th className="py-3 px-3 text-center">Status</th>
                {onInspectBird && <th className="py-3 pl-3 pr-4 text-right">Action</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {birdSummaries.map((row) => (
                <tr key={row.bird.id} className="hover:bg-orange-50/30 transition-colors">
                  <td className="py-3 pl-4 pr-3 font-semibold text-slate-900 whitespace-nowrap">
                    <span className="inline-flex items-center gap-2">
                      <span
                        className="h-2.5 w-2.5 rounded-full shrink-0"
                        style={{ backgroundColor: row.bird.dotHex }}
                      />
                      <span>{row.bird.name}</span>
                    </span>
                  </td>
                  <td className="py-3 px-3 text-right tabular-nums whitespace-nowrap">
                    <span className="font-semibold text-slate-800">
                      {row.feedingPct !== null ? `${row.feedingPct.toFixed(1)}%` : '—'}
                    </span>
                    <span className="ml-1.5 text-[10px] text-slate-400">
                      ({row.threshold.feedingAtOrBelowPct.toFixed(3)}%)
                    </span>
                  </td>
                  <td className="py-3 px-3 text-right tabular-nums whitespace-nowrap">
                    <span className="font-semibold text-slate-800">
                      {row.drinkingPct !== null ? `${row.drinkingPct.toFixed(1)}%` : '—'}
                    </span>
                    <span className="ml-1.5 text-[10px] text-slate-400">
                      ({row.threshold.drinkingAtOrBelowPct.toFixed(3)}%)
                    </span>
                  </td>
                  <td className="py-3 px-3 text-right tabular-nums whitespace-nowrap">
                    <span className="font-semibold text-slate-800">
                      {row.isolationPct !== null ? `${row.isolationPct.toFixed(1)}%` : '—'}
                    </span>
                    <span className="ml-1.5 text-[10px] text-slate-400">
                      ({row.threshold.isolationAbovePct.toFixed(1)}%)
                    </span>
                  </td>
                  <td className="py-3 px-3 text-right tabular-nums whitespace-nowrap">
                    <span className="font-semibold text-slate-800">
                      {row.reducedMovementPct !== null ? `${row.reducedMovementPct.toFixed(1)}%` : '—'}
                    </span>
                    <span className="ml-1.5 text-[10px] text-slate-400">
                      ({row.threshold.inactivityAbovePct.toFixed(1)}%)
                    </span>
                  </td>
                  <td className="py-3 px-3 text-center font-mono text-xs font-semibold text-slate-700 whitespace-nowrap">
                    {row.flaggedDates.length > 0 ? (
                      <span className="text-amber-800">
                        {row.flaggedDates.length} ({formatShortDay(row.latestFlaggedDate!)})
                      </span>
                    ) : (
                      <span className="text-slate-400">0</span>
                    )}
                  </td>
                  <td className="py-3 px-3 text-center whitespace-nowrap">
                    {!row.hasSufficientData ? (
                      <span className="inline-flex rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-semibold text-slate-600">
                        Insufficient data
                      </span>
                    ) : row.flaggedDates.length > 0 ? (
                      <span className="inline-flex rounded-full bg-amber-100/90 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800">
                        Potential Stress
                      </span>
                    ) : (
                      <span className="inline-flex rounded-full bg-emerald-100/80 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700">
                        Normal
                      </span>
                    )}
                  </td>
                  {onInspectBird && (
                    <td className="py-3 pl-3 pr-4 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => onInspectBird(row.bird.id, row.latestFlaggedDate)}
                        className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 transition hover:border-orange-300 hover:bg-orange-50 hover:text-orange-700"
                      >
                        Inspect
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* ── ENVIRONMENTAL–BEHAVIOR CORRELATION MATRIX REFERENCE ────────────── */}
      <div className="rounded-2xl border border-slate-200/90 bg-white p-5 sm:p-6 shadow-sm space-y-4">
        <div className="flex items-start gap-2.5">
          <Info className="mt-0.5 h-4 w-4 text-orange-500 shrink-0" />
          <div>
            <h3 className="text-base font-bold text-slate-900">
              Environmental–Behavior Correlation Reference
            </h3>
            <p className="mt-0.5 text-xs text-slate-500">
              Empirical Pearson correlation coefficients (r, p-value) linking pen conditions to behavioral changes when a bird is flagged.
            </p>
          </div>
        </div>

        <div className="overflow-x-auto rounded-xl border border-slate-200/80">
          <table className="w-full min-w-[640px] border-collapse text-left text-xs">
            <thead>
              <tr className="bg-slate-50/90 text-[11px] font-semibold text-slate-500 border-b border-slate-200/80">
                <th className="py-2.5 pl-4 pr-3">Environmental Parameter</th>
                <th className="py-2.5 px-3 text-center">Reduced Movement</th>
                <th className="py-2.5 px-3 text-center">Feeding</th>
                <th className="py-2.5 px-3 text-center">Drinking</th>
                <th className="py-2.5 pl-3 pr-4 text-center">Social Isolation</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {(
                [
                  { key: 'temperature', label: 'Temperature (°C)' },
                  { key: 'humidity', label: 'Humidity (%)' },
                  { key: 'ammonia', label: 'Ammonia (ppm)' },
                  { key: 'sound', label: 'Sound (dB)' },
                ] as Array<{ key: CorrelationEnvParam; label: string }>
              ).map(({ key, label }) => {
                const row = ENVIRONMENTAL_BEHAVIOR_CORRELATIONS[key];
                const renderCell = (c: { r: number; p: number }) => (
                  <span className="inline-flex flex-col items-center font-mono text-[11px]">
                    <span className="font-bold text-slate-800">r = {formatCorrelationR(c.r)}</span>
                    <span className="text-[10px] text-slate-400">p = {c.p.toFixed(3)}</span>
                  </span>
                );
                return (
                  <tr key={key} className="hover:bg-slate-50/70">
                    <td className="py-3 pl-4 pr-3 font-semibold text-slate-800 whitespace-nowrap">
                      <span className="inline-flex items-center gap-2">
                        {envIcon(key)}
                        <span>{label}</span>
                      </span>
                    </td>
                    <td className="py-3 px-3 text-center">{renderCell(row.locomotor)}</td>
                    <td className="py-3 px-3 text-center">{renderCell(row.feeding)}</td>
                    <td className="py-3 px-3 text-center">{renderCell(row.drinking)}</td>
                    <td className="py-3 pl-3 pr-4 text-center">{renderCell(row.spatial_separation)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
