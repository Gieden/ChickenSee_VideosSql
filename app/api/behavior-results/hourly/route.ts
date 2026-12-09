import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { AUTH_COOKIE_NAME, getSession } from '@/lib/auth';
import { downloadStorageFile, listStorageFiles } from '@/lib/supabase-storage';
import { extractOfficialSessionFolder } from '@/lib/recording-template';
import {
  buildStrictIdentityTransferMap,
  resolveStrictBirdDef,
  SHORT_ID_TO_CANONICAL_LABEL,
} from '@/lib/strict-identity-transfer';
import {
  evaluateBirdBehaviors,
  hasConsecutiveMorningAndAfternoon,
} from '@/lib/behavioral-thresholds';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 30;

// Server-side in-memory caches to keep Vercel invocations fast and Supabase Storage egress minimal.
const RESPONSE_CACHE_TTL_MS = 3 * 60 * 1000; // 3m per exact datesKey
const FILE_TEXT_CACHE_TTL_MS = 5 * 60 * 1000; // 5m per individual behavior_summary/frame_log file

interface CachedHourlyResponse {
  ts: number;
  payload: {
    success: true;
    dates: string[];
    hours: HourlyBehaviorLogRow[];
    days: DailyBehaviorLogRow[];
  };
}
const responseCache = new Map<string, CachedHourlyResponse>();
const fileTextCache = new Map<string, { ts: number; text: string }>();

function getCachedFileText(key: string): string | null {
  const hit = fileTextCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > FILE_TEXT_CACHE_TTL_MS) {
    fileTextCache.delete(key);
    return null;
  }
  return hit.text;
}

function setCachedFileText(key: string, text: string): void {
  if (fileTextCache.size > 300) {
    const oldestKey = fileTextCache.keys().next().value;
    if (oldestKey) fileTextCache.delete(oldestKey);
  }
  fileTextCache.set(key, { ts: Date.now(), text });
}

const BIRD_LABEL_TO_ID: Record<string, string> = {
  'Hen1 (Yellow)': 'hen1_yellow',
  'Hen2 (Blue)': 'hen2_blue',
  'Hen3 (Red)': 'hen3_red',
  'Hen4 (White)': 'hen4_white',
  'Hen5 (YellowGreen)': 'hen5_yellowgreen',
  'Saddle_Yellow(Hen1)': 'hen1_yellow',
  'Saddle_Blue(Hen2)': 'hen2_blue',
  'Saddle_Red(Hen3)': 'hen3_red',
  'Saddle_White(Hen4)': 'hen4_white',
  'Saddle_YellowGreen(Hen5)': 'hen5_yellowgreen',
  'ID1_H1 Yellow': 'hen1_yellow',
  'ID2_H2 Blue': 'hen2_blue',
  'ID_3_H3 Red': 'hen3_red',
  'ID4_H4 White': 'hen4_white',
  'ID5_H5 Yellow-Green': 'hen5_yellowgreen',
  'Hen2 (Green)': 'hen2_blue',
  'Hen3 (Blue)': 'hen3_red',
  'Hen4 (Bluegreen)': 'hen4_white',
  'Saddle_Green(Hen2)': 'hen2_blue',
  'Saddle_Blue(Hen3)': 'hen3_red',
  'Saddle_Bluegreen(Hen4)': 'hen4_white',
  'Hen1 (Green)': 'hen1_yellow',
  'Hen2 (White)': 'hen2_blue',
  'Hen4 (Yellow)': 'hen4_white',
  'Hen5 (Pink)': 'hen5_yellowgreen',
  'Rooster': 'rooster',
  'ID6_R1 Rooster': 'rooster',
  'Chicken': 'chicken_orange',
  'Chicken (Unidentified)': 'chicken_orange',
  'ID7_Chicken(Unidentified)': 'chicken_orange',
};

const DESIGNATED_BIRD_IDS = [
  'hen1_yellow',
  'hen2_blue',
  'hen3_red',
  'hen4_white',
  'hen5_yellowgreen',
  'rooster',
] as const;

export interface HourlyBirdMetrics {
  feedingPct: number;
  feedingS: number;
  feedingBelowNormal: boolean;
  drinkingPct: number;
  drinkingS: number;
  drinkingBelowNormal: boolean;
  isolationPct: number;
  isolationS: number;
  isolationAboveNormal: boolean;
  reducedMovementPct: number;
  reducedMovementS: number;
  reducedMovementAboveNormal: boolean;
  validObservationS: number;
}

