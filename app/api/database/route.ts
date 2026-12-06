import { NextRequest, NextResponse } from 'next/server';
import { AUTH_COOKIE_NAME, verifySessionToken } from '@/lib/auth';
import {
  downloadStorageFile,
  formatDateGroupingFromIso,
  listStorageFiles,
  listSyncedDatabases,
  SyncedFileMeta,
  uploadStorageFile,
} from '@/lib/supabase-storage';
import {
  openDatabaseFromBytes,
  getDatabaseTables,
  queryTableData,
  calculateSensorAverages,
  SensorAverages,
} from '@/lib/db-viewer';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 60;

// In-memory cache for sensor averages & full list payload so repeated loads are instant
const averagesCache = new Map<string, { averages: SensorAverages; size: number }>();
const LIST_RESPONSE_CACHE_TTL_MS = 120 * 1000; // 2 minutes
const CLOUD_INDEX_PATH = 'results/sensor_database_index.json';
const CLOUD_INDEX_MAX_AGE_MS = 30 * 60 * 1000; // 30 minutes before auto-refreshing cloud index
let listResponseCache: { ts: number; body: Record<string, unknown> } | null = null;

export interface DateGroupedSensors {
  dateKey: string;
  dateLabel: string;
  fileCount: number;
  totalReadings: number;
  files: Array<SyncedFileMeta & { averages: SensorAverages }>;
  unifiedFile?: SyncedFileMeta & { averages: SensorAverages };
  isUnified?: boolean;
}

