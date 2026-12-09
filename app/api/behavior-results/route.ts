import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import os from 'os';
import path from 'path';
import initSqlJs from 'sql.js';
import { createClient } from '@supabase/supabase-js';
import { formatShortDay, normalizeIsoDate } from '@/lib/date-range';
import { averageAvailableSensorValues } from '@/lib/telemetry-averages';
import { SUPABASE_SENSOR_URL, SUPABASE_SENSOR_ANON_KEY } from '@/lib/supabase-sensor';
import {
  getArchivedDateCutoffs,
  getArchivedDatesSet,
  isItemArchivedByDate,
  parseTimestampMs,
  syncManifestFromCloud,
} from '@/lib/data-archive';
import { downloadStorageFile, listStorageFiles, listSyncedDatabases, uploadStorageFile } from '@/lib/supabase-storage';
import {
  extractOfficialSessionFolder,
  extractPairedSensorFolders,
} from '@/lib/recording-template';
import {
  buildStrictIdentityTransferMap,
  resolveStrictBirdDef,
  SHORT_ID_TO_CANONICAL_LABEL,
} from '@/lib/strict-identity-transfer';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 60;

import {
  BirdBehaviorCounts,
  IntervalTelemetry,
  getCachedIntervals,
  setCachedIntervals,
} from '@/lib/behavior-cache';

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
  // Older labels are folded into the same fixed flock IDs for historical reports.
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

function computeThi(tempC: number, rhPct: number): number {
  return Math.round((0.8 * tempC + (rhPct / 100.0) * (tempC - 14.4) + 46.4) * 10) / 10;
}

function classifyHeatStress(thi: number): 'Normal' | 'Moderate' | 'Severe' | 'Emergency' {
  if (thi >= 84.0) return 'Emergency';
  if (thi >= 79.0) return 'Severe';
  if (thi >= 74.0) return 'Moderate';
  return 'Normal';
}

function formatDateLabel(dateStr: string): string {
  const normalized = normalizeIsoDate(dateStr) ?? dateStr;
  return formatShortDay(normalized);
}

function formatFullTimeLabel(dateStr: string, timeSlot: string): string {
  const normalized = normalizeIsoDate(dateStr) ?? dateStr;
  const dateLbl = formatShortDay(normalized);
  const year = normalized.slice(0, 4);
  if (timeSlot === '00:00') {
    return `${dateLbl} ${year} · 12:00 AM – 06:00 AM`;
  } else if (timeSlot === '06:00') {
    return `${dateLbl} ${year} · 06:00 AM – 12:00 PM`;
  } else if (timeSlot === '12:00') {
    return `${dateLbl} ${year} · 12:00 PM – 06:00 PM`;
  } else if (timeSlot === '18:00') {
    return `${dateLbl} ${year} · 06:00 PM – 12:00 AM`;
  }
  return `${dateLbl} ${year} · ${timeSlot}`;
}


interface SessionTimeSlot {
  hour: number;
  minute: number;
  folderName?: string;
}

/**
 * Parses paired video/sensor folder names such as:
 *   rec_2026-10-20_09-00-00_000000
 *   rec_2026 - 10-20_09-00-00_000000
 */
function parseRecFolderDateTime(raw: string): { date: string; hour: number; minute: number; folderName: string } | null {
  if (!raw) return null;
  const m = raw.match(/rec[_\s-]*(\d{4})\s*-\s*(\d{2})\s*-\s*(\d{2})[_\s]+(\d{2})\s*-\s*(\d{2})(?:\s*-\s*(\d{2}))?(?:[_\s]+\d+)?/i);
  if (!m) return null;
  const year = m[1];
  const month = m[2];
  const day = m[3];
  const hour = Number.parseInt(m[4], 10);
  const minute = Number.parseInt(m[5], 10);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    return null;
  }
  return {
    date: `${year}-${month}-${day}`,
    hour,
    minute,
    folderName: m[0].trim(),
  };
}

function addSessionTime(
  map: Map<string, Map<string, SessionTimeSlot>>,
  date: string,
  hour: number,
  minute: number,
  folderName?: string,
) {
  if (!date || hour < 0 || hour > 23 || minute < 0 || minute > 59) return;
  let dayMap = map.get(date);
  if (!dayMap) {
    dayMap = new Map();
    map.set(date, dayMap);
  }
  const key = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  const existing = dayMap.get(key);
  if (!existing || (folderName && !existing.folderName)) {
    dayMap.set(key, { hour, minute, folderName });
  }
}