export interface HourlyBehaviorLogRow {
  hour: number; // 7..17
  hourLabel: string; // "7 AM" .. "5 PM"
  period: 'MORNING' | 'MID-DAY' | 'AFTERNOON';
  integrity: 'intact' | 'corrupted' | 'unavailable';
  videoCount: number;
  birds: Record<string, HourlyBirdMetrics>;
}

export interface DailyBehaviorLogRow {
  date: string; // YYYY-MM-DD
  integrity: 'intact' | 'corrupted' | 'unavailable';
  videoCount: number;
  hasSufficientData: boolean; // true only when day has >=2 consecutive AM (7-11) AND >=2 consecutive PM (12-17) hours
  birds: Record<string, HourlyBirdMetrics>;
}

interface BirdAccum {
  feedingS: number;
  drinkingS: number;
  isolationS: number;
  inactivityS: number;
  validObsS: number;
  windowS: number;
  isoFlag: number;
  locoFlag: number;
  feedPctVals: number[];
  drinkPctVals: number[];
  isoPctVals: number[];
  locoPctVals: number[];
}

function formatHourShort(h: number): string {
  const startP = h >= 12 ? 'PM' : 'AM';
  const startH = h % 12 === 0 ? 12 : h % 12;
  const end24 = (h + 1) % 24;
  const endP = end24 >= 12 ? 'PM' : 'AM';
  const endH = end24 % 12 === 0 ? 12 : end24 % 12;
  if (startP === endP) return `${startH}–${endH} ${endP}`;
  return `${startH} ${startP}–${endH} ${endP}`;
}

function getPeriod(h: number): 'MORNING' | 'MID-DAY' | 'AFTERNOON' {
  if (h <= 9) return 'MORNING';
  if (h <= 13) return 'MID-DAY';
  return 'AFTERNOON';
}

function round1(val: number): number {
  return Math.round(Math.max(0, Math.min(100, val)) * 10) / 10;
}

