'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react';
import type {
  BehaviorEventLogItem,
  NormalizedBehaviorKey,
} from '@/app/api/behavior-results/events/route';

export interface SensorFallbackReading {
  temp: number | null;
  humidity: number | null;
  ammonia: number | null;
  sound: number | null;
}

interface BehaviorEventsLogCardProps {
  activeDates: string[];
  selectedBirdId?: string;
  sensorByDate: Record<string, SensorFallbackReading>;
  sensorByDateHour: Record<string, SensorFallbackReading>;
  parentLoading?: boolean;
  refreshVersion?: number;
}

const BIRD_FILTER_OPTIONS = [
  { id: 'all', label: 'All birds' },
  { id: 'hen1_yellow', label: 'Hen 1 (Yellow)' },
  { id: 'hen2_blue', label: 'Hen 2 (Blue)' },
  { id: 'hen3_red', label: 'Hen 3 (Red)' },
  { id: 'hen4_white', label: 'Hen 4 (White)' },
  { id: 'hen5_yellowgreen', label: 'Hen 5 (Yellow-green)' },
  { id: 'rooster', label: 'Rooster' },
] as const;

const BEHAVIOR_FILTER_OPTIONS: Array<{ id: 'all' | NormalizedBehaviorKey; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'feeding', label: 'Feeding' },
  { id: 'drinking', label: 'Drinking' },
  { id: 'isolation', label: 'Isolation' },
  { id: 'reduced_movement', label: 'Reduced movement' },
];

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const PAGE_SIZE = 25;

// Client-side 2-minute cache to keep Vercel & Supabase usage low when switching tabs/dates
const clientEventsCache = new Map<
  string,
  { ts: number; events: BehaviorEventLogItem[]; totalEvents: number }
>();
const CLIENT_CACHE_TTL_MS = 120 * 1000;

function formatDateShort(iso: string): string {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return iso;
  return `${MONTHS_SHORT[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}`;
}

function getBehaviorBadgeClass(key: NormalizedBehaviorKey): string {
  switch (key) {
    case 'feeding':
      return 'bg-emerald-100/85 text-emerald-700';
    case 'drinking':
      return 'bg-sky-100/85 text-sky-700';
    case 'isolation':
      return 'bg-amber-100/90 text-amber-800';
    case 'reduced_movement':
      return 'bg-amber-100/90 text-amber-800';
  }
}