export async function GET(req: NextRequest) {
  const token = req.cookies.get(AUTH_COOKIE_NAME)?.value;
  if (!verifySessionToken(token)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const targetFile = searchParams.get('file');
  const targetTable = searchParams.get('table');
  const forceRefresh = searchParams.get('refresh') === 'true';
  const limit = parseInt(searchParams.get('limit') || '50', 10);
  const offset = parseInt(searchParams.get('offset') || '0', 10);

  const isListOnlyRequest = !targetFile && !targetTable;
  if (forceRefresh) {
    averagesCache.clear();
    listResponseCache = null;
  }
  if (
    isListOnlyRequest &&
    !forceRefresh &&
    listResponseCache &&
    Date.now() - listResponseCache.ts < LIST_RESPONSE_CACHE_TTL_MS
  ) {
    return NextResponse.json(listResponseCache.body, {
      headers: {
        'Cache-Control': 'private, max-age=60, stale-while-revalidate=120',
        'X-ChickenSee-Cache': 'HIT',
      },
    });
  }

  // Fast path on Vercel cold start: read single ~25 KB pre-aggregated index instead of 138 Supabase calls
  if (isListOnlyRequest && !forceRefresh) {
    try {
      const idxBlob = await downloadStorageFile(CLOUD_INDEX_PATH);
      const parsed = JSON.parse(await idxBlob.text()) as {
        generatedAt?: number;
        body?: Record<string, unknown>;
      };
      if (
        parsed?.body &&
        Array.isArray(parsed.body.groupedByDate) &&
        typeof parsed.generatedAt === 'number' &&
        Date.now() - parsed.generatedAt < CLOUD_INDEX_MAX_AGE_MS
      ) {
        listResponseCache = { ts: Date.now(), body: parsed.body };
        return NextResponse.json(parsed.body, {
          headers: {
            'Cache-Control': 'private, max-age=60, stale-while-revalidate=120',
            'X-ChickenSee-Cache': 'INDEX-HIT',
          },
        });
      }
    } catch {
      // Index missing or stale — fall through and rebuild once
    }
  }

  // 1. Directory/File Filtering: Only official rec_YYYY-MM-DD_HH-MM-SS_* sensors.sqlite files
  const rawDatabases = await listSyncedDatabases();
  const databases = rawDatabases.filter(
    (d) =>
      d.pathname.toLowerCase() === 'sensors.sqlite' &&
      Boolean(d.sessionFolder && /^rec_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_\d+$/i.test(d.sessionFolder)),
  );

  if (!databases.length) {
    return NextResponse.json(
      {
        databases: [],
        groupedByDate: [],
        overview: {
          totalFiles: 0,
          totalReadings: 0,
          avgTemperature: null,
          avgHumidity: null,
          avgAmmoniaPpm: null,
          avgSoundDb: null,
        },
        currentFile: null,
        tables: [],
        selectedTable: null,
        queryResult: null,
      },
      { headers: { 'Cache-Control': 'no-store, no-cache, must-revalidate' } },
    );
  }

  // 2. Dashboard Aggregation: Prefer tiny (~0.5 KB) results/sensor_summary_<sessionFolder>.json sidecars
  // to avoid downloading 11 x 6.2 MB = 68 MB of SQLite files on cold loads (100% lossless fallback to full SQLite).
  const sensorSummaryMap = new Map<string, string>();
  try {
    const summaryFiles = await listStorageFiles('results', 'sensor_summary_');
    for (const sf of summaryFiles) {
      const base = (sf.pathname || sf.storagePath || '').split('/').pop() || '';
      if (!base.startsWith('sensor_summary_') || !base.endsWith('.json')) continue;
      const folder = base.slice('sensor_summary_'.length, -'.json'.length);
      if (folder) sensorSummaryMap.set(folder, sf.storagePath || `results/${base}`);
    }
  } catch { }

  const enrichOne = async (dbMeta: SyncedFileMeta): Promise<SyncedFileMeta & { averages: SensorAverages }> => {
    const cacheKey = `${dbMeta.storagePath}:${dbMeta.size}`;
    let avg = averagesCache.get(cacheKey)?.averages;

    if (!avg && dbMeta.sessionFolder && sensorSummaryMap.has(dbMeta.sessionFolder)) {
      try {
        const sumBlob = await downloadStorageFile(sensorSummaryMap.get(dbMeta.sessionFolder)!);
        const parsedSum = JSON.parse(await sumBlob.text()) as SensorAverages;
        if (parsedSum && typeof parsedSum.totalReadings === 'number') {
          avg = parsedSum;
          averagesCache.set(cacheKey, { averages: avg, size: dbMeta.size });
        }
      } catch {
        // Fall through to full SQLite read
      }
    }

    if (!avg) {
      try {
        const filePath = dbMeta.localPath || dbMeta.storagePath;
        const content = await downloadStorageFile(filePath);
        const db = await openDatabaseFromBytes(await content.arrayBuffer());
        avg = calculateSensorAverages(db);
        db.close();
        averagesCache.set(cacheKey, { averages: avg, size: dbMeta.size });
        // Persist tiny (~0.5 KB) sidecar once so future cold starts never re-download this 6 MB SQLite file
        if (dbMeta.sessionFolder && avg.totalReadings > 0) {
          void uploadStorageFile(
            `results/sensor_summary_${dbMeta.sessionFolder}.json`,
            Buffer.from(JSON.stringify(avg), 'utf-8'),
            'application/json',
          ).catch(() => { });
        }
      } catch {
        avg = {
          totalReadings: 0,
          avgTemperature: null,
          avgHumidity: null,
          avgAmmoniaPpm: null,
          avgSoundDb: null,
          minTemperature: null,
          maxTemperature: null,
          minHumidity: null,
          maxHumidity: null,
          minAmmoniaPpm: null,
          maxAmmoniaPpm: null,
          minSoundDb: null,
          maxSoundDb: null,
          thi: null,
          durationSeconds: null,
          frameCount: null,
          videoFile: null,
          startedAt: null,
          endedAt: null,
        };
      }
    }

    let derivedDateKey = dbMeta.dateKey;
    let derivedDateLabel = dbMeta.dateLabel;
    let derivedSessionTime = dbMeta.sessionTime;
    const folderHasDate = /\d{4}\s*[-_]\s*\d{2}\s*[-_]\s*\d{2}/.test(dbMeta.sessionFolder || '');

    // Format SQLite timestamps in PHT wall-clock time so Vercel (UTC) never shifts 7:00 AM to 11:00 PM
    const formatWallClockTime12 = (rawTs: string): string | null => {
      const m = String(rawTs || '').match(/(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2})/);
      if (m && !/[Zz]|[+-]\d{2}:?\d{2}$/.test(rawTs.trim())) {
        const h24 = Number.parseInt(m[4], 10);
        const min = m[5];
        const period = h24 >= 12 ? 'PM' : 'AM';
        const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
        return `${h12}:${min} ${period}`;
      }
      const d = new Date(rawTs);
      if (Number.isNaN(d.getTime())) return null;
      return d.toLocaleTimeString('en-US', {
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
        timeZone: 'Asia/Manila',
      });
    };

    if (avg?.startedAt) {
      const startGrouping = formatDateGroupingFromIso(avg.startedAt);
      if (!folderHasDate) {
        derivedDateKey = startGrouping.dateKey;
        derivedDateLabel = startGrouping.dateLabel;
      }
      const startTimeStr = formatWallClockTime12(avg.startedAt) || startGrouping.sessionTime;
      if (avg.endedAt) {
        const endTimeStr = formatWallClockTime12(avg.endedAt);
        derivedSessionTime =
          endTimeStr && startTimeStr !== endTimeStr
            ? `${startTimeStr} – ${endTimeStr}`
            : startTimeStr;
      } else {
        derivedSessionTime = startTimeStr;
      }
    }

    return {
      ...dbMeta,
      dateKey: derivedDateKey,
      dateLabel: derivedDateLabel,
      sessionTime: derivedSessionTime,
      averages: avg,
    };
  };

  const enrichedFiles: Array<SyncedFileMeta & { averages: SensorAverages }> = [];
  for (let i = 0; i < databases.length; i += 12) {
    const batch = databases.slice(i, i + 12);
    const batchResults = await Promise.all(batch.map(enrichOne));
    enrichedFiles.push(...batchResults);
  }

  // 3. Organize by date: Multiple sensors.sqlite files grouped under a single date
  const groupsMap = new Map<string, { dateKey: string; dateLabel: string; files: Array<SyncedFileMeta & { averages: SensorAverages }> }>();
  for (const file of enrichedFiles) {
    const key = file.dateKey || 'unknown';
    const label = file.dateLabel || 'Unspecified Date';
    if (!groupsMap.has(key)) {
      groupsMap.set(key, {
        dateKey: key,
        dateLabel: label,
        files: [],
      });
    }
    groupsMap.get(key)!.files.push(file);
  }

  const groupedByDate: DateGroupedSensors[] = Array.from(groupsMap.values()).map((g) => {
    // Sort hourly folders chronologically ascending (7:00 AM -> 5:00 PM)
    g.files.sort((a, b) => (a.sessionFolder || a.storagePath).localeCompare(b.sessionFolder || b.storagePath));
    let unifiedFile: (SyncedFileMeta & { averages: SensorAverages }) | undefined;

    // Only create a unified multi-session summary when there are genuinely 2+ distinct recording sessions on this date
    if (g.files.length > 1) {
      const template = g.files[0];
      const totalReadings = g.files.reduce((sum, f) => sum + (f.averages?.totalReadings || 0), 0);
      const validTemps = g.files.map((f) => f.averages?.avgTemperature).filter((v): v is number => v !== null && v !== undefined);
      const validHums = g.files.map((f) => f.averages?.avgHumidity).filter((v): v is number => v !== null && v !== undefined);
      const validNh3s = g.files.map((f) => f.averages?.avgAmmoniaPpm).filter((v): v is number => v !== null && v !== undefined);
      const validSnds = g.files.map((f) => f.averages?.avgSoundDb).filter((v): v is number => v !== null && v !== undefined);

      const avgTemp = validTemps.length ? validTemps.reduce((a, b) => a + b, 0) / validTemps.length : null;
      const avgHum = validHums.length ? validHums.reduce((a, b) => a + b, 0) / validHums.length : null;
      const avgNh3 = validNh3s.length ? validNh3s.reduce((a, b) => a + b, 0) / validNh3s.length : null;
      const avgSnd = validSnds.length ? validSnds.reduce((a, b) => a + b, 0) / validSnds.length : null;

      const minTemps = g.files.map((f) => f.averages?.minTemperature).filter((v): v is number => v !== null && v !== undefined);
      const maxTemps = g.files.map((f) => f.averages?.maxTemperature).filter((v): v is number => v !== null && v !== undefined);
      const minHums = g.files.map((f) => f.averages?.minHumidity).filter((v): v is number => v !== null && v !== undefined);
      const maxHums = g.files.map((f) => f.averages?.maxHumidity).filter((v): v is number => v !== null && v !== undefined);
      const minNh3s = g.files.map((f) => f.averages?.minAmmoniaPpm).filter((v): v is number => v !== null && v !== undefined);
      const maxNh3s = g.files.map((f) => f.averages?.maxAmmoniaPpm).filter((v): v is number => v !== null && v !== undefined);
      const minSnds = g.files.map((f) => f.averages?.minSoundDb).filter((v): v is number => v !== null && v !== undefined);
      const maxSnds = g.files.map((f) => f.averages?.maxSoundDb).filter((v): v is number => v !== null && v !== undefined);

      const earliestSession = g.files[0];
      const latestSession = g.files[g.files.length - 1];
      const timeRange =
        earliestSession.sessionTime && latestSession.sessionTime && earliestSession.sessionTime !== latestSession.sessionTime
          ? `${earliestSession.sessionTime} – ${latestSession.sessionTime}`
          : (latestSession.sessionTime || 'Recorded Sessions');

      const sessionFolder = `${g.files.length} Paired Recording Folders (${g.dateLabel})`;
      const sessionLabel = `rec_${g.dateKey}_unified (${g.files.length} Folders Unified)`;
      const totalDurationSeconds = g.files.reduce((sum, f) => sum + (f.averages?.durationSeconds || 0), 0);

      unifiedFile = {
        url: template.url || '',
        pathname: 'sensors.sqlite',
        storagePath: `databases/rec_${g.dateKey}_unified/sensors.sqlite`,
        size: g.files.reduce((sum, f) => sum + f.size, 0),
        uploadedAt: template.uploadedAt || new Date().toISOString(),
        sessionLabel,
        dateKey: g.dateKey,
        dateLabel: g.dateLabel,
        sessionTime: timeRange,
        sessionFolder,
        localPath: template.localPath,
        averages: {
          totalReadings,
          avgTemperature: avgTemp !== null ? Number(avgTemp.toFixed(1)) : null,
          avgHumidity: avgHum !== null ? Number(avgHum.toFixed(1)) : null,
          avgAmmoniaPpm: avgNh3 !== null ? Number(avgNh3.toFixed(5)) : null,
          avgSoundDb: avgSnd !== null ? Number(avgSnd.toFixed(1)) : null,
          minTemperature: minTemps.length ? Math.min(...minTemps) : null,
          maxTemperature: maxTemps.length ? Math.max(...maxTemps) : null,
          minHumidity: minHums.length ? Math.min(...minHums) : null,
          maxHumidity: maxHums.length ? Math.max(...maxHums) : null,
          minAmmoniaPpm: minNh3s.length ? Math.min(...minNh3s) : null,
          maxAmmoniaPpm: maxNh3s.length ? Math.max(...maxNh3s) : null,
          minSoundDb: minSnds.length ? Math.min(...minSnds) : null,
          maxSoundDb: maxSnds.length ? Math.max(...maxSnds) : null,
          thi:
            avgTemp !== null && avgHum !== null
              ? Number((avgTemp - (0.55 - 0.0055 * avgHum) * (avgTemp - 14.5)).toFixed(1))
              : null,
          durationSeconds: totalDurationSeconds > 0 ? totalDurationSeconds : null,
          frameCount: g.files.reduce((sum, f) => sum + (f.averages?.frameCount || 0), 0) || null,
          videoFile: `${g.files.length} paired videos (${timeRange})`,
          startedAt: earliestSession.averages?.startedAt || null,
          endedAt: latestSession.averages?.endedAt || null,
        },
      };
    }

    return {
      dateKey: g.dateKey,
      dateLabel: g.dateLabel,
      fileCount: g.files.length,
      totalReadings: g.files.reduce((sum, f) => sum + (f.averages?.totalReadings || 0), 0),
      files: g.files,
      unifiedFile,
      isUnified: !!unifiedFile,
    };
  });

  // Sort groups descending by dateKey
  groupedByDate.sort((a, b) => b.dateKey.localeCompare(a.dateKey));

  // Compute overall global averages across all listed files
  let sumReadings = 0;
  let weightedTemp = 0;
  let weightedHum = 0;
  let weightedNh3 = 0;
  let weightedSnd = 0;

  for (const f of enrichedFiles) {
    const count = f.averages?.totalReadings || 0;
    if (count > 0 && f.averages.avgTemperature !== null) {
      sumReadings += count;
      weightedTemp += f.averages.avgTemperature * count;
      weightedHum += (f.averages.avgHumidity || 0) * count;
      weightedNh3 += (f.averages.avgAmmoniaPpm || 0) * count;
      weightedSnd += (f.averages.avgSoundDb || 0) * count;
    }
  }

  const overview = {
    totalFiles: enrichedFiles.length,
    totalReadings: sumReadings,
    avgTemperature: sumReadings > 0 ? Number((weightedTemp / sumReadings).toFixed(1)) : null,
    avgHumidity: sumReadings > 0 ? Number((weightedHum / sumReadings).toFixed(1)) : null,
    avgAmmoniaPpm: sumReadings > 0 ? Number((weightedNh3 / sumReadings).toFixed(5)) : null,
    avgSoundDb: sumReadings > 0 ? Number((weightedSnd / sumReadings).toFixed(1)) : null,
  };

  // 4. Select active database for fallback/legacy raw query preview
  const selectedDbMeta = targetFile
    ? databases.find((d) => d.storagePath === targetFile || d.pathname === targetFile) || databases[0]
    : databases[0];

  let tables: string[] = [];
  const tableCounts: Record<string, number> = {};
  let queryResult = null;
  let recordingSummary: any = null;
  let activeTable = targetTable || null;

  // 4. Only download & query raw table rows if caller explicitly requested a file or table
  // (overview list views in Recorded Data Sensors only need groupedByDate + overview, saving 6.2 MB per poll!)
  if (targetFile || targetTable) {
    try {
      const filePath = selectedDbMeta.localPath || selectedDbMeta.storagePath;
      const content = await downloadStorageFile(filePath);
      const db = await openDatabaseFromBytes(await content.arrayBuffer());
      tables = getDatabaseTables(db);

      for (const t of tables) {
        try {
          const sanitized = t.replace(/[^a-zA-Z0-9_]/g, '');
          const cRes = db.exec(`SELECT COUNT(*) FROM "${sanitized}";`);
          tableCounts[t] = cRes.length && cRes[0].values.length ? Number(cRes[0].values[0][0]) : 0;
        } catch {
          tableCounts[t] = 0;
        }
      }

      let defaultTable = tables[0] || null;
      if (tables.includes('sensor_logs')) {
        defaultTable = 'sensor_logs';
      } else if (tables.includes('recording')) {
        defaultTable = 'recording';
      }
      activeTable = targetTable && tables.includes(targetTable) ? targetTable : defaultTable;

      if (activeTable) {
        queryResult = queryTableData(db, activeTable, limit, offset);
      }

      if (tables.includes('recording')) {
        try {
          const recRes = db.exec('SELECT video_file, started_at, ended_at, frame_count, duration_seconds FROM recording LIMIT 1;');
          if (recRes.length && recRes[0].values.length) {
            const row = recRes[0].values[0];
            recordingSummary = {
              videoFile: String(row[0] || 'video.mp4'),
              startedAt: row[1] ? String(row[1]) : null,
              endedAt: row[2] ? String(row[2]) : null,
              frameCount: typeof row[3] === 'number' ? row[3] : Number(row[3]) || null,
              durationSeconds: typeof row[4] === 'number' ? row[4] : Number(row[4]) || null,
            };
          }
        } catch {
          // ignore
        }
      }

      db.close();
    } catch (err: any) {
      console.warn('[API WARN] Could not query active table rows:', err?.message);
    }
  }

  const responseBody = {
    databases: enrichedFiles,
    groupedByDate,
    overview,
    currentFile: selectedDbMeta.storagePath,
    tables,
    tableCounts,
    selectedTable: activeTable,
    recordingSummary,
    queryResult,
    pagination: {
      limit,
      offset,
    },
  };

  if (isListOnlyRequest) {
    listResponseCache = { ts: Date.now(), body: responseBody };
    // Persist single ~25 KB index file to Supabase Storage so future cold starts load in < 1s
    try {
      await uploadStorageFile(
        CLOUD_INDEX_PATH,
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
}
