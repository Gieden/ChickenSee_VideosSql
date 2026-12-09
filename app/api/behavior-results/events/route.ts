import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { AUTH_COOKIE_NAME, getSession } from '@/lib/auth';
import { downloadStorageFile, listStorageFiles } from '@/lib/supabase-storage';
import { extractOfficialSessionFolder } from '@/lib/recording-template';
import {
  buildStrictIdentityTransferMap,
  resolveStrictBirdDef,
} from '@/lib/strict-identity-transfer';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 30;

const ONE_HOUR_SECONDS = 3600;
const RESPONSE_CACHE_TTL_MS = 60 * 1000; // 60s response cache
const FILE_CACHE_TTL_MS = 120 * 1000; // 2m per-video parsed events cache
const MAX_VIDEOS_PER_REQUEST = 10; // Caps Supabase Storage egress per cold request

export type NormalizedBehaviorKey = 'feeding' | 'drinking' | 'isolation' | 'reduced_movement';

export interface BehaviorEventLogItem {
  id: string;
  date: string; // YYYY-MM-DD
  time: string; // e.g. "7:10:04 AM"
  timestampMs: number;
  hour: number; // 0..23
  birdId: string; // 'hen1_yellow' | 'hen2_blue' | ...
  birdLabel: string; // 'Hen 1 (Yellow)' | ...
  birdShortId: string; // 'H1' | ...
  behaviorKey: NormalizedBehaviorKey;
  behaviorLabel: 'Feeding' | 'Drinking' | 'Isolation' | 'Reduced movement';
  durationS: number; // rounded to 1 decimal
  temperatureC: number | null;
  humidityPct: number | null;
  ammoniaPpm: number | null;
  soundDb: number | null;
}

const SHORT_ID_META: Record<string, { birdId: string; birdLabel: string }> = {
  H1: { birdId: 'hen1_yellow', birdLabel: 'Hen 1 (Yellow)' },
  H2: { birdId: 'hen2_blue', birdLabel: 'Hen 2 (Blue)' },
  H3: { birdId: 'hen3_red', birdLabel: 'Hen 3 (Red)' },
  H4: { birdId: 'hen4_white', birdLabel: 'Hen 4 (White)' },
  H5: { birdId: 'hen5_yellowgreen', birdLabel: 'Hen 5 (Yellow-green)' },
  R1: { birdId: 'rooster', birdLabel: 'Rooster' },
};

interface CachedVideoEvents {
  ts: number;
  events: BehaviorEventLogItem[];
}

interface CachedResponsePayload {
  ts: number;
  payload: {
    success: true;
    dates: string[];
    sampledVideos: number;
    totalAvailableVideos: number;
    totalEvents: number;
    events: BehaviorEventLogItem[];
  };
}

const videoEventsCache = new Map<string, CachedVideoEvents>();
const responseCache = new Map<string, CachedResponsePayload>();

function formatSqlTimestamp(raw: string): string {
  if (!raw) return '';
  return raw.replace('T', ' ').slice(0, 19);
}

function parseWallClockMs(raw: string): number {
  const clean = formatSqlTimestamp(raw).replace(' ', 'T');
  const ms = Date.parse(`${clean}Z`);
  return Number.isFinite(ms) ? ms : 0;
}