async function loadAnalyticsDbData() {
  const candidateDbPaths = [
    path.join(os.tmpdir(), 'zampen_analytics.db'),
    path.join(process.cwd(), 'analytics', 'zampen_analytics.db'),
  ].filter((p) => fs.existsSync(p));

  if (candidateDbPaths.length === 0) {
    return {
      metrics: [] as unknown[][],
      birdsByChunk: new Map<number, Record<string, BirdBehaviorCounts>>(),
    };
  }

  // Pick the most recently updated database file so a stale /tmp copy never masks fresh analytics
  candidateDbPaths.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  const dbPath = candidateDbPaths[0];

  const SQL = await initSqlJs();
  const buf = fs.readFileSync(dbPath);
  const db = new SQL.Database(buf);

  try {
    const metricsRes = db.exec(`
      SELECT hm.id, hm.date_slot, hm.hour_slot, hm.temp_avg_c, hm.humidity_avg_pct,
             hm.ammonia_ppm_avg, hm.thi_avg, hm.sensor_data_available,
             pj.video_path, pj.video_filename, pj.completed_at, hm.created_at
      FROM half_hour_metrics hm
      LEFT JOIN processing_jobs pj ON pj.id = hm.job_id
      ORDER BY hm.date_slot ASC, hm.hour_slot ASC
    `);

    const birdsRes = db.exec(`
      SELECT chunk_metric_id, bird_label,
             sum(reduced_eating_flag) as red_eat,
             sum(case when feeding_bouts = 0 and feeding_s < 1.0 then 1 else 0 end) as low_feed,
             sum(case when drinking_bouts = 0 and drinking_s < 1.0 then 1 else 0 end) as low_drink,
             sum(is_lethargic) as leth,
             sum(case when inactivity_s >= 900.0 then 1 else 0 end) as inact,
             sum(pecking_aggressor_count) as isolation_events
      FROM bird_track_metrics
      GROUP BY chunk_metric_id, bird_label
    `);

    const metrics = metricsRes?.[0]?.values || [];
    const birds = birdsRes?.[0]?.values || [];
    const birdsByChunk = new Map<number, Record<string, BirdBehaviorCounts>>();
    for (const row of birds) {
      const [chunkId, label, redEat, lowFeed, lowDrink, leth, inact, isoEvents] = row as [
        number, string, number, number, number, number, number, number
      ];
      const birdId = BIRD_LABEL_TO_ID[label];
      if (!birdId) continue;

      if (!birdsByChunk.has(chunkId)) birdsByChunk.set(chunkId, {});
      const feedCount = Math.max(Number(redEat) || 0, Number(lowFeed) || 0);
      const drinkCount = Number(lowDrink) || 0;
      const locomotorCount = Math.max(Number(leth) || 0, Number(inact) || 0);
      const isolationCount = Number(isoEvents) || 0;

      birdsByChunk.get(chunkId)![birdId] = {
        reducedFeeding: feedCount,
        reducedDrinking: drinkCount,
        prolongedInactivity: locomotorCount,
        reducedLocomotor: locomotorCount,
        featherPecking: isolationCount,
        socialIsolation: isolationCount,
      };
    }

    return { metrics, birdsByChunk };
  } finally {
    db.close();
  }
}