function finalizeBirdAccum(birdId: string, acc: BirdAccum, dayDivisor = 1): HourlyBirdMetrics {
  const denom = acc.validObsS > 0 ? acc.validObsS : acc.windowS > 0 ? acc.windowS : 3600;
  const safeDiv = Math.max(1, dayDivisor);
  const rawPct = (vals: number[], seconds: number) => {
    const val =
      acc.validObsS > 0
        ? (seconds / denom) * 100
        : vals.length > 0
          ? vals.reduce((a, b) => a + b, 0) / vals.length
          : (seconds / denom) * 100;
    return Math.max(0, Math.min(100, val));
  };

  const feedingRaw = rawPct(acc.feedPctVals, acc.feedingS);
  const drinkingRaw = rawPct(acc.drinkPctVals, acc.drinkingS);
  const isolationRaw = rawPct(acc.isoPctVals, acc.isolationS);
  const reducedMovementRaw = rawPct(acc.locoPctVals, acc.inactivityS);

  // Evaluate against exact Table 4.3 P5/P95 individual thresholds using unrounded percentages
  const evalFlags = evaluateBirdBehaviors(birdId, {
    feedingPct: feedingRaw,
    drinkingPct: drinkingRaw,
    isolationPct: isolationRaw,
    reducedMovementPct: reducedMovementRaw,
  });

  return {
    feedingPct: round1(feedingRaw),
    feedingS: Math.round(acc.feedingS / safeDiv),
    feedingBelowNormal: evalFlags.feedingBelowNormal,
    drinkingPct: round1(drinkingRaw),
    drinkingS: Math.round(acc.drinkingS / safeDiv),
    drinkingBelowNormal: evalFlags.drinkingBelowNormal,
    isolationPct: round1(isolationRaw),
    isolationS: Math.round(acc.isolationS / safeDiv),
    isolationAboveNormal: evalFlags.isolationAboveNormal,
    reducedMovementPct: round1(reducedMovementRaw),
    reducedMovementS: Math.round(acc.inactivityS / safeDiv),
    reducedMovementAboveNormal: evalFlags.reducedMovementAboveNormal,
    validObservationS: Math.round(acc.validObsS / safeDiv),
  };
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
        .map((d) => d.trim())
        .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)),
    ),
  ).sort();

  if (targetDates.length === 0) {
    return NextResponse.json({ error: 'Invalid or missing date/dates (YYYY-MM-DD)' }, { status: 400 });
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
  } else {
    responseCache.delete(cacheKey);
  }
  const targetDateSet = new Set(targetDates);

  // Discover all official recordings for the requested date(s) (preferring tiny behavior_summary sidecars)
  const sources = new Map<string, { date: string; hour: number; localPath?: string; summaryCloudKey?: string; frameLogCloudKey?: string }>();

  const parseDateAndHourFromVid = (vid: string): { date: string; hour: number } | null => {
    const m = vid.match(/rec_(\d{4}-\d{2}-\d{2})_(\d{2})-\d{2}-\d{2}_\d+_video\.mp4/i);
    if (!m) return null;
    const h = Number.parseInt(m[2], 10);
    if (!Number.isInteger(h) || h < 0 || h >= 24) return null;
    return { date: m[1], hour: h };
  };

  // 1. Local frame_logs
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
    } catch { }
  }

  // 2. Cloud behavior_summary_* and frame_log_* for the requested date(s)
  try {
    const isSingleDate = targetDates.length === 1;
    const single = targetDates[0];
    const [sumFiles, flFiles, directRecFiles] = await Promise.all([
      listStorageFiles('results', isSingleDate ? `behavior_summary_rec_${single}` : 'behavior_summary_rec_'),
      listStorageFiles('results', isSingleDate ? `frame_log_rec_${single}` : 'frame_log_rec_'),
      listStorageFiles('results', isSingleDate ? `rec_${single}` : 'rec_'),
    ]);

    for (const cf of sumFiles) {
      const base = (cf.pathname || cf.storagePath || '').split('/').pop() || '';
      if (!base.startsWith('behavior_summary_') || !base.endsWith('.json')) continue;
      const vid = base.slice('behavior_summary_'.length, -'.json'.length);
      if (!extractOfficialSessionFolder(vid)) continue;
      const parsed = parseDateAndHourFromVid(vid);
      if (!parsed || !targetDateSet.has(parsed.date)) continue;
      const prev = sources.get(vid);
      sources.set(vid, { ...prev, date: parsed.date, hour: parsed.hour, summaryCloudKey: cf.storagePath || `results/${base}` });
    }

    for (const cf of flFiles) {
      const base = (cf.pathname || cf.storagePath || '').split('/').pop() || '';
      if (!base.startsWith('frame_log_') || !base.endsWith('.json')) continue;
      const vid = base.slice('frame_log_'.length, -'.json'.length);
      if (!extractOfficialSessionFolder(vid)) continue;
      const parsed = parseDateAndHourFromVid(vid);
      if (!parsed || !targetDateSet.has(parsed.date)) continue;
      const prev = sources.get(vid);
      sources.set(vid, { ...prev, date: parsed.date, hour: parsed.hour, frameLogCloudKey: cf.storagePath || `results/${base}` });
    }

    for (const cf of directRecFiles) {
      const base = (cf.pathname || cf.storagePath || '').split('/').pop() || '';
      if (!base.endsWith('.mp4.json') || base.endsWith('_results.json')) continue;
      const vid = base.slice(0, -'.json'.length);
      if (!extractOfficialSessionFolder(vid)) continue;
      const parsed = parseDateAndHourFromVid(vid);
      if (!parsed || !targetDateSet.has(parsed.date)) continue;
      const prev = sources.get(vid);
      if (!prev?.frameLogCloudKey) {
        sources.set(vid, { ...prev, date: parsed.date, hour: parsed.hour, frameLogCloudKey: cf.storagePath || `results/${base}` });
      }
    }
  } catch (err) {
    console.warn(`[behavior-results/hourly] Cloud listing failed:`, err);
  }

  // Download summaries in parallel batches of 6 (gentle on Windows sockets + reusing 5-minute per-file cache)
  const entries = Array.from(sources.entries());
  const downloaded: Array<{ vid: string; date: string; hour: number; rawText: string | null }> = [];
  let failedDownloads = 0;
  for (let i = 0; i < entries.length; i += 6) {
    const batch = entries.slice(i, i + 6);
    const batchRes = await Promise.all(
      batch.map(async ([vid, meta]) => {
        const fileCacheKey = meta.summaryCloudKey || meta.frameLogCloudKey || meta.localPath || vid;
        let rawText: string | null = !forceRefresh ? getCachedFileText(fileCacheKey) : null;
        if (!rawText && meta.localPath && fs.existsSync(meta.localPath)) {
          try {
            rawText = fs.readFileSync(meta.localPath, 'utf-8');
          } catch { }
        }
        if (!rawText && meta.summaryCloudKey) {
          try {
            rawText = await (await downloadStorageFile(meta.summaryCloudKey)).text();
          } catch { }
        }
        if (!rawText && meta.frameLogCloudKey) {
          try {
            rawText = await (await downloadStorageFile(meta.frameLogCloudKey)).text();
          } catch { }
        }
        if (rawText) {
          setCachedFileText(fileCacheKey, rawText);
        } else {
          failedDownloads += 1;
        }
        return { vid, date: meta.date, hour: meta.hour, rawText };
      }),
    );
    downloaded.push(...batchRes);
  }

  // Aggregate per hour (7..17) AND per date for daily-average multi-day mode
  type BucketState = {
    videoCount: number;
    hasValidData: boolean;
    hasCorrupted: boolean;
    birds: Map<string, BirdAccum>;
  };
  const hourBuckets = new Map<number, BucketState>();
  const dayBuckets = new Map<string, BucketState>();
  const dayHourBuckets = new Map<string, Map<number, BucketState>>();

  const accumulateInto = (bucket: BucketState, birdId: string, br: Record<string, unknown>) => {
    const acc = bucket.birds.get(birdId) ?? {
      feedingS: 0,
      drinkingS: 0,
      isolationS: 0,
      inactivityS: 0,
      validObsS: 0,
      windowS: 0,
      isoFlag: 0,
      locoFlag: 0,
      feedPctVals: [],
      drinkPctVals: [],
      isoPctVals: [],
      locoPctVals: [],
    };
    bucket.birds.set(birdId, acc);

    const winS = Number(br.window_duration_s) || 1800;
    const valObs = Number(br.valid_observation_duration_s) || 0;
    acc.windowS += winS;
    acc.validObsS += valObs;
    acc.feedingS += Number(br.feeding_s) || 0;
    acc.drinkingS += Number(br.drinking_s) || 0;
    acc.isolationS += Number(br.isolation_s) || 0;
    acc.inactivityS += Number(br.inactivity_s) || 0;
    acc.isoFlag += Number(br.is_socially_isolated) || 0;
    acc.locoFlag += Number(br.is_reduced_locomotor) || Number(br.is_lethargic) || 0;

    if (br.feeding_activity_pct != null && Number.isFinite(Number(br.feeding_activity_pct))) {
      acc.feedPctVals.push(Number(br.feeding_activity_pct));
    }
    if (br.drinking_activity_pct != null && Number.isFinite(Number(br.drinking_activity_pct))) {
      acc.drinkPctVals.push(Number(br.drinking_activity_pct));
    }
    if (br.social_isolation_pct != null && Number.isFinite(Number(br.social_isolation_pct))) {
      acc.isoPctVals.push(Number(br.social_isolation_pct));
    }
    if (br.reduced_locomotor_pct != null && Number.isFinite(Number(br.reduced_locomotor_pct))) {
      acc.locoPctVals.push(Number(br.reduced_locomotor_pct));
    }
  };

  for (const item of downloaded) {
    const hBucket = hourBuckets.get(item.hour) ?? {
      videoCount: 0,
      hasValidData: false,
      hasCorrupted: false,
      birds: new Map<string, BirdAccum>(),
    };
    hourBuckets.set(item.hour, hBucket);
    hBucket.videoCount += 1;

    const dBucket = dayBuckets.get(item.date) ?? {
      videoCount: 0,
      hasValidData: false,
      hasCorrupted: false,
      birds: new Map<string, BirdAccum>(),
    };
    dayBuckets.set(item.date, dBucket);
    dBucket.videoCount += 1;

    let perDayHours = dayHourBuckets.get(item.date);
    if (!perDayHours) {
      perDayHours = new Map<number, BucketState>();
      dayHourBuckets.set(item.date, perDayHours);
    }
    const dhBucket = perDayHours.get(item.hour) ?? {
      videoCount: 0,
      hasValidData: false,
      hasCorrupted: false,
      birds: new Map<string, BirdAccum>(),
    };
    perDayHours.set(item.hour, dhBucket);
    dhBucket.videoCount += 1;

    if (!item.rawText) {
      hBucket.hasCorrupted = true;
      dBucket.hasCorrupted = true;
      dhBucket.hasCorrupted = true;
      continue;
    }

    try {
      const fl = JSON.parse(item.rawText);
      const totalFrames = Number(fl?.total_frames) || 0;
      const bs = fl?.behavior_summary && typeof fl.behavior_summary === 'object' ? fl.behavior_summary : {};
      const birdRecords = Array.isArray(fl?.bird_records)
        ? fl.bird_records
        : Array.isArray(bs?.bird_records)
          ? bs.bird_records
          : [];

      if (birdRecords.length === 0 || (fl?.total_frames != null && totalFrames <= 0)) {
        hBucket.hasCorrupted = true;
        dBucket.hasCorrupted = true;
        dhBucket.hasCorrupted = true;
        continue;
      }

      hBucket.hasValidData = true;
      dBucket.hasValidData = true;
      dhBucket.hasValidData = true;
      const { trackToDesignated } = buildStrictIdentityTransferMap(fl);
      const resolveBirdId = (rawLbl: string, tid: number) => {
        const { def } = resolveStrictBirdDef(rawLbl, tid, trackToDesignated);
        const canonical = SHORT_ID_TO_CANONICAL_LABEL[def.shortId] || rawLbl;
        return BIRD_LABEL_TO_ID[canonical] || BIRD_LABEL_TO_ID[rawLbl] || 'chicken_orange';
      };

      for (const br of birdRecords) {
        const birdId = resolveBirdId(String(br.bird_label || ''), Number(br.track_id));
        accumulateInto(hBucket, birdId, br);
        accumulateInto(dBucket, birdId, br);
        accumulateInto(dhBucket, birdId, br);
      }
    } catch {
      hBucket.hasCorrupted = true;
      dBucket.hasCorrupted = true;
      dhBucket.hasCorrupted = true;
    }
  }

  const buildBirdsSummary = (bucket: BucketState) => {
    const birdsObj: Record<string, HourlyBirdMetrics> = {};
    const designatedMetrics: HourlyBirdMetrics[] = [];
    for (const [birdId, acc] of Array.from(bucket.birds.entries())) {
      const m = finalizeBirdAccum(birdId, acc, Math.max(1, bucket.videoCount));
      birdsObj[birdId] = m;
      if ((DESIGNATED_BIRD_IDS as readonly string[]).includes(birdId)) {
        designatedMetrics.push(m);
      }
    }
    const pool = designatedMetrics.length > 0 ? designatedMetrics : Object.values(birdsObj);
    if (pool.length > 0) {
      const avgRaw = (fn: (m: HourlyBirdMetrics) => number) =>
        pool.reduce((s, m) => s + fn(m), 0) / pool.length;
      const avgInt = (fn: (m: HourlyBirdMetrics) => number) =>
        Math.round(pool.reduce((s, m) => s + fn(m), 0) / pool.length);
      const feedRaw = avgRaw((m) => m.feedingPct);
      const drinkRaw = avgRaw((m) => m.drinkingPct);
      const isoRaw = avgRaw((m) => m.isolationPct);
      const locoRaw = avgRaw((m) => m.reducedMovementPct);
      const allEval = evaluateBirdBehaviors('all_chicken', {
        feedingPct: feedRaw,
        drinkingPct: drinkRaw,
        isolationPct: isoRaw,
        reducedMovementPct: locoRaw,
      });
      birdsObj['all_chicken'] = {
        feedingPct: round1(feedRaw),
        feedingS: avgInt((m) => m.feedingS),
        feedingBelowNormal: allEval.feedingBelowNormal,
        drinkingPct: round1(drinkRaw),
        drinkingS: avgInt((m) => m.drinkingS),
        drinkingBelowNormal: allEval.drinkingBelowNormal,
        isolationPct: round1(isoRaw),
        isolationS: avgInt((m) => m.isolationS),
        isolationAboveNormal: allEval.isolationAboveNormal,
        reducedMovementPct: round1(locoRaw),
        reducedMovementS: avgInt((m) => m.reducedMovementS),
        reducedMovementAboveNormal: allEval.reducedMovementAboveNormal,
        validObservationS: avgInt((m) => m.validObservationS),
      };
    }
    return birdsObj;
  };

  // Build ordered 7 AM .. 5 PM rows (hours 7..17)
  const hours: HourlyBehaviorLogRow[] = [];
  for (let h = 7; h <= 17; h++) {
    const bucket = hourBuckets.get(h);
    let integrity: 'intact' | 'corrupted' | 'unavailable' = 'unavailable';
    let birdsObj: Record<string, HourlyBirdMetrics> = {};
    if (bucket) {
      if (bucket.hasValidData) {
        integrity = 'intact';
        birdsObj = buildBirdsSummary(bucket);
      } else if (bucket.hasCorrupted) {
        integrity = 'corrupted';
      }
    }
    hours.push({
      hour: h,
      hourLabel: formatHourShort(h),
      period: getPeriod(h),
      integrity,
      videoCount: bucket?.videoCount || 0,
      birds: birdsObj,
    });
  }

  // Build ordered per-day average rows (one row per date in targetDates)
  // Day-level abnormality flags strictly require:
  //   2 consecutive flagged hourly videos in Morning (7 AM–12 PM, hrs 7–11)
  //   AND 2 consecutive flagged hourly videos in Afternoon (12 PM–5 PM, hrs 12–17)
  const days: DailyBehaviorLogRow[] = targetDates.map((d) => {
    const bucket = dayBuckets.get(d);
    let integrity: 'intact' | 'corrupted' | 'unavailable' = 'unavailable';
    let birdsObj: Record<string, HourlyBirdMetrics> = {};
    let hasSufficientData = false;
    if (bucket) {
      if (bucket.hasValidData) {
        integrity = 'intact';
        birdsObj = buildBirdsSummary(bucket);

        // Compute per-hour flags for this exact date and enforce 2-consecutive AM + 2-consecutive PM rule
        const perDayHours = dayHourBuckets.get(d);
        const validDayHours = new Set<number>();
        const feedHoursByBird = new Map<string, Set<number>>();
        const drinkHoursByBird = new Map<string, Set<number>>();
        const isoHoursByBird = new Map<string, Set<number>>();
        const locoHoursByBird = new Map<string, Set<number>>();

        const addFlagHour = (map: Map<string, Set<number>>, birdId: string, hr: number) => {
          let s = map.get(birdId);
          if (!s) {
            s = new Set<number>();
            map.set(birdId, s);
          }
          s.add(hr);
        };

        if (perDayHours) {
          for (const [hr, dhBucket] of Array.from(perDayHours.entries())) {
            if (!dhBucket.hasValidData) continue;
            validDayHours.add(hr);
            const hrBirds = buildBirdsSummary(dhBucket);
            for (const [bId, m] of Object.entries(hrBirds)) {
              if (m.feedingBelowNormal) addFlagHour(feedHoursByBird, bId, hr);
              if (m.drinkingBelowNormal) addFlagHour(drinkHoursByBird, bId, hr);
              if (m.isolationAboveNormal) addFlagHour(isoHoursByBird, bId, hr);
              if (m.reducedMovementAboveNormal) addFlagHour(locoHoursByBird, bId, hr);
            }
          }
        }

        hasSufficientData = hasConsecutiveMorningAndAfternoon(validDayHours);

        for (const [bId, metrics] of Object.entries(birdsObj)) {
          metrics.feedingBelowNormal = hasConsecutiveMorningAndAfternoon(
            feedHoursByBird.get(bId) ?? new Set<number>(),
          );
          metrics.drinkingBelowNormal = hasConsecutiveMorningAndAfternoon(
            drinkHoursByBird.get(bId) ?? new Set<number>(),
          );
          metrics.isolationAboveNormal = hasConsecutiveMorningAndAfternoon(
            isoHoursByBird.get(bId) ?? new Set<number>(),
          );
          metrics.reducedMovementAboveNormal = hasConsecutiveMorningAndAfternoon(
            locoHoursByBird.get(bId) ?? new Set<number>(),
          );
        }
      } else if (bucket.hasCorrupted) {
        integrity = 'corrupted';
      }
    }
    return {
      date: d,
      integrity,
      videoCount: bucket?.videoCount || 0,
      hasSufficientData,
      birds: birdsObj,
    };
  });

  const payload = {
    success: true as const,
    dates: targetDates,
    hours,
    days,
  };
  // Only cache complete responses so a transient dropped download never poisons the cache
  if (failedDownloads === 0) {
    if (responseCache.size > 60) {
      const oldestKey = responseCache.keys().next().value;
      if (oldestKey) responseCache.delete(oldestKey);
    }
    responseCache.set(cacheKey, { ts: Date.now(), payload });
  }

  return NextResponse.json(payload, {
    headers: {
      'Cache-Control': forceRefresh
        ? 'no-store, no-cache, must-revalidate'
        : 'private, max-age=30, stale-while-revalidate=60',
      'X-ChickenSee-Cache': 'MISS',
    },
  });
}
