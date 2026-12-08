'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { DailyBehaviorLogRow, HourlyBirdMetrics } from '@/app/api/behavior-results/hourly/route';
import { fetchHourlyBehaviorData, clearHourlyBehaviorClientCache } from '@/lib/hourly-behavior-client';
import { buildPotentialStressAnalysis } from '@/lib/behavioral-thresholds';
import { formatRange, formatShortDay } from '@/lib/date-range';

interface BirdDef {
  id: string;
  label: string;
  dotHex: string;
}

const ORDERED_FLOCK: BirdDef[] = [
  { id: 'hen1_yellow', label: 'Hen 1 (Yellow)', dotHex: '#eab308' },
  { id: 'hen2_blue', label: 'Hen 2 (Blue)', dotHex: '#2563eb' },
  { id: 'hen3_red', label: 'Hen 3 (Red)', dotHex: '#dc2626' },
  { id: 'hen4_white', label: 'Hen 4 (White)', dotHex: '#cbd5e1' },
  { id: 'hen5_yellowgreen', label: 'Hen 5 (Yellow-green)', dotHex: '#84cc16' },
  { id: 'rooster', label: 'Rooster', dotHex: '#b91c1c' },
];

interface LiveSensorPacket {
  recorded_at?: string | null;
  temperature?: number | null;
  humidity?: number | null;
  ammonia_ppm?: number | null;
  sound_db?: number | null;
}

interface DayEnvReading {
  temp: number | null;
  humidity: number | null;
  ammonia: number | null;
  sound: number | null;
}

interface FlaggedBirdEntry {
  bird: BirdDef;
  flaggedDate: string;
  isolationPct: number;
  reducedMovementPct: number;
  flaggedBehaviors: string[];
}

interface DashboardTabProps {
  isActive?: boolean;
  onInspectBird?: (birdId: string, date?: string | null) => void;
  onOpenSensors?: () => void;
  onOpenStressAnalysis?: () => void;
}

function formatClockPht(iso?: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    timeZone: 'Asia/Manila',
  });
}