function formatClock12FromWallMs(ms: number): string {
  const d = new Date(ms);
  const h24 = d.getUTCHours();
  const m = String(d.getUTCMinutes()).padStart(2, '0');
  const s = String(d.getUTCSeconds()).padStart(2, '0');
  const period = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${m}:${s} ${period}`;
}

function parseDateAndHourFromVid(vid: string): { date: string; hour: number } | null {
  const m = vid.match(/rec_(\d{4}-\d{2}-\d{2})_(\d{2})-\d{2}-\d{2}_\d+/i);
  if (!m) return null;
  return { date: m[1], hour: Number.parseInt(m[2], 10) };
}

function computeEffectiveTiming(videoName: string, totalFrames: number, rawFps: number) {
  const safeFps = rawFps > 0 ? rawFps : 20;
  const safeFrames = Math.max(1, totalFrames);
  const rawDurS = safeFrames / safeFps;
  const isHourlyRec = /rec[_\s-]*\d{4}-\d{2}-\d{2}[_\s]+\d{2}-\d{2}/i.test(videoName);
  const isStretched = isHourlyRec && rawDurS >= 2000 && rawDurS < 3550;
  const targetDurS = isStretched ? ONE_HOUR_SECONDS : rawDurS;
  const effectiveFps = safeFrames / targetDurS;
  const timeScale = targetDurS / Math.max(1, rawDurS);
  return { effectiveFps, targetDurS, timeScale };
}

function normalizeBehavior(raw: string): {
  key: NormalizedBehaviorKey;
  label: 'Feeding' | 'Drinking' | 'Isolation' | 'Reduced movement';
} | null {
  const b = raw.trim().toLowerCase();
  if (b === 'feeding' || b === 'reduced_feeding') {
    return { key: 'feeding', label: 'Feeding' };
  }
  if (b === 'drinking' || b === 'reduced_drinking') {
    return { key: 'drinking', label: 'Drinking' };
  }
  if (b === 'social_isolation' || b === 'isolation') {
    return { key: 'isolation', label: 'Isolation' };
  }
  if (b === 'inactive' || b === 'inactivity' || b === 'reduced_locomotor' || b === 'reduced_movement' || b === 'lethargic') {
    return { key: 'reduced_movement', label: 'Reduced movement' };
  }
  return null;
}

function parseVideoEvents(vid: string, date: string, hour: number, rawText: string): BehaviorEventLogItem[] {
  const fl = JSON.parse(rawText);
  const rawEvents = Array.isArray(fl?.behavior_events) ? fl.behavior_events : [];
  if (rawEvents.length === 0) return [];

  const startStr = formatSqlTimestamp(String(fl.start_time || `${date} ${String(hour).padStart(2, '0')}:00:00`));
  const baseMs = parseWallClockMs(startStr) || parseWallClockMs(`${date} ${String(hour).padStart(2, '0')}:00:00`);
  const fps = Number(fl.fps) || 20;
  const totalFrames = Number(fl.total_frames) || 1;
  const { effectiveFps, timeScale } = computeEffectiveTiming(vid, totalFrames, fps);
  const { trackToDesignated } = buildStrictIdentityTransferMap(fl);

  // Index environment readings by wall-clock ms for nearest-reading lookup
  const envPoints: Array<{
    ms: number;
    temp: number | null;
    hum: number | null;
    nh3: number | null;
    sound: number | null;
  }> = [];
  if (Array.isArray(fl.environment_readings)) {
    for (const er of fl.environment_readings) {
      const ms = parseWallClockMs(String(er?.timestamp || startStr));
      const tempVal = Number(er?.temperature_c);
      const humVal = Number(er?.humidity_pct);
      const nh3Val = Number(er?.ammonia_ppm);
      const soundVal = Number(er?.sound_db);
      envPoints.push({
        ms,
        temp: Number.isFinite(tempVal) && tempVal > 0 ? Math.round(tempVal * 10) / 10 : null,
        hum: Number.isFinite(humVal) && humVal > 0 ? Math.round(humVal * 10) / 10 : null,
        nh3: Number.isFinite(nh3Val) && nh3Val >= 0 ? Math.round(nh3Val * 100000) / 100000 : null,
        sound: Number.isFinite(soundVal) && soundVal > 0 ? Math.round(soundVal * 10) / 10 : null,
      });
    }
  }

  const findNearestEnv = (evMs: number) => {
    if (envPoints.length === 0) return null;
    let best = envPoints[0];
    let bestDist = Math.abs(evMs - best.ms);
    for (let i = 1; i < envPoints.length; i++) {
      const dist = Math.abs(evMs - envPoints[i].ms);
      if (dist < bestDist) {
        best = envPoints[i];
        bestDist = dist;
      }
    }
    return best;
  };

  const out: BehaviorEventLogItem[] = [];
  for (let idx = 0; idx < rawEvents.length; idx++) {
    const ev = rawEvents[idx];
    const beh = normalizeBehavior(String(ev?.behavior || ''));
    if (!beh) continue;

    const { def } = resolveStrictBirdDef(
      String(ev?.bird_label || ''),
      Number(ev?.track_id),
      trackToDesignated,
    );
    const birdMeta = SHORT_ID_META[def.shortId];
    if (!birdMeta) continue; // Strictly keep only the 6 identified flock birds (H1..H5, R1)

    const hasFrames = ev.start_frame != null && ev.end_frame != null;
    const startS = hasFrames
      ? (Number(ev.start_frame) || 0) / effectiveFps
      : (Number(ev.start_s) || 0) * timeScale;
    const endS = hasFrames
      ? (Number(ev.end_frame) || 0) / effectiveFps
      : (Number(ev.end_s) || 0) * timeScale;
    const rawDurS = hasFrames
      ? Math.max(0.1, endS - startS)
      : Math.max(0.1, (Number(ev.duration_s) || 0) * timeScale);
    const durationS = Math.round(rawDurS * 10) / 10;

    const evMs = baseMs + Math.round(startS * 1000);
    const evDateObj = new Date(evMs);
    const evHour = evDateObj.getUTCHours();
    const env = findNearestEnv(evMs);

    out.push({
      id: `${vid}:${idx}`,
      date,
      time: formatClock12FromWallMs(evMs),
      timestampMs: evMs,
      hour: evHour,
      birdId: birdMeta.birdId,
      birdLabel: birdMeta.birdLabel,
      birdShortId: def.shortId,
      behaviorKey: beh.key,
      behaviorLabel: beh.label,
      durationS,
      temperatureC: env?.temp ?? null,
      humidityPct: env?.hum ?? null,
      ammoniaPpm: env?.nh3 ?? null,
      soundDb: env?.sound ?? null,
    });
  }

  return out;
}

export async function GET(req: NextRequest) {
  const session = getSession(req.cookies.get(AUTH_COOKIE_NAME)?.value);
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const forceRefresh = searchParams.get('refresh') === 'true';
  const rawDates = (searchParams.get('dates') || searchParams.get('date') || '').trim();
  const targetDates = Array.from(
    new Set(
      rawDates
        .split(',')
        .map((s) => s.trim())
        .filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s)),
    ),
  ).sort();

  if (targetDates.length === 0) {
    if (rawDates.length > 0) {
      return NextResponse.json(
        { success: false, error: 'Invalid date format. Expected YYYY-MM-DD.' },
        { status: 400 },
      );
    }
    return NextResponse.json({
      success: true,
      dates: [],
      sampledVideos: 0,
      totalAvailableVideos: 0,
      totalEvents: 0,
      events: [],
    });
  }

  const cacheKey = targetDates.join(',');
  if (!forceRefresh) {
    const cached = responseCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < RESPONSE_CACHE_TTL_MS) {
      return NextResponse.json(cached.payload, {
        headers: {
          'Cache-Control': 'private, max-age=30, stale-while-revalidate=60',
          'X-ChickenSee-Cache': 'HIT',
        },
      });
    }
  }

  const targetDateSet = new Set(targetDates);
  const sources = new Map<string, { date: string; hour: number; localPath?: string; cloudKey?: string }>();

  // 1. Local frame logs
  const localFlDir = path.join(process.cwd(), 'local-storage', 'results', 'frame_logs');
  if (fs.existsSync(localFlDir)) {
    try {
      for (const fname of fs.readdirSync(localFlDir)) {
        if (!fname.endsWith('.json')) continue;
        const vid = fname.replace(/^frame_log_/i, '').replace(/\.json$/i, '');
        if (!extractOfficialSessionFolder(vid)) continue;
        const parsed = parseDateAndHourFromVid(vid);
        if (!parsed || !targetDateSet.has(parsed.date)) continue;
        sources.set(vid, { date: parsed.date, hour: parsed.hour, localPath: path.join(localFlDir, fname) });
      }
    } catch {}
  }

  // 2. Cloud frame logs
  try {
    const [flFiles, directRecFiles] = await Promise.all([
      listStorageFiles('results', 'frame_log_rec_'),
      listStorageFiles('results', 'rec_'),
    ]);
    for (const cf of flFiles) {
      const base = (cf.pathname || cf.storagePath || '').split('/').pop() || '';
      if (!base.startsWith('frame_log_') || !base.endsWith('.json')) continue;
      const vid = base.slice('frame_log_'.length, -'.json'.length);
      if (!extractOfficialSessionFolder(vid)) continue;
      const parsed = parseDateAndHourFromVid(vid);
      if (!parsed || !targetDateSet.has(parsed.date)) continue;
      const prev = sources.get(vid);
      sources.set(vid, { ...prev, date: parsed.date, hour: parsed.hour, cloudKey: cf.storagePath || `results/${base}` });
    }
    for (const cf of directRecFiles) {
      const base = (cf.pathname || cf.storagePath || '').split('/').pop() || '';
      if (!base.endsWith('.mp4.json') || base.endsWith('_results.json')) continue;
      const vid = base.slice(0, -'.json'.length);
      if (!extractOfficialSessionFolder(vid)) continue;
      const parsed = parseDateAndHourFromVid(vid);
      if (!parsed || !targetDateSet.has(parsed.date)) continue;
      const prev = sources.get(vid);
      if (!prev?.cloudKey) {
        sources.set(vid, { ...prev, date: parsed.date, hour: parsed.hour, cloudKey: cf.storagePath || `results/${base}` });
      }
    }
  } catch (err) {
    console.warn('[behavior-results/events] Cloud listing failed:', err);
  }

  // Group available videos by date (chronological)
  const allEntries = Array.from(sources.entries()).sort((a, b) => {
    if (a[1].date !== b[1].date) return a[1].date.localeCompare(b[1].date);
    if (a[1].hour !== b[1].hour) return a[1].hour - b[1].hour;
    return a[0].localeCompare(b[0]);
  });

  // Select videos to load while capping Supabase egress:
  // - Single day (1 date): load all videos of that day (up to 13)
  // - Multi-day (>1 date): distribute up to MAX_VIDEOS_PER_REQUEST evenly across all selected dates
  let selectedEntries = allEntries;
  if (targetDates.length > 1 && allEntries.length > MAX_VIDEOS_PER_REQUEST) {
    const byDate = new Map<string, typeof allEntries>();
    for (const entry of allEntries) {
      const arr = byDate.get(entry[1].date) || [];
      arr.push(entry);
      byDate.set(entry[1].date, arr);
    }
    const picked: typeof allEntries = [];
    const dateKeys = Array.from(byDate.keys()).sort();
    let round = 0;
    while (picked.length < MAX_VIDEOS_PER_REQUEST) {
      let addedAny = false;
      for (const dk of dateKeys) {
        const arr = byDate.get(dk) || [];
        if (round < arr.length && picked.length < MAX_VIDEOS_PER_REQUEST) {
          picked.push(arr[round]);
          addedAny = true;
        }
      }
      if (!addedAny) break;
      round += 1;
    }
    selectedEntries = picked;
  }

  // Download & parse in concurrent batches of 5 (reusing 2-min per-video cache)
  const perVideoEvents: BehaviorEventLogItem[][] = [];
  const BATCH_SIZE = 5;
  for (let i = 0; i < selectedEntries.length; i += BATCH_SIZE) {
    const batch = selectedEntries.slice(i, i + BATCH_SIZE);
    const batchResults = await Promise.all(
      batch.map(async ([vid, meta]) => {
        if (!forceRefresh) {
          const cachedVid = videoEventsCache.get(vid);
          if (cachedVid && Date.now() - cachedVid.ts < FILE_CACHE_TTL_MS) {
            return cachedVid.events;
          }
        }
        let rawText: string | null = null;
        if (meta.localPath && fs.existsSync(meta.localPath)) {
          try {
            rawText = fs.readFileSync(meta.localPath, 'utf-8');
          } catch {}
        }
        if (!rawText && meta.cloudKey) {
          try {
            rawText = await (await downloadStorageFile(meta.cloudKey)).text();
          } catch {}
        }
        if (!rawText) return [];
        try {
          const parsed = parseVideoEvents(vid, meta.date, meta.hour, rawText);
          if (videoEventsCache.size > 80) {
            const oldestKey = videoEventsCache.keys().next().value;
            if (oldestKey) videoEventsCache.delete(oldestKey);
          }
          videoEventsCache.set(vid, { ts: Date.now(), events: parsed });
          return parsed;
        } catch {
          return [];
        }
      }),
    );
    for (const evs of batchResults) {
      if (evs.length > 0) perVideoEvents.push(evs);
    }
  }

  const totalEvents = perVideoEvents.reduce((sum, arr) => sum + arr.length, 0);
  const MAX_RETURNED_EVENTS = 2400;

  // Distribute quota evenly across all loaded videos/dates so every selected date & hour is represented
  const cappedEvents: BehaviorEventLogItem[] = [];
  if (totalEvents <= MAX_RETURNED_EVENTS) {
    for (const arr of perVideoEvents) cappedEvents.push(...arr);
  } else {
    const quotaPerVideo = Math.max(20, Math.floor(MAX_RETURNED_EVENTS / Math.max(1, perVideoEvents.length)));
    for (const arr of perVideoEvents) {
      if (arr.length <= quotaPerVideo) {
        cappedEvents.push(...arr);
      } else {
        // Evenly stride across the full hour so the entire recording window is represented
        const step = arr.length / quotaPerVideo;
        for (let k = 0; k < quotaPerVideo; k++) {
          cappedEvents.push(arr[Math.floor(k * step)]);
        }
      }
    }
  }

  // Sort chronologically by date & time (matching oldest -> newest within range)
  cappedEvents.sort((a, b) => a.timestampMs - b.timestampMs || a.birdShortId.localeCompare(b.birdShortId));

  const payload = {
    success: true as const,
    dates: targetDates,
    sampledVideos: selectedEntries.length,
    totalAvailableVideos: allEntries.length,
    totalEvents,
    events: cappedEvents,
  };

  if (responseCache.size > 40) {
    const oldestKey = responseCache.keys().next().value;
    if (oldestKey) responseCache.delete(oldestKey);
  }
  responseCache.set(cacheKey, { ts: Date.now(), payload });

  return NextResponse.json(payload, {
    headers: {
      'Cache-Control': forceRefresh
        ? 'no-store, no-cache, must-revalidate'
        : 'private, max-age=30, stale-while-revalidate=60',
      'X-ChickenSee-Cache': 'MISS',
    },
  });
}