async function loadSupabaseSlotAverages(dateStr: string, startH: number, endH: number) {
  try {
    const serviceRoleKey = process.env.SUPABASE_SENSOR_SERVICE_ROLE_KEY?.trim();
    const activeKey = serviceRoleKey || SUPABASE_SENSOR_ANON_KEY;
    const client = createClient(SUPABASE_SENSOR_URL, activeKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    // Convert PHT (UTC+8) slot bounds to UTC ISO strings so Supabase recorded_at aligns with local pen time
    const startIso = new Date(`${dateStr}T${String(startH).padStart(2, '0')}:00:00+08:00`).toISOString();
    const endIso = new Date(`${dateStr}T${String(Math.min(23, endH - 1)).padStart(2, '0')}:59:59.999+08:00`).toISOString();

    const { data, error } = await client
      .from('sensor_logs')
      .select('temperature, humidity, ammonia_ppm, sound_db')
      .gte('recorded_at', startIso)
      .lte('recorded_at', endIso)
      .limit(500);

    if (error) {
      console.warn(`Supabase slot average failed for ${dateStr} [${startH}-${endH}]:`, error.message);
      return null;
    }

    if (data && data.length > 0) {
      const average = (values: Array<number | null>) => averageAvailableSensorValues(values);
      const round = (value: number | null, digits: number) =>
        value === null ? null : Number(value.toFixed(digits));

      return {
        tempC: round(average(data.map((d) => d.temperature)), 1),
        humidityPct: round(average(data.map((d) => d.humidity)), 1),
        ammoniaPpm: round(average(data.map((d) => d.ammonia_ppm)), 5),
        soundDb: round(average(data.map((d) => d.sound_db)), 1),
      };
    }
  } catch (err) {
    console.warn(`Supabase slot average failed for ${dateStr} [${startH}-${endH}]:`, err);
  }
  return null;
}

const CLOUD_BEHAVIOR_INDEX_PATH = 'results/behavior_results_index.json';
const MEMORY_RESPONSE_TTL_MS = 3 * 60 * 1000;
const CLOUD_INDEX_TTL_MS = 5 * 60 * 1000;
let behaviorFullResponseCache: { ts: number; body: Record<string, unknown> } | null = null;

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const reqDate = searchParams.get('date');
    const reqStartDate = searchParams.get('startDate');
    const reqEndDate = searchParams.get('endDate');
    const forceRefresh = searchParams.get('refresh') === 'true';
    const isUnfiltered = !reqDate && !reqStartDate && !reqEndDate;

    if (forceRefresh) {
      behaviorFullResponseCache = null;
    }

    if (isUnfiltered && !forceRefresh) {
      if (behaviorFullResponseCache && Date.now() - behaviorFullResponseCache.ts < MEMORY_RESPONSE_TTL_MS) {
        return NextResponse.json(behaviorFullResponseCache.body, {
          headers: {
            'Cache-Control': 'private, max-age=60, stale-while-revalidate=120',
            'X-ChickenSee-Cache': 'MEM-HIT',
          },
        });
      }
      try {
        const idxBlob = await downloadStorageFile(CLOUD_BEHAVIOR_INDEX_PATH);
        const parsed = JSON.parse(await idxBlob.text());
        if (
          parsed &&
          typeof parsed.generatedAt === 'number' &&
          Date.now() - parsed.generatedAt < CLOUD_INDEX_TTL_MS &&
          parsed.body?.success &&
          Array.isArray(parsed.body.intervals)
        ) {
          behaviorFullResponseCache = { ts: parsed.generatedAt, body: parsed.body };
          return NextResponse.json(parsed.body, {
            headers: {
              'Cache-Control': 'private, max-age=60, stale-while-revalidate=120',
              'X-ChickenSee-Cache': 'CLOUD-INDEX-HIT',
            },
          });
        }
      } catch {
        // Cloud index missing or expired — compute fresh below
      }
    }

    await syncManifestFromCloud();
    const archivedSet = getArchivedDatesSet();
    const archivedCutoffs = getArchivedDateCutoffs();

    // Load paired sensors.sqlite folders once so both interval building and video coverage
    // enforce that every included recording has a paired sensors.sqlite (or verified sensor readings).
    let syncedDbsCache: Awaited<ReturnType<typeof listSyncedDatabases>> = [];
    try {
      syncedDbsCache = await listSyncedDatabases({ includeArchived: false });
    } catch (err) {
      console.warn('Could not list paired sensor session folders:', err);
    }
    const pairedSensorFolders = extractPairedSensorFolders(syncedDbsCache);
    const hasPairedSensorListing = pairedSensorFolders.size > 0;

    const now = Date.now();
    let intervals: IntervalTelemetry[] = [];

    const cached = getCachedIntervals(forceRefresh);
    if (cached) {
      intervals = cached;
    } else {
      let analyticsData: { metrics: unknown[][]; birdsByChunk: Map<number, Record<string, BirdBehaviorCounts>> } = {
        metrics: [],
        birdsByChunk: new Map(),
      };
      try {
        analyticsData = await loadAnalyticsDbData();
      } catch (dbErr) {
        console.warn('Local zampen_analytics.db unavailable; falling back to Supabase Storage summaries:', dbErr);
      }
      const dbVideoNames = new Set<string>();
      const grouped = new Map<string, {
        date: string;
        slot: string;
        startHour: number;
        endHour: number;
        tempValues: unknown[];
        humidityValues: unknown[];
        ammoniaValues: unknown[];
        thiValues: unknown[];
        soundValues: unknown[];
        behaviorsByBird: Record<string, BirdBehaviorCounts>;
      }>();

      for (const metricRow of analyticsData.metrics) {
        const [
          chunkId,
          rawDate,
          hourSlot,
          tempAvg,
          humidityAvg,
          ammoniaAvg,
          thiAvg,
          sensorDataAvailable,
          ,
          rawVideoFilename,
          rawCompletedAt,
          rawChunkCreatedAt,
        ] = metricRow as [number, string, string, unknown, unknown, unknown, unknown, unknown, unknown, unknown, unknown, unknown];
        const date = normalizeIsoDate(rawDate);
        const hour = Number.parseInt(hourSlot, 10);
        if (!date || !Number.isInteger(hour) || hour < 0 || hour >= 24) continue;
        const vidStr = String(rawVideoFilename || '').trim();
        const sessionFolder = extractOfficialSessionFolder(vidStr);
        if (!sessionFolder) continue;
        const hasPairedSensor =
          Number(sensorDataAvailable) > 0 ||
          pairedSensorFolders.has(sessionFolder.toLowerCase());
        if (!hasPairedSensor) continue;
        const chunkMs = parseTimestampMs(String(rawCompletedAt || rawChunkCreatedAt || ''));
        if (isItemArchivedByDate(date, chunkMs, archivedCutoffs)) continue;
        if (vidStr) dbVideoNames.add(vidStr);

        const startHour = hour < 6 ? 0 : hour < 12 ? 6 : hour < 18 ? 12 : 18;
        const slot = `${String(startHour).padStart(2, '0')}:00`;
        const key = `${date}_${slot}`;
        if (!grouped.has(key)) {
          grouped.set(key, {
            date,
            slot,
            startHour,
            endHour: startHour + 6,
            tempValues: [],
            humidityValues: [],
            ammoniaValues: [],
            thiValues: [],
            soundValues: [],
            behaviorsByBird: {},
          });
        }

        const interval = grouped.get(key)!;
        if (Number(sensorDataAvailable)) {
          interval.tempValues.push(tempAvg);
          interval.humidityValues.push(humidityAvg);
          interval.ammoniaValues.push(ammoniaAvg);
          interval.thiValues.push(thiAvg);
        }

        const chunkBirds = analyticsData.birdsByChunk.get(Number(chunkId));
        if (!chunkBirds) continue;
        for (const [birdId, counts] of Object.entries(chunkBirds)) {
          const current = interval.behaviorsByBird[birdId] ??= {
            reducedFeeding: 0,
            reducedDrinking: 0,
            prolongedInactivity: 0,
            featherPecking: 0,
            socialIsolation: 0,
            reducedLocomotor: 0,
          };
          current.reducedFeeding += counts.reducedFeeding;
          current.reducedDrinking += counts.reducedDrinking;
          current.prolongedInactivity += counts.prolongedInactivity;
          current.featherPecking += counts.featherPecking;
          current.socialIsolation += counts.socialIsolation ?? counts.featherPecking;
          current.reducedLocomotor += counts.reducedLocomotor ?? counts.prolongedInactivity;
        }
      }

      // Real-time cloud & local frame-log merge: prefer tiny (~2 KB) behavior_summary_<video>.json
      // sidecars to avoid downloading 3.2 MB frame_logs on every rebuild, with 100% lossless
      // fallback to full frame_log_<video>.json if a sidecar does not exist yet.
      const liveLogs = new Map<string, { localPath?: string; summaryCloudKey?: string; cloudKey?: string; uploadedAt?: string; updatedMs: number }>();
      const localFlDir = path.join(process.cwd(), 'local-storage', 'results', 'frame_logs');
      if (fs.existsSync(localFlDir)) {
        try {
          for (const fname of fs.readdirSync(localFlDir)) {
            if (!fname.endsWith('.json')) continue;
            const vid = fname.replace(/^frame_log_/, '').replace(/\.json$/i, '');
            const fullPath = path.join(localFlDir, fname);
            const mtimeMs = fs.statSync(fullPath).mtimeMs || 0;
            if (vid) liveLogs.set(vid, { localPath: fullPath, updatedMs: mtimeMs });
          }
        } catch { }
      }
      try {
        const [summaryFiles, frameLogFiles, directRecFiles] = await Promise.all([
          listStorageFiles('results', 'behavior_summary_'),
          listStorageFiles('results', 'frame_log_'),
          listStorageFiles('results', 'rec_'),
        ]);
        for (const cf of summaryFiles) {
          const base = (cf.pathname || cf.storagePath || '').split('/').pop() || '';
          if (!base.startsWith('behavior_summary_') || !base.endsWith('.json')) continue;
          const vid = base.slice('behavior_summary_'.length, -'.json'.length);
          if (!vid) continue;
          const upMs = cf.uploadedAt ? Date.parse(cf.uploadedAt) || 0 : 0;
          const prev = liveLogs.get(vid);
          liveLogs.set(vid, {
            ...prev,
            summaryCloudKey: cf.storagePath || `results/${base}`,
            uploadedAt: cf.uploadedAt || prev?.uploadedAt,
            updatedMs: Math.max(prev?.updatedMs || 0, upMs),
          });
        }
        for (const cf of frameLogFiles) {
          const base = (cf.pathname || cf.storagePath || '').split('/').pop() || '';
          if (!base.startsWith('frame_log_') || !base.endsWith('.json')) continue;
          const vid = base.slice('frame_log_'.length, -'.json'.length);
          if (!vid) continue;
          const upMs = cf.uploadedAt ? Date.parse(cf.uploadedAt) || 0 : 0;
          const prev = liveLogs.get(vid);
          liveLogs.set(vid, {
            ...prev,
            localPath: prev?.localPath,
            cloudKey: cf.storagePath || `results/${base}`,
            uploadedAt: cf.uploadedAt || prev?.uploadedAt,
            updatedMs: Math.max(prev?.updatedMs || 0, upMs),
          });
        }
        for (const cf of directRecFiles) {
          const base = (cf.pathname || cf.storagePath || '').split('/').pop() || '';
          if (!base.endsWith('.mp4.json') || base.endsWith('_results.json')) continue;
          const vid = base.slice(0, -'.json'.length);
          if (!vid) continue;
          const upMs = cf.uploadedAt ? Date.parse(cf.uploadedAt) || 0 : 0;
          const prev = liveLogs.get(vid);
          if (!prev?.cloudKey) {
            liveLogs.set(vid, {
              ...prev,
              localPath: prev?.localPath,
              cloudKey: cf.storagePath || `results/${base}`,
              uploadedAt: cf.uploadedAt || prev?.uploadedAt,
              updatedMs: Math.max(prev?.updatedMs || 0, upMs),
            });
          }
        }
      } catch { }

      // Download active cloud/local behavior summaries in parallel batches of 8 for fast Vercel response
      const activeLiveEntries = Array.from(liveLogs.entries()).filter(([vid, meta]) => {
        if (dbVideoNames.has(vid)) return false;
        const sessionFolder = extractOfficialSessionFolder(vid);
        if (!sessionFolder) return false;
        const preRec = parseRecFolderDateTime(vid);
        if (preRec?.date && isItemArchivedByDate(preRec.date, meta.updatedMs, archivedCutoffs)) {
          return false;
        }
        return true;
      });

      const downloadedLiveTexts: Array<{ vid: string; meta: { localPath?: string; summaryCloudKey?: string; cloudKey?: string; uploadedAt?: string; updatedMs: number }; rawText: string }> = [];
      for (let i = 0; i < activeLiveEntries.length; i += 8) {
        const batch = activeLiveEntries.slice(i, i + 8);
        const batchRes = await Promise.all(
          batch.map(async ([vid, meta]) => {
            let rawText: string | null = null;
            if (meta.localPath && fs.existsSync(meta.localPath)) {
              try { rawText = fs.readFileSync(meta.localPath, 'utf-8'); } catch { }
            }
            if (!rawText && meta.summaryCloudKey) {
              try { rawText = await (await downloadStorageFile(meta.summaryCloudKey)).text(); } catch { }
            }
            if (!rawText && meta.cloudKey) {
              try { rawText = await (await downloadStorageFile(meta.cloudKey)).text(); } catch { }
            }
            return rawText ? { vid, meta, rawText } : null;
          }),
        );
        for (const item of batchRes) {
          if (item) downloadedLiveTexts.push(item);
        }
      }

      for (const { vid, meta, rawText } of downloadedLiveTexts) {
        try {
          const fl = JSON.parse(rawText);
          const sessionFolder = extractOfficialSessionFolder(String(fl.video || vid));
          if (!sessionFolder) continue;
          const hasEnvReadings =
            Array.isArray(fl.environment_readings) && fl.environment_readings.length > 0;
          const hasPairedSqlite = pairedSensorFolders.has(sessionFolder.toLowerCase());
          if (!hasPairedSqlite && !hasEnvReadings) continue;
          const parsedRec = parseRecFolderDateTime(String(fl.video || vid));
          const rawStart = String(fl.start_time || meta.uploadedAt || '');
          const isoDate = parsedRec?.date || normalizeIsoDate(rawStart.slice(0, 10));
          if (!isoDate) continue;
          if (isItemArchivedByDate(isoDate, meta.updatedMs, archivedCutoffs)) continue;
          let hour = parsedRec?.hour ?? 8;
          if (!parsedRec && rawStart.length >= 13) {
            const hParsed = Number.parseInt(rawStart.slice(11, 13), 10);
            if (Number.isInteger(hParsed) && hParsed >= 0 && hParsed < 24) hour = hParsed;
          }
          const startHour = hour < 6 ? 0 : hour < 12 ? 6 : hour < 18 ? 12 : 18;
          const slot = `${String(startHour).padStart(2, '0')}:00`;
          const key = `${isoDate}_${slot}`;
          if (!grouped.has(key)) {
            grouped.set(key, {
              date: isoDate,
              slot,
              startHour,
              endHour: startHour + 6,
              tempValues: [],
              humidityValues: [],
              ammoniaValues: [],
              thiValues: [],
              soundValues: [],
              behaviorsByBird: {},
            });
          }
          const interval = grouped.get(key)!;
          if (Array.isArray(fl.environment_readings)) {
            for (const er of fl.environment_readings) {
              const tVal = Number(er?.temperature_c);
              const hVal = Number(er?.humidity_pct);
              const nVal = Number(er?.ammonia_ppm);
              const sVal = Number(er?.sound_db);
              if (Number.isFinite(tVal) && tVal > 0) interval.tempValues.push(tVal);
              if (Number.isFinite(hVal) && hVal > 0) interval.humidityValues.push(hVal);
              if (Number.isFinite(nVal) && nVal >= 0 && (tVal > 0 || hVal > 0)) interval.ammoniaValues.push(nVal);
              if (Number.isFinite(sVal) && sVal > 0) interval.soundValues.push(sVal);
            }
          }
          const { trackToDesignated } = buildStrictIdentityTransferMap(fl);
          const resolveIntervalBirdId = (rawLbl: string, tid: number) => {
            const { def } = resolveStrictBirdDef(rawLbl, tid, trackToDesignated);
            const canonical = SHORT_ID_TO_CANONICAL_LABEL[def.shortId] || rawLbl;
            return BIRD_LABEL_TO_ID[canonical] || BIRD_LABEL_TO_ID[rawLbl] || 'chicken_orange';
          };
          if (Array.isArray(fl.bird_records) && fl.bird_records.length > 0) {
            for (const br of fl.bird_records) {
              const birdId = resolveIntervalBirdId(String(br.bird_label || ''), Number(br.track_id));
              const cur = interval.behaviorsByBird[birdId] ??= {
                reducedFeeding: 0,
                reducedDrinking: 0,
                prolongedInactivity: 0,
                featherPecking: 0,
                socialIsolation: 0,
                reducedLocomotor: 0,
              };
              const feedFlag = Number(br.reduced_feeding_flag) || Number(br.reduced_eating_flag) || 0;
              const drinkFlag = Number(br.reduced_drinking_flag) || 0;
              const locoFlag = Number(br.is_reduced_locomotor) || Number(br.is_lethargic) || 0;
              const isoEvents = Number(br.social_isolation_events) || 0;
              cur.reducedFeeding += feedFlag;
              cur.reducedDrinking += drinkFlag;
              cur.prolongedInactivity += locoFlag;
              cur.reducedLocomotor += locoFlag;
              cur.featherPecking += isoEvents;
              cur.socialIsolation += isoEvents;
            }
          } else if (Array.isArray(fl.behavior_events)) {
            for (const ev of fl.behavior_events) {
              const birdId = resolveIntervalBirdId(String(ev.bird_label || ''), Number(ev.track_id));
              const cur = interval.behaviorsByBird[birdId] ??= {
                reducedFeeding: 0,
                reducedDrinking: 0,
                prolongedInactivity: 0,
                featherPecking: 0,
                socialIsolation: 0,
                reducedLocomotor: 0,
              };
              const beh = String(ev.behavior || '').toLowerCase();
              if (beh === 'inactive') {
                cur.prolongedInactivity += 1;
                cur.reducedLocomotor += 1;
              } else if (beh === 'social_isolation') {
                cur.socialIsolation += 1;
                cur.featherPecking += 1;
              }
            }
          }
        } catch { }
      }

      const roundOpt = (val: number | null, digits: number) =>
        val === null ? null : Number(val.toFixed(digits));

      const builtIntervals: IntervalTelemetry[] = await Promise.all(
        Array.from(grouped.values()).map(async (group) => {
          const pairedTemp = roundOpt(averageAvailableSensorValues(group.tempValues), 1);
          const pairedHum = roundOpt(averageAvailableSensorValues(group.humidityValues), 1);
          const pairedNh3 = roundOpt(averageAvailableSensorValues(group.ammoniaValues), 5);
          const pairedSound = roundOpt(averageAvailableSensorValues(group.soundValues), 1);

          // Prefer true full-window paired sensor averages (from sensors.sqlite / behavior_summary / half_hour_metrics).
          // Only fall back to Supabase realtime sensor_logs for any field missing from paired summaries (e.g. soundDb).
          const needsFallback =
            pairedTemp === null || pairedHum === null || pairedNh3 === null || pairedSound === null;
          const sensorAvg = needsFallback
            ? await loadSupabaseSlotAverages(group.date, group.startHour, group.endHour)
            : null;

          const tempC = pairedTemp ?? sensorAvg?.tempC ?? null;
          const humidityPct = pairedHum ?? sensorAvg?.humidityPct ?? null;
          const ammoniaPpm = pairedNh3 ?? sensorAvg?.ammoniaPpm ?? null;
          const soundDb = pairedSound ?? sensorAvg?.soundDb ?? null;
          const storedThi = roundOpt(averageAvailableSensorValues(group.thiValues), 1);
          const thi = tempC !== null && humidityPct !== null
            ? computeThi(tempC, humidityPct)
            : storedThi;
          const heatStress = thi === null ? 'Unavailable' : classifyHeatStress(thi);

          return {
            id: `int_${group.date.replace(/-/g, '_')}_${group.slot.replace(':', '')}`,
            date: group.date,
            dateLabel: formatDateLabel(group.date),
            timeSlot: group.slot,
            intervalLabel: `${formatDateLabel(group.date)} · ${group.slot}`,
            fullTimeLabel: formatFullTimeLabel(group.date, group.slot),
            tempC,
            humidityPct,
            ammoniaPpm,
            soundDb,
            thi,
            heatStress,
            behaviorsByBird: group.behaviorsByBird,
          };
        }),
      );

      builtIntervals.sort((a, b) => a.date.localeCompare(b.date) || a.timeSlot.localeCompare(b.timeSlot));

      setCachedIntervals(builtIntervals);
      intervals = builtIntervals;
    }

    // Active intervals are already filtered per-chunk/per-log against archivedCutoffs
    // (so pre-wipe dates stay hidden while post-wipe freshly processed videos appear immediately)
    const activeIntervals = intervals;

    // Apply query filters if requested
    const normalizedReqDate = reqDate ? normalizeIsoDate(reqDate) : null;
    const normalizedStartDate = reqStartDate ? normalizeIsoDate(reqStartDate) : null;
    const normalizedEndDate = reqEndDate ? normalizeIsoDate(reqEndDate) : null;

    let filtered = activeIntervals;
    if (normalizedReqDate) {
      filtered = filtered.filter((i) => i.date === normalizedReqDate);
    } else if (normalizedStartDate && normalizedEndDate) {
      filtered = filtered.filter((i) => i.date >= normalizedStartDate && i.date <= normalizedEndDate);
    }

    const availableDates = Array.from(new Set(activeIntervals.map((i) => i.date))).sort().reverse();

    // Build per-date session time slots, full-day (7:00 AM – 5:00 PM) video detection coverage,
    // and the exact list of processed videos included for each day (for user verification).
    const sessionTimesMap = new Map<string, Map<string, SessionTimeSlot>>();
    const detectedHoursByDate = new Map<string, Set<number>>();
    interface ProcessedVideoEntry {
      video: string;
      timeLabel: string;
      hour: number | null;
      source: string;
      processedAt: string | null;
    }
    const videosMapByDate = new Map<string, Map<string, ProcessedVideoEntry>>();

    const formatHourClock = (h: number | null, m = 0): string => {
      if (h === null || !Number.isInteger(h) || h < 0 || h > 23) return 'Time n/a';
      const period = h >= 12 ? 'PM' : 'AM';
      const h12 = h % 12 === 0 ? 12 : h % 12;
      return `${h12}:${String(Math.max(0, Math.min(59, m))).padStart(2, '0')} ${period}`;
    };

    const recordDetectedHour = (dateStr: string | null | undefined, hr: number) => {
      const norm = dateStr ? normalizeIsoDate(dateStr) : null;
      if (!norm || !Number.isInteger(hr) || hr < 0 || hr > 23) return;
      let set = detectedHoursByDate.get(norm);
      if (!set) {
        set = new Set<number>();
        detectedHoursByDate.set(norm, set);
      }
      set.add(hr);
    };

    const recordDayVideo = (
      dateStr: string | null | undefined,
      videoName: string,
      hour: number | null,
      minute: number,
      source: string,
      processedAt: string | null,
    ) => {
      const norm = dateStr ? normalizeIsoDate(dateStr) : null;
      const cleanName = (videoName || '').trim();
      if (!norm || !cleanName) return;
      let byVid = videosMapByDate.get(norm);
      if (!byVid) {
        byVid = new Map();
        videosMapByDate.set(norm, byVid);
      }
      const key = cleanName.toLowerCase();
      const existing = byVid.get(key);
      if (!existing || (existing.hour === null && hour !== null)) {
        byVid.set(key, {
          video: cleanName,
          timeLabel: formatHourClock(hour, minute),
          hour,
          source,
          processedAt: processedAt || existing?.processedAt || null,
        });
      }
    };

    for (const dbMeta of syncedDbsCache) {
      const candidates = [dbMeta.sessionFolder, dbMeta.pathname, dbMeta.storagePath, dbMeta.localPath];
      for (const cand of candidates) {
        if (!cand) continue;
        const parsed = parseRecFolderDateTime(cand);
        if (parsed) {
          addSessionTime(sessionTimesMap, parsed.date, parsed.hour, parsed.minute, parsed.folderName);
          break;
        }
      }
    }

    try {
      const analyticsForTimes = await loadAnalyticsDbData();
      for (const row of analyticsForTimes.metrics) {
        const sensorDataAvail = Number(row[7]) || 0;
        const videoPath = String(row[8] || '');
        const videoFilename = String(row[9] || '');
        const completedAt = row[10] ? String(row[10]) : row[11] ? String(row[11]) : null;
        const chunkMs = parseTimestampMs(completedAt || '');
        const displayVid = videoFilename || (videoPath ? path.basename(videoPath) : '');
        const sessionFolder = extractOfficialSessionFolder(displayVid);
        if (!sessionFolder) continue;
        if (sensorDataAvail <= 0 && !pairedSensorFolders.has(sessionFolder.toLowerCase())) continue;
        const parsedFolder = parseRecFolderDateTime(videoPath) || parseRecFolderDateTime(videoFilename);
        if (parsedFolder) {
          if (isItemArchivedByDate(parsedFolder.date, chunkMs, archivedCutoffs)) continue;
          addSessionTime(sessionTimesMap, parsedFolder.date, parsedFolder.hour, parsedFolder.minute, parsedFolder.folderName);
          recordDetectedHour(parsedFolder.date, parsedFolder.hour);
          if (displayVid) {
            recordDayVideo(parsedFolder.date, displayVid, parsedFolder.hour, parsedFolder.minute, 'Local DB', completedAt);
          }
        }
      }
    } catch {
      // Non-fatal: paired sensor folders and cloud frame logs still populate coverage
    }

    // Also record detected video hours & filenames from cloud/local behavior_summary_*, frame_log_*, and direct rec_*.mp4.json
    try {
      const [sumFiles, flFiles, directRecFiles] = await Promise.all([
        listStorageFiles('results', 'behavior_summary_'),
        listStorageFiles('results', 'frame_log_'),
        listStorageFiles('results', 'rec_'),
      ]);
      const validDirectRecs = directRecFiles.filter((cf) => {
        const b = (cf.pathname || cf.storagePath || '').split('/').pop() || '';
        return b.endsWith('.mp4.json') && !b.endsWith('_results.json');
      });
      const summaryVidSet = new Set(
        sumFiles.map((cf) =>
          ((cf.pathname || cf.storagePath || '').split('/').pop() || '')
            .replace(/^behavior_summary_/, '')
            .replace(/\.json$/i, '')
            .toLowerCase(),
        ),
      );
      for (const cf of [...sumFiles, ...flFiles, ...validDirectRecs]) {
        const base = (cf.pathname || cf.storagePath || '').split('/').pop() || '';
        const vidName = base
          .replace(/^behavior_summary_/, '')
          .replace(/^frame_log_/, '')
          .replace(/\.json$/i, '');
        const sessionFolder = extractOfficialSessionFolder(vidName);
        if (!sessionFolder) continue;
        const hasPairedOrSummary =
          !hasPairedSensorListing ||
          pairedSensorFolders.has(sessionFolder.toLowerCase()) ||
          summaryVidSet.has(vidName.toLowerCase());
        if (!hasPairedOrSummary) continue;
        const upIso = cf.uploadedAt || null;
        const upMs = upIso ? Date.parse(upIso) || 0 : 0;
        const parsed = parseRecFolderDateTime(base);
        if (parsed) {
          if (isItemArchivedByDate(parsed.date, upMs, archivedCutoffs)) continue;
          addSessionTime(sessionTimesMap, parsed.date, parsed.hour, parsed.minute, parsed.folderName);
          recordDetectedHour(parsed.date, parsed.hour);
          recordDayVideo(parsed.date, vidName || base, parsed.hour, parsed.minute, 'Cloud Sync', upIso);
        }
      }
    } catch {
      // Non-fatal
    }

    const sessionTimesByDate: Record<string, SessionTimeSlot[]> = {};
    for (const [d, slotMap] of Array.from(sessionTimesMap.entries())) {
      sessionTimesByDate[d] = Array.from(slotMap.values()).sort(
        (a, b) => a.hour * 60 + a.minute - (b.hour * 60 + b.minute),
      );
    }

    const formatHour12 = (h: number) => {
      const period = h >= 12 ? 'PM' : 'AM';
      const h12 = h % 12 === 0 ? 12 : h % 12;
      return `${h12}:00 ${period}`;
    };

    const dayCoverageByDate: Record<
      string,
      {
        detectedHours: number[];
        daytimeHoursCount: number;
        earliestHour: number | null;
        latestHour: number | null;
        isFullDayComplete: boolean;
        coverageLabel: string;
      }
    > = {};

    for (const d of availableDates) {
      const hours = Array.from(detectedHoursByDate.get(d) || []).sort((a, b) => a - b);
      const daytimeHours = hours.filter((h) => h >= 7 && h <= 17);
      const earliestHour = daytimeHours.length > 0 ? daytimeHours[0] : hours.length > 0 ? hours[0] : null;
      const latestHour = daytimeHours.length > 0 ? daytimeHours[daytimeHours.length - 1] : hours.length > 0 ? hours[hours.length - 1] : null;
      // Full-day (7:00 AM – 5:00 PM) requires coverage from <= 7 AM through >= 4 PM (16:00–17:00 block) with >= 8 daytime hours detected
      const isFullDayComplete =
        daytimeHours.length >= 10 ||
        (daytimeHours.length >= 8 && earliestHour !== null && earliestHour <= 7 && latestHour !== null && latestHour >= 16);
      const coverageLabel =
        earliestHour !== null && latestHour !== null
          ? `${formatHour12(earliestHour)} – ${formatHour12(Math.min(23, latestHour + 1))}`
          : 'Partial session';
      dayCoverageByDate[d] = {
        detectedHours: hours,
        daytimeHoursCount: Math.min(10, daytimeHours.length),
        earliestHour,
        latestHour,
        isFullDayComplete,
        coverageLabel,
      };
    }

    const videosByDate: Record<string, ProcessedVideoEntry[]> = {};
    for (const [d, vidMap] of Array.from(videosMapByDate.entries())) {
      videosByDate[d] = Array.from(vidMap.values()).sort(
        (a, b) => (a.hour ?? 99) - (b.hour ?? 99) || a.video.localeCompare(b.video),
      );
    }

    const responseBody = {
      success: true,
      source: 'zampen_analytics.db + Supabase Storage + sensor_logs',
      count: filtered.length,
      availableDates,
      archivedDates: Array.from(archivedSet),
      sessionTimesByDate,
      dayCoverageByDate,
      videosByDate,
      intervals: filtered,
    };

    if (isUnfiltered) {
      behaviorFullResponseCache = { ts: Date.now(), body: responseBody };
      try {
        await uploadStorageFile(
          CLOUD_BEHAVIOR_INDEX_PATH,
          Buffer.from(JSON.stringify({ generatedAt: Date.now(), body: responseBody }), 'utf-8'),
          'application/json',
        );
      } catch {
        // Non-fatal
      }
    }

    return NextResponse.json(responseBody, {
      headers: {
        'Cache-Control': forceRefresh
          ? 'no-store, no-cache, must-revalidate'
          : 'private, max-age=60, stale-while-revalidate=120',
        'X-ChickenSee-Cache': 'MISS',
      },
    });
  } catch (error: unknown) {
    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to load behavior analytics from zampen_analytics.db',
        count: 0,
        availableDates: [],
        archivedDates: Array.from(getArchivedDatesSet()),
        intervals: [],
      },
      { status: 500 },
    );
  }
}
