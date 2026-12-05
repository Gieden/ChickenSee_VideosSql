'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Calendar,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Eye,
  Film,
  RefreshCw,
  Search,
  Video,
  X,
} from 'lucide-react';
import type { VideoLogEntry } from '@/app/api/video-logs/route';
import type { ObservationWindowRow } from '@/lib/research-datasets';

const BIRD_ORDER: Record<string, number> = {
  H1: 1,
  H2: 2,
  H3: 3,
  H4: 4,
  H5: 5,
  R1: 6,
};

function formatDateHeading(iso: string): string {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return iso;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return d.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
}

function formatHourOption(h: number): string {
  const fmt = (hr: number) => {
    const p = hr >= 12 ? 'PM' : 'AM';
    const h12 = hr % 12 === 0 ? 12 : hr % 12;
    return `${h12}:00 ${p}`;
  };
  return `${fmt(h)} – ${fmt((h + 1) % 24)}`;
}

function formatCompactHourSlot(h: number): string {
  const startH = h % 12 === 0 ? 12 : h % 12;
  const endHour24 = (h + 1) % 24;
  const endH = endHour24 % 12 === 0 ? 12 : endHour24 % 12;
  const startP = h >= 12 ? 'PM' : 'AM';
  const endP = endHour24 >= 12 ? 'PM' : 'AM';
  if (startP === endP) return `${startH}-${endH} ${endP}`;
  return `${startH} ${startP}-${endH} ${endP}`;
}

function extractRowHour(row: ObservationWindowRow): number | null {
  const vm = String(row.video || '').match(/rec[_\s-]*\d{4}-\d{2}-\d{2}[_\s]+(\d{2})-\d{2}/i);
  if (vm) return Number.parseInt(vm[1], 10);
  const sm = String(row.window_start || '').match(/\s(\d{2}):\d{2}/);
  if (sm) return Number.parseInt(sm[1], 10);
  return null;
}

interface HourlyObservationGroup {
  hour: number;
  hourLabel: string;
  videoCount: number;
  rows: ObservationWindowRow[];
}

interface CachedSummaryPayload {
  combined: ObservationWindowRow[];
  hourlyGroups: HourlyObservationGroup[];
}