export default function BehaviorEventsLogCard({
  activeDates,
  selectedBirdId,
  sensorByDate,
  sensorByDateHour,
  parentLoading = false,
  refreshVersion = 0,
}: BehaviorEventsLogCardProps) {
  const [birdFilter, setBirdFilter] = useState<string>('all');
  const [behaviorFilter, setBehaviorFilter] = useState<'all' | NormalizedBehaviorKey>('all');
  const [events, setEvents] = useState<BehaviorEventLogItem[]>([]);
  const [totalEvents, setTotalEvents] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState<number>(1);
  const prevRefreshRef = useRef<number>(refreshVersion);

  // Sync Bird dropdown when user switches bird profile from Detailed Results selector
  useEffect(() => {
    if (!selectedBirdId || selectedBirdId === 'all_chicken') {
      setBirdFilter('all');
    } else if (BIRD_FILTER_OPTIONS.some((o) => o.id === selectedBirdId)) {
      setBirdFilter(selectedBirdId);
    }
  }, [selectedBirdId]);

  const datesKey = useMemo(
    () => Array.from(new Set(activeDates.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))).sort().join(','),
    [activeDates],
  );

  useEffect(() => {
    setPage(1);
  }, [datesKey, birdFilter, behaviorFilter]);

  useEffect(() => {
    if (!datesKey) {
      setEvents([]);
      setTotalEvents(0);
      setLoading(false);
      return;
    }

    const forceRefresh = refreshVersion !== prevRefreshRef.current;
    prevRefreshRef.current = refreshVersion;

    if (!forceRefresh) {
      const hit = clientEventsCache.get(datesKey);
      if (hit && Date.now() - hit.ts < CLIENT_CACHE_TTL_MS) {
        setEvents(hit.events);
        setTotalEvents(hit.totalEvents);
        setError(null);
        setLoading(false);
        return;
      }
    }

    let cancelled = false;
    setLoading(true);
    setError(null);

    const url = `/api/behavior-results/events?dates=${encodeURIComponent(datesKey)}${
      forceRefresh ? `&refresh=true&t=${Date.now()}` : ''
    }`;

    fetch(url, { cache: forceRefresh ? 'no-store' : 'default' })
      .then(async (res) => {
        const data = await res.json();
        if (!res.ok || !data.success) {
          throw new Error(data.error || `Failed to load behavior events (${res.status})`);
        }
        return data;
      })
      .then((data) => {
        if (cancelled) return;
        const list: BehaviorEventLogItem[] = Array.isArray(data.events) ? data.events : [];
        const total = Number(data.totalEvents) || list.length;
        clientEventsCache.set(datesKey, { ts: Date.now(), events: list, totalEvents: total });
        setEvents(list);
        setTotalEvents(total);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Could not load behavior events');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [datesKey, refreshVersion]);

  const filteredEvents = useMemo(() => {
    return events.filter((ev) => {
      if (birdFilter !== 'all' && ev.birdId !== birdFilter) return false;
      if (behaviorFilter !== 'all' && ev.behaviorKey !== behaviorFilter) return false;
      return true;
    });
  }, [events, birdFilter, behaviorFilter]);

  const totalPages = Math.max(1, Math.ceil(filteredEvents.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const visibleEvents = useMemo(() => {
    const start = (safePage - 1) * PAGE_SIZE;
    return filteredEvents.slice(start, start + PAGE_SIZE);
  }, [filteredEvents, safePage]);

  const resolvePenConditions = (ev: BehaviorEventLogItem) => {
    const hrKey = `${ev.date}_${String(ev.hour).padStart(2, '0')}`;
    const hrFallback = sensorByDateHour[hrKey];
    const dayFallback = sensorByDate[ev.date];

    const temp = ev.temperatureC ?? hrFallback?.temp ?? dayFallback?.temp ?? null;
    const hum = ev.humidityPct ?? hrFallback?.humidity ?? dayFallback?.humidity ?? null;
    const nh3 = ev.ammoniaPpm ?? hrFallback?.ammonia ?? dayFallback?.ammonia ?? null;
    const sound = ev.soundDb ?? hrFallback?.sound ?? dayFallback?.sound ?? null;

    return { temp, hum, nh3, sound };
  };

  return (
    <div className="rounded-2xl border border-slate-200/90 bg-white p-5 sm:p-6 shadow-sm space-y-5">
      {/* Header */}
      <div>
        <h3 className="text-lg font-bold text-slate-900 tracking-tight">Behavior events</h3>
        <p className="mt-0.5 text-xs text-slate-500">
          Each event with the pen conditions at the selected date range.
        </p>
      </div>

      {/* Filter Bar — Bird & Behavior only (synced with main date range filter above) */}
      <div className="flex flex-wrap items-center gap-4 rounded-xl border border-slate-200/80 bg-slate-50/70 px-4 py-3">
        <div className="flex items-center gap-2">
          <label htmlFor="behavior-events-bird" className="text-xs font-medium text-slate-500">
            Bird:
          </label>
          <select
            id="behavior-events-bird"
            value={birdFilter}
            onChange={(e) => setBirdFilter(e.target.value)}
            className="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 outline-none focus:border-orange-500 focus:ring-2 focus:ring-orange-100"
          >
            {BIRD_FILTER_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-2">
          <label htmlFor="behavior-events-type" className="text-xs font-medium text-slate-500">
            Behavior:
          </label>
          <select
            id="behavior-events-type"
            value={behaviorFilter}
            onChange={(e) => setBehaviorFilter(e.target.value as 'all' | NormalizedBehaviorKey)}
            className="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 outline-none focus:border-orange-500 focus:ring-2 focus:ring-orange-100"
          >
            {BEHAVIOR_FILTER_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        {!parentLoading && !loading && (
          <span className="ml-auto text-[11px] font-medium text-slate-400 tabular-nums">
            {filteredEvents.length.toLocaleString()}
            {totalEvents > events.length ? ` of ${totalEvents.toLocaleString()}` : ''}{' '}
            {filteredEvents.length === 1 ? 'event' : 'events'}
          </span>
        )}
      </div>

      {/* Table */}
      {parentLoading || loading ? (
        <div className="flex h-48 items-center justify-center rounded-xl border border-slate-100 bg-slate-50/50">
          <div className="flex items-center gap-2 text-xs font-medium text-slate-500">
            <RefreshCw className="h-4 w-4 animate-spin text-orange-500" />
            <span>Loading behavior events…</span>
          </div>
        </div>
      ) : error ? (
        <div className="rounded-xl border border-rose-200 bg-rose-50/70 p-4 text-xs text-rose-700">
          Could not load behavior events: {error}
        </div>
      ) : visibleEvents.length === 0 ? (
        <div className="flex h-40 items-center justify-center rounded-xl border border-slate-100 bg-slate-50/40 text-xs text-slate-400">
          No behavior events match the selected bird and behavior filter.
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-slate-200/80">
          <table className="w-full min-w-[820px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200/80 bg-slate-50/80 text-[11px] font-semibold text-slate-500">
                <th className="py-3 pl-4 pr-3">Date</th>
                <th className="py-3 px-3">Time</th>
                <th className="py-3 px-3">Bird</th>
                <th className="py-3 px-3">Behavior</th>
                <th className="py-3 px-3 text-right">Lasted</th>
                <th className="py-3 px-3 text-right">Temperature</th>
                <th className="py-3 px-3 text-right">Humidity</th>
                <th className="py-3 px-3 text-right">Ammonia</th>
                <th className="py-3 pl-3 pr-4 text-right">Sound</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white">
              {visibleEvents.map((ev) => {
                const pen = resolvePenConditions(ev);
                return (
                  <tr key={ev.id} className="hover:bg-slate-50/70 transition-colors">
                    <td className="py-3 pl-4 pr-3 font-medium text-slate-800 whitespace-nowrap">
                      {formatDateShort(ev.date)}
                    </td>
                    <td className="py-3 px-3 text-slate-700 tabular-nums whitespace-nowrap">
                      {ev.time}
                    </td>
                    <td className="py-3 px-3 font-medium text-slate-800 whitespace-nowrap">
                      {ev.birdLabel}
                    </td>
                    <td className="py-3 px-3 whitespace-nowrap">
                      <span
                        className={`inline-flex items-center rounded-md px-2.5 py-0.5 text-[11px] font-semibold ${getBehaviorBadgeClass(
                          ev.behaviorKey,
                        )}`}
                      >
                        {ev.behaviorLabel}
                      </span>
                    </td>
                    <td className="py-3 px-3 text-right font-medium text-slate-800 tabular-nums whitespace-nowrap">
                      {ev.durationS.toFixed(1)} s
                    </td>
                    <td className="py-3 px-3 text-right text-slate-700 tabular-nums whitespace-nowrap">
                      {pen.temp !== null ? `${pen.temp.toFixed(1)} °C` : '—'}
                    </td>
                    <td className="py-3 px-3 text-right text-slate-700 tabular-nums whitespace-nowrap">
                      {pen.hum !== null ? `${pen.hum.toFixed(1)} %` : '—'}
                    </td>
                    <td className="py-3 px-3 text-right text-slate-700 tabular-nums whitespace-nowrap">
                      {pen.nh3 !== null ? `${pen.nh3.toFixed(5)} ppm` : '—'}
                    </td>
                    <td className="py-3 pl-3 pr-4 text-right text-slate-700 tabular-nums whitespace-nowrap">
                      {pen.sound !== null ? `${pen.sound.toFixed(1)} dB` : '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Pagination */}
      {!parentLoading && !loading && filteredEvents.length > PAGE_SIZE && (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs text-slate-500">
          <span>
            Showing {(safePage - 1) * PAGE_SIZE + 1}–
            {Math.min(safePage * PAGE_SIZE, filteredEvents.length)} of{' '}
            {filteredEvents.length.toLocaleString()} events
          </span>
          <div className="inline-flex items-center gap-1.5">
            <button
              type="button"
              disabled={safePage <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-40"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              <span>Prev</span>
            </button>
            <span className="px-2 font-semibold text-slate-700 tabular-nums">
              Page {safePage} / {totalPages}
            </span>
            <button
              type="button"
              disabled={safePage >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-40"
            >
              <span>Next</span>
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