export default function DashboardTab({
  isActive = true,
  onInspectBird,
  onOpenSensors,
  onOpenStressAnalysis,
}: DashboardTabProps) {
  const [availableDates, setAvailableDates] = useState<string[]>([]);
  const [sensorByDate, setSensorByDate] = useState<Record<string, DayEnvReading>>({});
  const [dayRows, setDayRows] = useState<DailyBehaviorLogRow[]>([]);
  const [latestSensor, setLatestSensor] = useState<LiveSensorPacket | null>(null);
  const [sensorSource, setSensorSource] = useState<'live' | 'recorded' | 'none'>('none');
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const loadDashboard = useCallback(async (forceRefresh = false) => {
    if (forceRefresh) {
      setRefreshing(true);
      clearHourlyBehaviorClientCache();
    } else {
      setLoading(true);
    }
    setError(null);

    try {
      // Fetch live sensor packet + behavior results in parallel
      const [liveRes, behaviorRes] = await Promise.all([
        fetch('/api/sensors/live?limit=5', { cache: 'no-store' }).catch(() => null),
        fetch(
          forceRefresh ? `/api/behavior-results?refresh=true&t=${Date.now()}` : '/api/behavior-results',
          { cache: forceRefresh ? 'no-store' : 'default' },
        ),
      ]);

      // 1. Live sensor reading
      let livePacket: LiveSensorPacket | null = null;
      if (liveRes && liveRes.ok) {
        try {
          const liveJson = await liveRes.json();
          if (liveJson?.success && Array.isArray(liveJson.data) && liveJson.data.length > 0) {
            livePacket = liveJson.data[0] as LiveSensorPacket;
          }
        } catch {
          // ignore
        }
      }

      // 2. Behavior results & per-day environmental averages
      const behaviorJson = await behaviorRes.json();
      if (!behaviorRes.ok || !behaviorJson?.success) {
        throw new Error(behaviorJson?.error || `Failed to load dashboard data (${behaviorRes.status})`);
      }

      const intervals = Array.isArray(behaviorJson.intervals) ? behaviorJson.intervals : [];
      const dates = Array.from<string>(
        new Set([
          ...(Array.isArray(behaviorJson.availableDates) ? behaviorJson.availableDates : []),
          ...intervals.map((iv: { date?: string }) => iv.date).filter(Boolean),
        ]),
      ).sort();

      const envAccum: Record<string, { t: number[]; h: number[]; a: number[]; s: number[] }> = {};
      let latestRecordedIv: {
        date?: string;
        tempC?: number | null;
        humidityPct?: number | null;
        ammoniaPpm?: number | null;
        soundDb?: number | null;
      } | null = null;

      for (const iv of intervals) {
        if (!iv?.date) continue;
        latestRecordedIv = iv;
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

      if (livePacket) {
        setLatestSensor(livePacket);
        setSensorSource('live');
      } else if (latestRecordedIv) {
        setLatestSensor({
          recorded_at: latestRecordedIv.date ? `${latestRecordedIv.date}T16:00:00+08:00` : null,
          temperature: latestRecordedIv.tempC ?? null,
          humidity: latestRecordedIv.humidityPct ?? null,
          ammonia_ppm: latestRecordedIv.ammoniaPpm ?? null,
          sound_db: latestRecordedIv.soundDb ?? null,
        });
        setSensorSource('recorded');
      } else {
        setLatestSensor(null);
        setSensorSource('none');
      }

      setAvailableDates(dates);
      setSensorByDate(envMap);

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
      setError(err instanceof Error ? err.message : 'Failed to load dashboard data.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadDashboard(false);
  }, [loadDashboard]);

  // Gently refresh live sensor reading every 30s while Dashboard is active
  useEffect(() => {
    if (!isActive) return;
    const timer = window.setInterval(async () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      try {
        const res = await fetch('/api/sensors/live?limit=1', { cache: 'no-store' });
        if (!res.ok) return;
        const json = await res.json();
        if (json?.success && Array.isArray(json.data) && json.data.length > 0) {
          setLatestSensor(json.data[0] as LiveSensorPacket);
          setSensorSource('live');
        }
      } catch {
        // ignore transient poll error
      }
    }, 30000);
    return () => window.clearInterval(timer);
  }, [isActive]);

  // Evaluate flock using the exact same Table 4.3 P5/P95 + 2-consecutive AM/PM persistence + correlation rules
  const { flaggedBirds, normalCount, insufficientCount } = useMemo(() => {
    const flagged: FlaggedBirdEntry[] = [];
    let normal = 0;
    let insufficient = 0;

    for (const bird of ORDERED_FLOCK) {
      const birdDays: Array<{ date: string; hasSufficientData: boolean; m: HourlyBirdMetrics }> = [];
      for (const day of dayRows) {
        if (day.integrity !== 'intact') continue;
        const m = day.birds[bird.id];
        if (m) birdDays.push({ date: day.date, hasSufficientData: Boolean(day.hasSufficientData), m });
      }

      const hasSufficient = birdDays.some((d) => d.hasSufficientData);
      if (!hasSufficient) {
        insufficient += 1;
        continue;
      }

      // Find the strongest/most recent flagged day for this bird
      let bestMatch: FlaggedBirdEntry | null = null;
      let bestScore = -1;

      for (const item of birdDays) {
        if (!item.hasSufficientData) continue;
        const env = sensorByDate[item.date];
        const analysis = buildPotentialStressAnalysis({
          birdName: bird.label,
          hasSufficientData: true,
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
          if (score >= bestScore) {
            bestScore = score;
            const behaviors: string[] = [];
            if (item.m.feedingBelowNormal) behaviors.push('Feeding');
            if (item.m.drinkingBelowNormal) behaviors.push('Drinking');
            if (item.m.isolationAboveNormal) behaviors.push('Isolation');
            if (item.m.reducedMovementAboveNormal) behaviors.push('Reduced movement');
            bestMatch = {
              bird,
              flaggedDate: item.date,
              isolationPct: item.m.isolationPct,
              reducedMovementPct: item.m.reducedMovementPct,
              flaggedBehaviors: behaviors,
            };
          }
        }
      }

      if (bestMatch) {
        flagged.push(bestMatch);
      } else {
        normal += 1;
      }
    }

    return {
      flaggedBirds: flagged,
      normalCount: normal,
      insufficientCount: insufficient,
    };
  }, [dayRows, sensorByDate]);

  // Sensor connectivity status (Connected if live reading received within 5 minutes and channel has a finite value)
  const isLiveRecent = useMemo(() => {
    if (sensorSource !== 'live' || !latestSensor?.recorded_at) return false;
    const ts = Date.parse(latestSensor.recorded_at);
    return Number.isFinite(ts) && Date.now() - ts <= 5 * 60 * 1000;
  }, [sensorSource, latestSensor]);

  const sensorChannels = useMemo(() => {
    const check = (val: number | null | undefined) => {
      const hasVal = val !== null && val !== undefined && Number.isFinite(Number(val));
      if (hasVal && isLiveRecent) return { label: 'Connected', tone: 'live' as const };
      if (hasVal) return { label: 'Last recorded', tone: 'recorded' as const };
      return { label: 'Offline', tone: 'offline' as const };
    };
    return [
      { name: 'Temperature', ...check(latestSensor?.temperature) },
      { name: 'Humidity', ...check(latestSensor?.humidity) },
      { name: 'Ammonia', ...check(latestSensor?.ammonia_ppm) },
      { name: 'Sound', ...check(latestSensor?.sound_db) },
    ];
  }, [latestSensor, isLiveRecent]);

  const dateRangeLabel = useMemo(() => {
    if (availableDates.length === 0) return 'All Recorded Dates';
    if (availableDates.length === 1) return formatShortDay(availableDates[0]);
    return `${formatRange(availableDates[0], availableDates[availableDates.length - 1])}`;
  }, [availableDates]);

  const latestTimeLabel = formatClockPht(latestSensor?.recorded_at);

  return (
    <div className="space-y-6 text-slate-800">
      {/* ── TOP HEADER ─────────────────────────────────────────────────────── */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-slate-900">
            Dashboard
          </h1>
          <p className="mt-1 text-sm text-slate-500">
            A quick look at your flock and pen conditions.
          </p>
        </div>

        <div className="flex items-center gap-4">
          <div className="text-left sm:text-right">
            <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
              Behavior Summary
            </p>
            <p className="text-xs sm:text-sm font-bold text-slate-900">
              All Recorded Dates
              {availableDates.length > 0 && (
                <span className="ml-1.5 font-medium text-slate-500">({dateRangeLabel})</span>
              )}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadDashboard(true)}
            disabled={loading || refreshing}
            title="Refresh dashboard"
            className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 shadow-2xs transition hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading || refreshing ? 'animate-spin' : ''}`} />
            <span className="hidden sm:inline">Refresh</span>
          </button>
        </div>
      </div>

      {/* ── SENSOR CONNECTIVITY CARD ───────────────────────────────────────── */}
      <div className="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-xs space-y-3.5">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-bold text-slate-900">Sensor connectivity</h2>
          {onOpenSensors && (
            <button
              type="button"
              onClick={onOpenSensors}
              className="text-xs font-semibold text-orange-600 transition hover:text-orange-700"
            >
              Open Sensor Monitoring →
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {sensorChannels.map((ch) => (
            <div
              key={ch.name}
              className="rounded-xl border border-slate-100 bg-slate-50/75 px-4 py-3"
            >
              <p className="text-xs font-bold text-slate-800">{ch.name}</p>
              <p
                className={`mt-1 inline-flex items-center gap-1.5 text-xs font-semibold ${
                  ch.tone === 'live'
                    ? 'text-emerald-600'
                    : ch.tone === 'recorded'
                      ? 'text-amber-700'
                      : 'text-slate-400'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    ch.tone === 'live'
                      ? 'bg-emerald-500'
                      : ch.tone === 'recorded'
                        ? 'bg-amber-500'
                        : 'bg-slate-400'
                  }`}
                />
                <span>{loading ? 'Checking…' : ch.label}</span>
              </p>
            </div>
          ))}
        </div>
      </div>

      {error && (
        <div className="rounded-2xl border border-rose-200 bg-rose-50/70 px-4 py-3 text-xs font-medium text-rose-700">
          Could not load dashboard summary ({error}).
        </div>
      )}

      {/* ── MAIN TWO-COLUMN GRID: BIRDS NEEDING ATTENTION | PEN CONDITIONS ─── */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left Card: Birds needing attention */}
        <div
          className={`lg:col-span-7 rounded-2xl border bg-white p-5 sm:p-6 shadow-xs flex flex-col justify-between space-y-5 ${
            flaggedBirds.length > 0 ? 'border-amber-200/90' : 'border-emerald-200/80'
          }`}
        >
          <div className="space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-lg font-bold tracking-tight text-slate-900">
                  Birds needing attention
                </h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  Behavior summary · All Recorded Dates
                </p>
              </div>
              <span
                className={`inline-flex shrink-0 items-center rounded-full px-3 py-1 text-xs font-semibold ${
                  loading
                    ? 'bg-slate-100 text-slate-500'
                    : flaggedBirds.length > 0
                      ? 'bg-amber-100/90 text-amber-800'
                      : 'bg-emerald-100/80 text-emerald-700'
                }`}
              >
                {loading
                  ? 'Checking…'
                  : flaggedBirds.length > 0
                    ? `${flaggedBirds.length} to check`
                    : 'All normal'}
              </span>
            </div>

            {/* Summary Strip */}
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-emerald-50/70 px-4 py-2.5 text-xs font-semibold">
              <div className="flex items-center gap-2">
                <span className="text-emerald-700">
                  {loading ? '—' : `${normalCount} normal`}
                </span>
                <span className="text-slate-300">/</span>
                <span className={flaggedBirds.length > 0 ? 'text-amber-700' : 'text-slate-500'}>
                  {loading
                    ? '—'
                    : `${flaggedBirds.length} ${flaggedBirds.length === 1 ? 'needs' : 'need'} a check`}
                </span>
                {insufficientCount > 0 && !loading && (
                  <>
                    <span className="text-slate-300">/</span>
                    <span className="text-slate-500">{insufficientCount} insufficient data</span>
                  </>
                )}
              </div>
              {onOpenStressAnalysis && flaggedBirds.length > 0 && (
                <button
                  type="button"
                  onClick={onOpenStressAnalysis}
                  className="text-[11px] font-semibold text-amber-800 hover:underline"
                >
                  Open Stress Analysis →
                </button>
              )}
            </div>

            {/* Flagged Birds Table */}
            {loading ? (
              <div className="flex h-36 items-center justify-center rounded-xl border border-slate-100 bg-slate-50/50">
                <div className="flex items-center gap-2 text-xs font-medium text-slate-500">
                  <RefreshCw className="h-4 w-4 animate-spin text-orange-500" />
                  <span>Loading flock summary…</span>
                </div>
              </div>
            ) : flaggedBirds.length === 0 ? (
              <div className="rounded-xl border border-emerald-100 bg-emerald-50/40 px-4 py-8 text-center">
                <p className="text-sm font-bold text-emerald-800">All monitored birds are normal</p>
                <p className="mt-1 text-xs text-emerald-700/80">
                  No bird exceeded individual Table 4.3 thresholds persistently across morning and afternoon hours.
                </p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-100 text-[11px] font-semibold text-slate-400">
                      <th className="py-2 pr-3 font-semibold">Bird</th>
                      <th className="py-2 px-3 font-semibold text-right">Isolation</th>
                      <th className="py-2 pl-3 font-semibold text-right">Reduced movement</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {flaggedBirds.map((entry) => (
                      <tr
                        key={entry.bird.id}
                        onClick={() => onInspectBird?.(entry.bird.id, entry.flaggedDate)}
                        className="cursor-pointer transition-colors hover:bg-amber-50/50"
                      >
                        <td className="py-3.5 pr-3">
                          <div className="flex items-center gap-2">
                            <span
                              className="h-2.5 w-2.5 rounded-full shrink-0"
                              style={{ backgroundColor: entry.bird.dotHex }}
                            />
                            <span className="font-bold text-slate-900">{entry.bird.label}</span>
                          </div>
                          <div className="mt-0.5 pl-4 text-[11px] font-semibold text-amber-700">
                            Check · {formatShortDay(entry.flaggedDate)}
                          </div>
                        </td>
                        <td className="py-3.5 px-3 text-right font-bold text-slate-800 tabular-nums whitespace-nowrap">
                          {entry.isolationPct.toFixed(1)}%
                        </td>
                        <td className="py-3.5 pl-3 text-right font-bold text-slate-800 tabular-nums whitespace-nowrap">
                          {entry.reducedMovementPct.toFixed(1)}%
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <p className="text-[11px] text-slate-400">
            Percent of time each bird was clearly seen. Click a flagged bird to inspect detailed logs.
          </p>
        </div>

        {/* Right Card: Pen conditions */}
        <div className="lg:col-span-5 rounded-2xl border border-sky-200/80 bg-white p-5 sm:p-6 shadow-xs flex flex-col justify-between space-y-5">
          <div className="space-y-4">
            <div>
              <h2 className="text-lg font-bold tracking-tight text-slate-900">Pen conditions</h2>
              <p className="mt-0.5 text-xs text-slate-500">
                Latest recorded readings
                {latestTimeLabel ? ` · ${latestTimeLabel}` : ''}
              </p>
            </div>

            <div className="space-y-3">
              {/* Temperature */}
              <div className="flex items-center justify-between rounded-xl bg-orange-50/85 px-4 py-3.5">
                <span className="text-xs font-semibold text-orange-800">Temperature</span>
                <div className="flex items-baseline gap-1">
                  <span className="text-xl font-extrabold text-orange-700 tabular-nums">
                    {latestSensor?.temperature != null && Number.isFinite(Number(latestSensor.temperature))
                      ? Number(latestSensor.temperature).toFixed(1)
                      : '—'}
                  </span>
                  <span className="text-xs font-medium text-slate-500">°C</span>
                </div>
              </div>

              {/* Humidity */}
              <div className="flex items-center justify-between rounded-xl bg-blue-50/85 px-4 py-3.5">
                <span className="text-xs font-semibold text-blue-800">Humidity</span>
                <div className="flex items-baseline gap-1">
                  <span className="text-xl font-extrabold text-blue-700 tabular-nums">
                    {latestSensor?.humidity != null && Number.isFinite(Number(latestSensor.humidity))
                      ? Number(latestSensor.humidity).toFixed(1)
                      : '—'}
                  </span>
                  <span className="text-xs font-medium text-slate-500">%</span>
                </div>
              </div>

              {/* Ammonia */}
              <div className="flex items-center justify-between rounded-xl bg-emerald-50/85 px-4 py-3.5">
                <span className="text-xs font-semibold text-emerald-800">Ammonia (NH₃)</span>
                <div className="flex items-baseline gap-1">
                  <span className="text-xl font-extrabold text-emerald-700 tabular-nums">
                    {latestSensor?.ammonia_ppm != null && Number.isFinite(Number(latestSensor.ammonia_ppm))
                      ? Number(latestSensor.ammonia_ppm).toFixed(5)
                      : '—'}
                  </span>
                  <span className="text-xs font-medium text-slate-500">ppm</span>
                </div>
              </div>

              {/* Sound */}
              <div className="flex items-center justify-between rounded-xl bg-purple-50/85 px-4 py-3.5">
                <span className="text-xs font-semibold text-purple-800">Sound</span>
                <div className="flex items-baseline gap-1">
                  <span className="text-xl font-extrabold text-purple-700 tabular-nums">
                    {latestSensor?.sound_db != null && Number.isFinite(Number(latestSensor.sound_db))
                      ? Number(latestSensor.sound_db).toFixed(1)
                      : '—'}
                  </span>
                  <span className="text-xs font-medium text-slate-500">dB</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* ── FOOTNOTE ───────────────────────────────────────────────────────── */}
      <p className="text-xs text-slate-400">
        Behavior totals reflect the period above. Sensor readings show the latest recorded values.
      </p>
    </div>
  );
}