export default function VideoLogsTab() {
  const [videos, setVideos] = useState<VideoLogEntry[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const [dateFilter, setDateFilter] = useState<string>('all');
  const [hourFilter, setHourFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [collapsedDates, setCollapsedDates] = useState<Record<string, boolean>>({});

  // Action Summary Modal state (supports both a single video OR a whole day summary)
  const [modalTarget, setModalTarget] = useState<{
    mode: 'video' | 'day';
    title: string;
    subtitle: string;
    date: string;
    videoCount: number;
    hourSlots?: { hour: number; label: string; count: number }[];
  } | null>(null);
  const [summaryRows, setSummaryRows] = useState<ObservationWindowRow[]>([]);
  const [dayHourlyGroups, setDayHourlyGroups] = useState<HourlyObservationGroup[]>([]);
  const [summaryLoading, setSummaryLoading] = useState<boolean>(false);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const summaryCacheRef = useRef<Map<string, CachedSummaryPayload>>(new Map());

  const fetchVideos = useCallback(async (forceRefresh = false) => {
    setLoading(true);
    setError(null);
    try {
      const url = forceRefresh ? `/api/video-logs?refresh=true&t=${Date.now()}` : '/api/video-logs';
      const res = await fetch(url, { cache: forceRefresh ? 'no-store' : 'default' });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || `Failed to load video logs (${res.status})`);
      }
      const list: VideoLogEntry[] = Array.isArray(data.videos) ? data.videos : [];
      setVideos(list);

      // Expand the newest date by default and collapse older dates so the list stays tidy
      const uniqueDates = Array.from(new Set(list.map((v) => v.date)));
      setCollapsedDates((prev) => {
        if (Object.keys(prev).length > 0) return prev;
        const next: Record<string, boolean> = {};
        uniqueDates.forEach((d, idx) => {
          next[d] = idx > 0;
        });
        return next;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load video logs');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchVideos(false);
  }, [fetchVideos]);

  // Close modal on Escape
  useEffect(() => {
    if (!modalTarget) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setModalTarget(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [modalTarget]);

  const handleOpenSummary = useCallback(async (entry: VideoLogEntry) => {
    setModalTarget({
      mode: 'video',
      title: entry.video,
      subtitle: `${formatDateHeading(entry.date)} · ${entry.timeLabel}`,
      date: entry.date,
      videoCount: 1,
    });
    setDayHourlyGroups([]);
    setSummaryError(null);

    const cacheKey = `video:${entry.video}`;
    const cached = summaryCacheRef.current.get(cacheKey);
    if (cached) {
      setSummaryRows(cached.combined);
      setSummaryLoading(false);
      return;
    }

    setSummaryRows([]);
    setSummaryLoading(true);
    try {
      const res = await fetch(
        `/api/research-datasets?video=${encodeURIComponent(entry.video)}&sheet=observation_windows`,
        { cache: 'default' },
      );
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || `Failed to load video summary (${res.status})`);
      }
      const rawRows: ObservationWindowRow[] = Array.isArray(data.observation_windows)
        ? data.observation_windows
        : [];
      // Keep only the 6 identified flock birds (H1..H5, R1) and exclude transient ByteTrack ghost IDs
      const flockRows = rawRows.filter((r) => BIRD_ORDER[r.shortId] !== undefined);
      const sorted = [...flockRows].sort((a, b) => {
        const ordA = BIRD_ORDER[a.shortId] ?? 99;
        const ordB = BIRD_ORDER[b.shortId] ?? 99;
        if (ordA !== ordB) return ordA - ordB;
        return String(a.window_start || '').localeCompare(String(b.window_start || ''));
      });
      summaryCacheRef.current.set(cacheKey, { combined: sorted, hourlyGroups: [] });
      setSummaryRows(sorted);
    } catch (err) {
      setSummaryError(err instanceof Error ? err.message : 'Could not load video summary');
    } finally {
      setSummaryLoading(false);
    }
  }, [videos]);

  const handleOpenDaySummary = useCallback(async (dateKey: string, fallbackEntries: VideoLogEntry[]) => {
    // Always use all recorded videos for this date so the header hour indicators match the full-day API query
    const dayEntries = videos.filter((v) => v.date === dateKey);
    const effectiveEntries = dayEntries.length > 0 ? dayEntries : fallbackEntries;
    const hourCounts = new Map<number, number>();
    for (const v of effectiveEntries) {
      hourCounts.set(v.hour, (hourCounts.get(v.hour) || 0) + 1);
    }
    const hourSlots = Array.from(hourCounts.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([hour, count]) => ({
        hour,
        label: formatCompactHourSlot(hour),
        count,
      }));

    setModalTarget({
      mode: 'day',
      title: `Full Day Summary — ${formatDateHeading(dateKey)}`,
      subtitle: `${effectiveEntries.length} processed ${effectiveEntries.length === 1 ? 'video' : 'videos'} combined`,
      date: dateKey,
      videoCount: effectiveEntries.length,
      hourSlots,
    });
    setSummaryError(null);

    const cacheKey = `day:${dateKey}`;
    const cached = summaryCacheRef.current.get(cacheKey);
    if (cached) {
      setSummaryRows(cached.combined);
      setDayHourlyGroups(cached.hourlyGroups);
      setSummaryLoading(false);
      return;
    }

    setSummaryRows([]);
    setDayHourlyGroups([]);
    setSummaryLoading(true);
    try {
      const res = await fetch(
        `/api/research-datasets?video=all&day=${encodeURIComponent(dateKey)}&sheet=observation_windows`,
        { cache: 'default' },
      );
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || `Failed to load day summary (${res.status})`);
      }
      const rawRows: ObservationWindowRow[] = Array.isArray(data.observation_windows)
        ? data.observation_windows
        : [];

      // Aggregate observation windows across all videos of this day per flock bird (H1..H5, R1)
      // AND also group per hour (e.g. 7-8 AM, 8-9 AM) so users can locate each hour's exact numbers
      const byBird = new Map<string, ObservationWindowRow>();
      const byHourBird = new Map<number, { videos: Set<string>; birds: Map<string, ObservationWindowRow> }>();

      for (const r of rawRows) {
        if (BIRD_ORDER[r.shortId] === undefined) continue;
        const key = r.shortId;
        const winS = Number(r.window_duration_s) || 0;
        const valS = Number(r.valid_observation_duration_s) || 0;
        const occS = Number(r.occluded_duration_s) || 0;
        const lostS = Number(r.lost_duration_s) || 0;

        // 1. Full-day combined aggregation
        const existing = byBird.get(key);
        if (!existing) {
          byBird.set(key, {
            ...r,
            video: `${effectiveEntries.length} videos`,
            window_duration_s: winS,
            valid_observation_duration_s: valS,
            occluded_duration_s: occS,
            lost_duration_s: lostS,
          });
        } else {
          existing.window_duration_s += winS;
          existing.valid_observation_duration_s += valS;
          existing.occluded_duration_s += occS;
          existing.lost_duration_s += lostS;
        }

        // 2. Per-hour aggregation
        const hr = extractRowHour(r);
        if (hr !== null) {
          let hBucket = byHourBird.get(hr);
          if (!hBucket) {
            hBucket = { videos: new Set<string>(), birds: new Map<string, ObservationWindowRow>() };
            byHourBird.set(hr, hBucket);
          }
          if (r.video) hBucket.videos.add(r.video);
          const hExisting = hBucket.birds.get(key);
          if (!hExisting) {
            hBucket.birds.set(key, {
              ...r,
              window_duration_s: winS,
              valid_observation_duration_s: valS,
              occluded_duration_s: occS,
              lost_duration_s: lostS,
            });
          } else {
            hExisting.window_duration_s += winS;
            hExisting.valid_observation_duration_s += valS;
            hExisting.occluded_duration_s += occS;
            hExisting.lost_duration_s += lostS;
          }
        }
      }

      const aggregated = Array.from(byBird.values())
        .map((row) => ({
          ...row,
          valid_observation_pct:
            row.window_duration_s > 0
              ? Math.round((row.valid_observation_duration_s / row.window_duration_s) * 1000) / 10
              : 0,
        }))
        .sort((a, b) => (BIRD_ORDER[a.shortId] ?? 99) - (BIRD_ORDER[b.shortId] ?? 99));

      const hourlyGroups: HourlyObservationGroup[] = Array.from(byHourBird.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([hour, bucket]) => ({
          hour,
          hourLabel: formatCompactHourSlot(hour),
          videoCount: bucket.videos.size,
          rows: Array.from(bucket.birds.values())
            .map((row) => ({
              ...row,
              valid_observation_pct:
                row.window_duration_s > 0
                  ? Math.round((row.valid_observation_duration_s / row.window_duration_s) * 1000) / 10
                  : 0,
            }))
            .sort((a, b) => (BIRD_ORDER[a.shortId] ?? 99) - (BIRD_ORDER[b.shortId] ?? 99)),
        }));

      summaryCacheRef.current.set(cacheKey, { combined: aggregated, hourlyGroups });
      setSummaryRows(aggregated);
      setDayHourlyGroups(hourlyGroups);
    } catch (err) {
      setSummaryError(err instanceof Error ? err.message : 'Could not load full day summary');
    } finally {
      setSummaryLoading(false);
    }
  }, [videos]);

  const availableDates = useMemo(() => {
    const counts = new Map<string, number>();
    for (const v of videos) counts.set(v.date, (counts.get(v.date) || 0) + 1);
    return Array.from(counts.entries())
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([date, count]) => ({ date, count }));
  }, [videos]);

  const availableHours = useMemo(() => {
    const hrs = new Set<number>();
    for (const v of videos) {
      if (dateFilter === 'all' || v.date === dateFilter) hrs.add(v.hour);
    }
    return Array.from(hrs).sort((a, b) => a - b);
  }, [videos, dateFilter]);

  const filteredVideos = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return videos.filter((v) => {
      if (dateFilter !== 'all' && v.date !== dateFilter) return false;
      if (hourFilter !== 'all' && String(v.hour) !== hourFilter) return false;
      if (q && !v.video.toLowerCase().includes(q) && !v.date.includes(q) && !v.timeLabel.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [videos, dateFilter, hourFilter, searchQuery]);

  const groupedByDate = useMemo(() => {
    const groups = new Map<string, VideoLogEntry[]>();
    for (const v of filteredVideos) {
      const arr = groups.get(v.date) || [];
      arr.push(v);
      groups.set(v.date, arr);
    }
    return Array.from(groups.entries()).sort((a, b) => b[0].localeCompare(a[0]));
  }, [filteredVideos]);

  // Basis for Complete vs Incomplete: full 7:00 AM – 5:00 PM daytime coverage (10 hourly slots: hours 7..16)
  const dayCompletenessByDate = useMemo(() => {
    const map = new Map<string, { coveredCount: number; isComplete: boolean }>();
    const hoursByDate = new Map<string, Set<number>>();
    for (const v of videos) {
      let set = hoursByDate.get(v.date);
      if (!set) {
        set = new Set<number>();
        hoursByDate.set(v.date, set);
      }
      if (v.hour >= 7 && v.hour <= 16) {
        set.add(v.hour);
      }
    }
    for (const [date, set] of Array.from(hoursByDate.entries())) {
      const coveredCount = set.size;
      map.set(date, { coveredCount, isComplete: coveredCount === 10 });
    }
    return map;
  }, [videos]);

  const allCollapsed = useMemo(
    () => groupedByDate.length > 0 && groupedByDate.every(([d]) => collapsedDates[d]),
    [groupedByDate, collapsedDates],
  );

  const toggleAllDates = () => {
    const nextCollapsed = !allCollapsed;
    const next: Record<string, boolean> = {};
    for (const [d] of groupedByDate) next[d] = nextCollapsed;
    setCollapsedDates(next);
  };

  const summaryAvgValidPct = useMemo(() => {
    if (summaryRows.length === 0) return null;
    const sum = summaryRows.reduce((acc, r) => acc + (Number(r.valid_observation_pct) || 0), 0);
    return (sum / summaryRows.length).toFixed(1);
  }, [summaryRows]);

  return (
    <div className="space-y-5">
      {/* KPI Stat Strip */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <div className="rounded-2xl border border-slate-200/90 bg-white p-4 shadow-xs">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
              Processed Videos
            </span>
            <Film className="h-4 w-4 text-orange-500" />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl font-bold text-slate-900">{videos.length}</span>
            <span className="text-xs text-slate-500">official recordings</span>
          </div>
        </div>

        <div className="rounded-2xl border border-slate-200/90 bg-white p-4 shadow-xs">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
              Recorded Dates
            </span>
            <Calendar className="h-4 w-4 text-sky-500" />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl font-bold text-slate-900">{availableDates.length}</span>
            <span className="text-xs text-slate-500">
              {availableDates.length === 1 ? 'day' : 'days'}
            </span>
          </div>
        </div>

        <div className="rounded-2xl border border-emerald-200/80 bg-white p-4 shadow-xs">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
              Completed
            </span>
            <CheckCircle2 className="h-4 w-4 text-emerald-500" />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl font-bold text-slate-900">{videos.length}</span>
            <span className="text-xs text-slate-500">done</span>
          </div>
        </div>
      </div>

      {/* Video Logs Card */}
      <div className="rounded-2xl border border-slate-200/90 bg-white shadow-sm overflow-hidden">
        {/* Card Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <h3 className="text-base font-bold text-slate-900">Video Logs</h3>
            <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-semibold text-slate-600">
              {filteredVideos.length} {filteredVideos.length === 1 ? 'video' : 'videos'}
            </span>
          </div>

          <button
            type="button"
            onClick={() => {
              summaryCacheRef.current.clear();
              void fetchVideos(true);
            }}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-1.5 text-xs font-semibold text-slate-700 shadow-2xs transition hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin text-orange-600' : 'text-slate-500'}`} />
            <span>Refresh Videos</span>
          </button>
        </div>

        {/* Filter Toolbar: Date, Hour, Search, Expand/Collapse All */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 bg-slate-50/60 px-5 py-3">
          <div className="flex flex-wrap items-center gap-3">
            {/* Date Filter */}
            <div className="flex items-center gap-2">
              <Calendar className="h-3.5 w-3.5 text-orange-500" />
              <span className="text-xs font-semibold text-slate-600">Date:</span>
              <select
                value={dateFilter}
                onChange={(e) => {
                  setDateFilter(e.target.value);
                  setHourFilter('all');
                }}
                className="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 outline-none focus:border-orange-500 focus:ring-2 focus:ring-orange-100"
              >
                <option value="all">All dates ({videos.length})</option>
                {availableDates.map((d) => (
                  <option key={d.date} value={d.date}>
                    {d.date} ({d.count} {d.count === 1 ? 'video' : 'videos'})
                  </option>
                ))}
              </select>
            </div>

            {/* Hour Filter */}
            <div className="flex items-center gap-2">
              <Clock className="h-3.5 w-3.5 text-orange-500" />
              <span className="text-xs font-semibold text-slate-600">Hour:</span>
              <select
                value={hourFilter}
                onChange={(e) => setHourFilter(e.target.value)}
                className="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 outline-none focus:border-orange-500 focus:ring-2 focus:ring-orange-100"
              >
                <option value="all">All hours</option>
                {availableHours.map((h) => (
                  <option key={h} value={String(h)}>
                    {formatHourOption(h)}
                  </option>
                ))}
              </select>
            </div>

            {/* Search */}
            <div className="relative min-w-[13rem]">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search video filename..."
                className="w-full rounded-xl border border-slate-200 bg-white pl-8 pr-7 py-1.5 text-xs text-slate-800 placeholder-slate-400 outline-none focus:border-orange-500 focus:ring-2 focus:ring-orange-100"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          </div>

          {groupedByDate.length > 0 && (
            <button
              type="button"
              onClick={toggleAllDates}
              className="text-xs font-semibold text-slate-600 hover:text-orange-600 transition"
            >
              {allCollapsed ? '▼ Expand All Dates' : '▲ Collapse All Dates'}
            </button>
          )}
        </div>

        {/* Date-Grouped Video Table */}
        {loading ? (
          <div className="flex h-48 items-center justify-center">
            <div className="flex items-center gap-2 text-xs font-medium text-slate-500">
              <RefreshCw className="h-4 w-4 animate-spin text-orange-500" />
              <span>Loading processed video logs…</span>
            </div>
          </div>
        ) : error ? (
          <div className="p-6 text-xs text-rose-700 bg-rose-50/60">
            Could not load video logs: {error}
          </div>
        ) : groupedByDate.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-14 text-center text-slate-400">
            <Video className="mb-3 h-10 w-10 text-slate-300" />
            <p className="text-sm font-semibold text-slate-600">No video logs found</p>
            <p className="mt-1 text-xs">Try clearing your date, hour, or search filters.</p>
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {groupedByDate.map(([dateKey, entries]) => {
              const isCollapsed = Boolean(collapsedDates[dateKey]);
              return (
                <div key={dateKey}>
                  {/* Date Group Header */}
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() =>
                      setCollapsedDates((prev) => ({
                        ...prev,
                        [dateKey]: !prev[dateKey],
                      }))
                    }
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setCollapsedDates((prev) => ({
                          ...prev,
                          [dateKey]: !prev[dateKey],
                        }));
                      }
                    }}
                    className="flex w-full cursor-pointer flex-wrap items-center justify-between gap-3 bg-slate-50/70 px-5 py-3 text-left transition hover:bg-orange-50/40"
                  >
                    <div className="flex items-center gap-2.5">
                      {isCollapsed ? (
                        <ChevronRight className="h-4 w-4 text-slate-400" />
                      ) : (
                        <ChevronDown className="h-4 w-4 text-slate-500" />
                      )}
                      <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-orange-100 text-orange-600">
                        <Calendar className="h-3.5 w-3.5" />
                      </span>
                      <span className="text-xs font-bold text-slate-900">
                        {formatDateHeading(dateKey)}
                      </span>
                      <span className="rounded-full bg-white border border-slate-200 px-2 py-0.5 text-[10px] font-semibold text-slate-600">
                        {entries.length} {entries.length === 1 ? 'video' : 'videos'}
                      </span>
                    </div>

                    <div className="flex items-center gap-3 text-[11px]">
                      {(() => {
                        const status = dayCompletenessByDate.get(dateKey) || {
                          coveredCount: 0,
                          isComplete: false,
                        };
                        return status.isComplete ? (
                          <span
                            title="All 10 daytime hourly slots (7:00 AM – 5:00 PM) recorded"
                            className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 font-semibold text-emerald-700"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            <span>Complete</span>
                          </span>
                        ) : (
                          <span
                            title={`${status.coveredCount}/10 daytime hourly slots (7:00 AM – 5:00 PM) recorded`}
                            className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 font-semibold text-amber-800"
                          >
                            <AlertCircle className="h-3.5 w-3.5 text-amber-600" />
                            <span>Incomplete ({status.coveredCount}/10 hrs)</span>
                          </span>
                        );
                      })()}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleOpenDaySummary(dateKey, entries);
                        }}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-orange-200 bg-orange-50 px-2.5 py-1 text-[11px] font-bold text-orange-700 transition hover:border-orange-600 hover:bg-orange-600 hover:text-white"
                      >
                        <Eye className="h-3 w-3" />
                        <span>View Day Summary</span>
                      </button>
                      <span className="text-slate-400 hidden sm:inline">
                        {isCollapsed ? 'Click to expand' : 'Click to collapse'}
                      </span>
                    </div>
                  </div>

                  {/* Rows for this date */}
                  {!isCollapsed && (
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[700px] border-collapse text-left text-xs">
                        <thead>
                          <tr className="border-y border-slate-100 bg-white text-[10px] font-bold uppercase tracking-wider text-slate-400">
                            <th className="py-2.5 pl-6 pr-4">Video Name</th>
                            <th className="py-2.5 px-3">Recording Hour</th>
                            <th className="py-2.5 px-3">Status</th>
                            <th className="py-2.5 px-3">Progress</th>
                            <th className="py-2.5 pl-3 pr-6 text-right">Action</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {entries.map((entry) => (
                            <tr
                              key={entry.video}
                              className="transition-colors hover:bg-orange-50/30"
                            >
                              <td className="py-3 pl-6 pr-4 font-mono text-xs font-semibold text-slate-800 whitespace-nowrap">
                                <span className="inline-flex items-center gap-2">
                                  <Video className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                                  <span>{entry.video}</span>
                                </span>
                              </td>
                              <td className="py-3 px-3 text-slate-700 font-medium whitespace-nowrap">
                                {entry.timeLabel}
                                <span className="ml-2 text-[11px] text-slate-400">
                                  ({entry.exactTimeLabel})
                                </span>
                              </td>
                              <td className="py-3 px-3 whitespace-nowrap">
                                <span className="inline-flex items-center rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-[10px] font-bold text-emerald-700">
                                  {entry.status}
                                </span>
                              </td>
                              <td className="py-3 px-3 font-semibold text-slate-800 tabular-nums whitespace-nowrap">
                                {entry.progressPercent}%
                              </td>
                              <td className="py-3 pl-3 pr-6 text-right whitespace-nowrap">
                                <button
                                  type="button"
                                  onClick={() => void handleOpenSummary(entry)}
                                  className="inline-flex items-center gap-1.5 rounded-lg border border-orange-200 bg-orange-50 px-3 py-1.5 text-xs font-bold text-orange-700 transition hover:border-orange-600 hover:bg-orange-600 hover:text-white"
                                >
                                  <Eye className="h-3.5 w-3.5" />
                                  <span>View Summary</span>
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 bg-slate-50/50 px-5 py-3 text-[11px] text-slate-500">
          <span>
            Showing {filteredVideos.length} of {videos.length} processed video logs
          </span>
          <span>
            {groupedByDate.length} {groupedByDate.length === 1 ? 'date group' : 'distinct date groups'} recorded
          </span>
        </div>
      </div>

      {/* Video / Full-Day Observation Window Summary Modal */}
      {modalTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/55 p-3 sm:p-6"
          onClick={() => setModalTarget(null)}
          role="dialog"
          aria-modal="true"
          aria-label="Observation Summary"
        >
          <div
            className="flex max-h-[90vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 bg-gradient-to-r from-orange-50/70 via-white to-white px-5 py-4 sm:px-6">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-orange-600 text-white shadow-xs">
                    {modalTarget.mode === 'day' ? (
                      <Calendar className="h-4 w-4" />
                    ) : (
                      <Video className="h-4 w-4" />
                    )}
                  </span>
                  <h3 className={`text-sm font-bold text-slate-900 sm:text-base truncate ${modalTarget.mode === 'video' ? 'font-mono' : ''}`}>
                    {modalTarget.title}
                  </h3>
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                  <span>{modalTarget.subtitle}</span>
                  {summaryRows.length > 0 && (
                    <>
                      <span>·</span>
                      <span className="font-semibold text-slate-700">
                        {summaryRows.length} tracked birds
                      </span>
                    </>
                  )}
                  {summaryAvgValidPct && (
                    <span className="rounded-full bg-emerald-100/80 px-2.5 py-0.5 text-[11px] font-bold text-emerald-700">
                      Avg Valid Observation: {summaryAvgValidPct}%
                    </span>
                  )}
                </div>
                {modalTarget.mode === 'day' && modalTarget.hourSlots && modalTarget.hourSlots.length > 0 && (
                  <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                    <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-500 mr-0.5">
                      <Clock className="h-3 w-3 text-orange-500" />
                      Hour:
                    </span>
                    <button
                      type="button"
                      className="inline-flex items-center rounded-md border border-orange-600 bg-orange-600 px-2.5 py-0.5 text-[11px] font-semibold text-white cursor-default"
                    >
                      All Hours
                    </button>
                    {modalTarget.hourSlots.map((slot) => (
                      <span
                        key={slot.hour}
                        className="inline-flex items-center gap-1 rounded-md border border-orange-200/80 bg-orange-50 px-2 py-0.5 font-mono text-[11px] font-semibold text-orange-800 select-none"
                      >
                        {slot.label}
                        {slot.count > 1 && (
                          <span className="text-[10px] font-bold text-orange-600">
                            ×{slot.count}
                          </span>
                        )}
                      </span>
                    ))}
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={() => setModalTarget(null)}
                aria-label="Close summary"
                className="rounded-xl border border-slate-200 bg-white p-2 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Modal Body — Observation Window Summary Table */}
            <div className="min-h-0 flex-1 overflow-auto p-5 sm:p-6">
              {summaryLoading ? (
                <div className="flex h-48 items-center justify-center">
                  <div className="flex items-center gap-2 text-xs font-medium text-slate-500">
                    <RefreshCw className="h-4 w-4 animate-spin text-orange-500" />
                    <span>Loading observation window summary…</span>
                  </div>
                </div>
              ) : summaryError ? (
                <div className="rounded-xl border border-rose-200 bg-rose-50/70 p-4 text-xs text-rose-700">
                  {summaryError}
                </div>
              ) : summaryRows.length === 0 ? (
                <div className="flex h-40 items-center justify-center text-xs text-slate-400">
                  No observation window summary rows available for this video.
                </div>
              ) : (
                <div className="space-y-5">
                  {/* Single-video table OR Full-Day Combined Total table */}
                  <div>
                    {modalTarget.mode === 'day' && (
                      <div className="mb-2 flex items-center justify-between">
                        <span className="text-xs font-bold uppercase tracking-wider text-slate-500">
                          Full Day Total (All Hours Combined)
                        </span>
                        <span className="text-[11px] text-slate-400">
                          {dayHourlyGroups.length} {dayHourlyGroups.length === 1 ? 'hour slot' : 'hour slots'}
                        </span>
                      </div>
                    )}
                    <div className="overflow-x-auto rounded-xl border border-slate-200 shadow-2xs">
                      <table className="w-full min-w-[640px] border-collapse text-left text-xs">
                        <thead>
                          <tr className="bg-amber-700 text-[11px] font-bold text-white">
                            <th className="py-3 px-4">chicken_id</th>
                            <th className="py-3 px-4 text-right">window_duration_s</th>
                            <th className="py-3 px-4 text-right">valid_observation_duration_s</th>
                            <th className="py-3 px-4 text-right">occluded_duration_s</th>
                            <th className="py-3 px-4 text-right">lost_duration_s</th>
                            <th className="py-3 px-4 text-right">valid_observation_pct</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 bg-white">
                          {summaryRows.map((row, idx) => (
                            <tr key={`${row.shortId}-${row.window_start}-${idx}`} className="hover:bg-orange-50/30">
                              <td className="py-3 px-4 whitespace-nowrap">
                                <span className="inline-flex items-center gap-2">
                                  <span
                                    className="h-2.5 w-2.5 rounded-full shrink-0"
                                    style={{ backgroundColor: row.dotColor || '#64748b' }}
                                  />
                                  <span className="font-bold text-slate-900">{row.shortId}</span>
                                  <span className="font-mono text-[11px] text-slate-400">({row.chId})</span>
                                </span>
                              </td>
                              <td className="py-3 px-4 text-right font-mono text-slate-700 tabular-nums">
                                {row.window_duration_s}
                              </td>
                              <td className="py-3 px-4 text-right font-mono font-bold text-slate-900 tabular-nums">
                                {row.valid_observation_duration_s}
                              </td>
                              <td className="py-3 px-4 text-right font-mono text-slate-600 tabular-nums">
                                {row.occluded_duration_s}
                              </td>
                              <td className="py-3 px-4 text-right font-mono text-slate-600 tabular-nums">
                                {row.lost_duration_s}
                              </td>
                              <td className="py-3 px-4 text-right font-mono font-bold text-emerald-700 tabular-nums">
                                {Number(row.valid_observation_pct).toFixed(1)}%
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {/* Full-Day Hourly Breakdown Table with explicit Hour column indicator (7-8 AM, 8-9 AM, ...) */}
                  {modalTarget.mode === 'day' && dayHourlyGroups.length > 0 && (
                    <div>
                      <div className="mb-2 flex items-center justify-between">
                        <span className="text-xs font-bold uppercase tracking-wider text-slate-500">
                          Hourly Breakdown
                        </span>
                        <span className="text-[11px] text-slate-400">
                          Locate each bird&apos;s observation window by hour
                        </span>
                      </div>
                      <div className="overflow-x-auto rounded-xl border border-slate-200 shadow-2xs">
                        <table className="w-full min-w-[720px] border-collapse text-left text-xs">
                          <thead>
                            <tr className="bg-amber-700 text-[11px] font-bold text-white">
                              <th className="py-3 px-4">hour</th>
                              <th className="py-3 px-4">chicken_id</th>
                              <th className="py-3 px-4 text-right">window_duration_s</th>
                              <th className="py-3 px-4 text-right">valid_observation_duration_s</th>
                              <th className="py-3 px-4 text-right">occluded_duration_s</th>
                              <th className="py-3 px-4 text-right">lost_duration_s</th>
                              <th className="py-3 px-4 text-right">valid_observation_pct</th>
                            </tr>
                          </thead>
                          <tbody className="bg-white">
                            {dayHourlyGroups.map((group, gIdx) =>
                              group.rows.map((row, rIdx) => (
                                <tr
                                  key={`hr-${group.hour}-${row.shortId}-${rIdx}`}
                                  className={`hover:bg-orange-50/30 ${
                                    rIdx === 0 && gIdx > 0
                                      ? 'border-t-[3px] border-amber-500/80'
                                      : 'border-t border-slate-100'
                                  }`}
                                >
                                    <td className="py-2.5 px-4 whitespace-nowrap">
                                      <span className="inline-flex items-center gap-1 rounded-md border border-orange-200/80 bg-orange-50 px-2 py-0.5 font-mono text-[11px] font-bold text-orange-800">
                                        {group.hourLabel}
                                      </span>
                                    </td>
                                    <td className="py-2.5 px-4 whitespace-nowrap">
                                      <span className="inline-flex items-center gap-2">
                                        <span
                                          className="h-2.5 w-2.5 rounded-full shrink-0"
                                          style={{ backgroundColor: row.dotColor || '#64748b' }}
                                        />
                                        <span className="font-bold text-slate-900">{row.shortId}</span>
                                        <span className="font-mono text-[11px] text-slate-400">({row.chId})</span>
                                      </span>
                                    </td>
                                    <td className="py-2.5 px-4 text-right font-mono text-slate-700 tabular-nums">
                                      {row.window_duration_s}
                                    </td>
                                    <td className="py-2.5 px-4 text-right font-mono font-bold text-slate-900 tabular-nums">
                                      {row.valid_observation_duration_s}
                                    </td>
                                    <td className="py-2.5 px-4 text-right font-mono text-slate-600 tabular-nums">
                                      {row.occluded_duration_s}
                                    </td>
                                    <td className="py-2.5 px-4 text-right font-mono text-slate-600 tabular-nums">
                                      {row.lost_duration_s}
                                    </td>
                                    <td className="py-2.5 px-4 text-right font-mono font-bold text-emerald-700 tabular-nums">
                                      {Number(row.valid_observation_pct).toFixed(1)}%
                                    </td>
                                  </tr>
                                )),
                              )}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
