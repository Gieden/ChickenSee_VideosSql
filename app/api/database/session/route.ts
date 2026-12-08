import { NextRequest, NextResponse } from 'next/server';
import { AUTH_COOKIE_NAME, verifySessionToken } from '@/lib/auth';
import { downloadStorageFile, listSyncedDatabases } from '@/lib/supabase-storage';
import {
  openDatabaseFromBytes,
  getDatabaseTables,
  queryTableAllRows,
  queryTableData,
  calculateSensorAverages,
  queryDownsampledSensorData,
  querySensorHourOptions,
  querySensorTableData,
} from '@/lib/db-viewer';
import type { SensorAverages, SensorChartPoint, SensorHourOption, SensorTimeRange } from '@/lib/db-viewer';

const OFFICIAL_SESSION_FOLDER_RE = /rec_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_\d+/i;

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 60;

// In-memory TTL cache for inspected SQLite session payloads (especially unified full-day views)
// so re-opening or switching between Paired Recording / Sensor Telemetry tabs is instantaneous.
const SESSION_CACHE_TTL_MS = 5 * 60 * 1000;
const sessionResponseCache = new Map<string, { ts: number; body: Record<string, unknown> }>();

function getCachedSession(key: string): Record<string, unknown> | null {
  const hit = sessionResponseCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > SESSION_CACHE_TTL_MS) {
    sessionResponseCache.delete(key);
    return null;
  }
  return hit.body;
}

function setCachedSession(key: string, body: Record<string, unknown>) {
  if (sessionResponseCache.size >= 20) {
    const oldest = sessionResponseCache.keys().next().value;
    if (oldest) sessionResponseCache.delete(oldest);
  }
  sessionResponseCache.set(key, { ts: Date.now(), body });
}

/**
 * GET /api/database/session?file=<storagePath>&timeZone=<IANA zone>
 * GET /api/database/session?file=<storagePath>&hourStart=<ISO>&hourEnd=<ISO>&limit=50&offset=0
 *
 * Returns detailed inspection data for either:
 * - A unified full-day session (databases/rec_YYYY-MM-DD_unified/sensors.sqlite):
 *   aggregates ALL official paired recording folders for that day in chronological order.
 * - A single sensors.sqlite session folder.
 */
export async function GET(req: NextRequest) {
  const token = req.cookies.get(AUTH_COOKIE_NAME)?.value;
  if (!verifySessionToken(token)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const targetFile = searchParams.get('file');
  const limitParam = searchParams.get('limit');
  const offsetParam = searchParams.get('offset');
  const hourStartParam = searchParams.get('hourStart');
  const hourEndParam = searchParams.get('hourEnd');
  const timeZone = searchParams.get('timeZone') || 'UTC';
  const searchParam = searchParams.get('search') || '';

  if (!targetFile) {
    return NextResponse.json({ error: 'Missing "file" query parameter' }, { status: 400 });
  }

  const sessionCacheKey = JSON.stringify([
    targetFile,
    hourStartParam || '',
    hourEndParam || '',
    timeZone,
    limitParam || '',
    offsetParam || '',
    searchParam,
  ]);
  const cachedPayload = getCachedSession(sessionCacheKey);
  if (cachedPayload) {
    return NextResponse.json(cachedPayload, {
      headers: {
        'Cache-Control': 'private, max-age=60',
        'X-ChickenSee-Cache': 'HIT',
      },
    });
  }

  let hourRange: SensorTimeRange | undefined;
  if (hourStartParam || hourEndParam) {
    const startMs = hourStartParam ? Date.parse(hourStartParam) : NaN;
    const endMs = hourEndParam ? Date.parse(hourEndParam) : NaN;
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs - startMs !== 60 * 60 * 1000) {
      return NextResponse.json({ error: 'Hour filter must be a one-hour time range.' }, { status: 400 });
    }
    hourRange = {
      startAt: new Date(startMs).toISOString(),
      endAt: new Date(endMs).toISOString(),
    };
  }

  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date());
  } catch {
    return NextResponse.json({ error: 'Invalid time zone.' }, { status: 400 });
  }

  const databases = await listSyncedDatabases();
  const isSyntheticPath = (p?: string) => !p || p.includes('_unified');
  const realDatabases = databases.filter(
    (d) =>
      !isSyntheticPath(d.storagePath) &&
      OFFICIAL_SESSION_FOLDER_RE.test(d.sessionFolder || d.storagePath || ''),
  );

  const dateMatch = targetFile.match(/(\d{4}-\d{2}-\d{2})/);
  const isUnifiedRequest = targetFile.includes('_unified');

  // ── UNIFIED FULL-DAY SESSION: Merge ALL paired recording folders for that date ──
  if (isUnifiedRequest && dateMatch) {
    const dateKey = dateMatch[1];
    const dayDbs = realDatabases
      .filter((d) => d.dateKey === dateKey)
      .sort((a, b) => (a.sessionFolder || a.storagePath).localeCompare(b.sessionFolder || b.storagePath));

    if (dayDbs.length === 0) {
      return NextResponse.json(
        { error: `No paired recording databases found for ${dateKey}` },
        { status: 404 },
      );
    }

    try {
      const perFolderResults: Array<{
        meta: (typeof dayDbs)[number];
        averages: SensorAverages;
        chartPoints: SensorChartPoint[];
        hourOptions: SensorHourOption[];
        recordingColumns: string[];
        recordingRows: unknown[][];
        sensorColumns: string[];
        sensorRows: unknown[][];
        sensorTotalRows: number;
      }> = [];

      const pointsPerFolder = Math.max(12, Math.floor(180 / Math.max(1, dayDbs.length)));
      const limit = limitParam ? parseInt(limitParam, 10) || 50 : 300;
      const offset = offsetParam ? parseInt(offsetParam, 10) || 0 : 0;

      // Download & inspect all paired folders for this day in parallel batches of 6
      for (let i = 0; i < dayDbs.length; i += 6) {
        const batch = dayDbs.slice(i, i + 6);
        const batchOut = await Promise.all(
          batch.map(async (meta) => {
            const srcPath = meta.localPath || meta.storagePath;
            const blob = await downloadStorageFile(srcPath);
            const db = await openDatabaseFromBytes(await blob.arrayBuffer());
            try {
              const tables = getDatabaseTables(db);
              const averages = calculateSensorAverages(db, hourRange);
              const chartPoints = queryDownsampledSensorData(db, pointsPerFolder, hourRange);
              const hourOptions = querySensorHourOptions(db, timeZone);

              let recordingColumns: string[] = [];
              let recordingRows: unknown[][] = [];
              if (tables.includes('recording')) {
                const rec = queryTableAllRows(db, 'recording');
                recordingColumns = rec.columns;
                recordingRows = rec.values as unknown[][];
              }

              let sensorColumns: string[] = [];
              let sensorRows: unknown[][] = [];
              let sensorTotalRows = 0;
              if (tables.includes('sensor_logs')) {
                if (hourRange) {
                  const res = querySensorTableData(db, hourRange, limit, 0, searchParam);
                  sensorColumns = res.columns;
                  sensorRows = res.values as unknown[][];
                  sensorTotalRows = res.totalRows;
                } else {
                  const countRes = db.exec('SELECT COUNT(*) FROM "sensor_logs";');
                  sensorTotalRows = countRes.length && countRes[0].values.length ? Number(countRes[0].values[0][0]) : 0;
                  const perFolderPreview = Math.max(10, Math.ceil(300 / Math.max(1, dayDbs.length)));
                  const res = queryTableData(db, 'sensor_logs', perFolderPreview, 0);
                  sensorColumns = res.columns;
                  sensorRows = res.values as unknown[][];
                }
              }

              return {
                meta,
                averages,
                chartPoints,
                hourOptions,
                recordingColumns,
                recordingRows,
                sensorColumns,
                sensorRows,
                sensorTotalRows,
              };
            } finally {
              db.close();
            }
          }),
        );
        perFolderResults.push(...batchOut);
      }

      // 1. Merge averages across all folders for the day
      let totalReadings = 0;
      let wTemp = 0, wHum = 0, wNh3 = 0, wSnd = 0;
      let minTemp: number | null = null, maxTemp: number | null = null;
      let minHum: number | null = null, maxHum: number | null = null;
      let minNh3: number | null = null, maxNh3: number | null = null;
      let minSnd: number | null = null, maxSnd: number | null = null;
      let totalDurationS = 0;
      let totalFrames = 0;
      let firstStartedAt: string | null = null;
      let lastEndedAt: string | null = null;

      for (const r of perFolderResults) {
        const a = r.averages;
        const n = a.totalReadings || 0;
        if (n > 0) {
          totalReadings += n;
          if (a.avgTemperature !== null) wTemp += a.avgTemperature * n;
          if (a.avgHumidity !== null) wHum += a.avgHumidity * n;
          if (a.avgAmmoniaPpm !== null) wNh3 += a.avgAmmoniaPpm * n;
          if (a.avgSoundDb !== null) wSnd += a.avgSoundDb * n;
        }
        if (a.minTemperature !== null) minTemp = minTemp === null ? a.minTemperature : Math.min(minTemp, a.minTemperature);
        if (a.maxTemperature !== null) maxTemp = maxTemp === null ? a.maxTemperature : Math.max(maxTemp, a.maxTemperature);
        if (a.minHumidity !== null) minHum = minHum === null ? a.minHumidity : Math.min(minHum, a.minHumidity);
        if (a.maxHumidity !== null) maxHum = maxHum === null ? a.maxHumidity : Math.max(maxHum, a.maxHumidity);
        if (a.minAmmoniaPpm !== null) minNh3 = minNh3 === null ? a.minAmmoniaPpm : Math.min(minNh3, a.minAmmoniaPpm);
        if (a.maxAmmoniaPpm !== null) maxNh3 = maxNh3 === null ? a.maxAmmoniaPpm : Math.max(maxNh3, a.maxAmmoniaPpm);
        if (a.minSoundDb !== null) minSnd = minSnd === null ? a.minSoundDb : Math.min(minSnd, a.minSoundDb);
        if (a.maxSoundDb !== null) maxSnd = maxSnd === null ? a.maxSoundDb : Math.max(maxSnd, a.maxSoundDb);
        if (a.durationSeconds) totalDurationS += a.durationSeconds;
        if (a.frameCount) totalFrames += a.frameCount;
        if (a.startedAt && (!firstStartedAt || a.startedAt < firstStartedAt)) firstStartedAt = a.startedAt;
        if (a.endedAt && (!lastEndedAt || a.endedAt > lastEndedAt)) lastEndedAt = a.endedAt;
      }

      const avgTemp = totalReadings > 0 ? Number((wTemp / totalReadings).toFixed(1)) : null;
      const avgHum = totalReadings > 0 ? Number((wHum / totalReadings).toFixed(1)) : null;
      const avgNh3 = totalReadings > 0 ? Number((wNh3 / totalReadings).toFixed(5)) : null;
      const avgSnd = totalReadings > 0 ? Number((wSnd / totalReadings).toFixed(1)) : null;
      const thi =
        avgTemp !== null && avgHum !== null
          ? Number(((1.8 * avgTemp + 32) - (0.55 - 0.0055 * avgHum) * (1.8 * avgTemp - 26)).toFixed(1))
          : null;

      const mergedAverages: SensorAverages = {
        totalReadings,
        avgTemperature: avgTemp,
        avgHumidity: avgHum,
        avgAmmoniaPpm: avgNh3,
        avgSoundDb: avgSnd,
        minTemperature: minTemp,
        maxTemperature: maxTemp,
        minHumidity: minHum,
        maxHumidity: maxHum,
        minAmmoniaPpm: minNh3,
        maxAmmoniaPpm: maxNh3,
        minSoundDb: minSnd,
        maxSoundDb: maxSnd,
        thi,
        durationSeconds: totalDurationS > 0 ? Math.round(totalDurationS) : null,
        frameCount: totalFrames > 0 ? totalFrames : null,
        videoFile: `${dayDbs.length} paired recordings`,
        startedAt: firstStartedAt,
        endedAt: lastEndedAt,
      };

      // 2. Merge chartPoints chronologically
      const mergedChartPoints: SensorChartPoint[] = [];
      let ptIdx = 0;
      for (const r of perFolderResults) {
        for (const pt of r.chartPoints) {
          mergedChartPoints.push({ ...pt, index: ptIdx++ });
        }
      }

      // 3. Merge hourOptions deduplicated by startAt
      const hourOptMap = new Map<string, SensorHourOption>();
      for (const r of perFolderResults) {
        for (const opt of r.hourOptions) {
          const prev = hourOptMap.get(opt.startAt);
          if (!prev) {
            hourOptMap.set(opt.startAt, { ...opt });
          } else {
            prev.totalReadings += opt.totalReadings;
          }
        }
      }
      const mergedHourOptions = Array.from(hourOptMap.values()).sort((a, b) => a.startAt.localeCompare(b.startAt));

      // 4. Merge recording (Paired Recording) rows across all folders (1 row per folder!)
      const recCols = perFolderResults.find((r) => r.recordingColumns.length > 0)?.recordingColumns || [];
      const mergedRecordingRows: unknown[][] = [];
      for (const r of perFolderResults) {
        for (const row of r.recordingRows) {
          mergedRecordingRows.push(row);
        }
      }

      // 5. Merge sensor_logs preview/filtered rows and sum totalRows
      const sensorCols = perFolderResults.find((r) => r.sensorColumns.length > 0)?.sensorColumns || [];
      const allSensorRows: unknown[][] = [];
      let totalSensorRows = 0;
      for (const r of perFolderResults) {
        totalSensorRows += r.sensorTotalRows;
        allSensorRows.push(...r.sensorRows);
      }
      const slicedSensorRows = limitParam ? allSensorRows.slice(offset, offset + limit) : allSensorRows.slice(0, 300);

      const tableData: Record<string, { columns: string[]; values: unknown[][]; totalRows: number }> = {};
      if (recCols.length > 0) {
        tableData['recording'] = {
          columns: recCols,
          values: mergedRecordingRows,
          totalRows: mergedRecordingRows.length,
        };
      }
      if (sensorCols.length > 0) {
        tableData['sensor_logs'] = {
          columns: sensorCols,
          values: slicedSensorRows,
          totalRows: totalSensorRows,
        };
      }

      const totalSize = dayDbs.reduce((s, d) => s + (d.size || 0), 0);
      const latestMeta = dayDbs[dayDbs.length - 1];

      const responsePayload = {
        file: targetFile,
        sessionLabel: `rec_${dateKey}_unified`,
        sessionFolder: `${dayDbs.length} Paired Recording Folders (${latestMeta.dateLabel || dateKey})`,
        sessionTime: '7:00 AM – 5:00 PM',
        dateKey,
        dateLabel: latestMeta.dateLabel || dateKey,
        size: totalSize,
        averages: mergedAverages,
        chartPoints: mergedChartPoints,
        hourOptions: mergedHourOptions,
        tables: tableData,
      };
      setCachedSession(sessionCacheKey, responsePayload);

      return NextResponse.json(responsePayload, {
        headers: {
          'Cache-Control': 'private, max-age=60',
          'X-ChickenSee-Cache': 'MISS',
        },
      });
    } catch (error: any) {
      console.error('Error loading unified full-day session database:', error);
      return NextResponse.json(
        { error: 'Failed to load full-day session data', details: error.message },
        { status: 500 },
      );
    }
  }

  // ── SINGLE HOURLY SESSION FOLDER ──
  let selectedDbMeta = databases.find(
    (d) => d.storagePath === targetFile || d.pathname === targetFile || d.localPath === targetFile,
  );
  if (!selectedDbMeta) {
    selectedDbMeta = {
      url: '',
      pathname: 'sensors.sqlite',
      storagePath: targetFile,
      size: 0,
      uploadedAt: new Date().toISOString(),
      dateKey: dateMatch ? dateMatch[1] : undefined,
    };
  }

  try {
    const srcPath = selectedDbMeta.localPath || selectedDbMeta.storagePath;
    const content = await downloadStorageFile(srcPath);
    const db = await openDatabaseFromBytes(await content.arrayBuffer());
    const tables = getDatabaseTables(db);

    const averages = calculateSensorAverages(db, hourRange);
    const chartPoints = queryDownsampledSensorData(db, 150, hourRange);
    const hourOptions = querySensorHourOptions(db, timeZone);

    const tableData: Record<string, { columns: string[]; values: unknown[][]; totalRows: number }> = {};
    for (const t of tables) {
      if (hourRange && t === 'sensor_logs') {
        const limit = parseInt(limitParam || '50', 10) || 50;
        const offset = parseInt(offsetParam || '0', 10) || 0;
        const result = querySensorTableData(db, hourRange, limit, offset, searchParam);
        tableData[t] = {
          columns: result.columns,
          values: result.values as unknown[][],
          totalRows: result.totalRows,
        };
      } else if (limitParam) {
        const limit = parseInt(limitParam, 10) || 50;
        const offset = parseInt(offsetParam || '0', 10) || 0;
        const result = queryTableData(db, t, limit, offset);
        tableData[t] = {
          columns: result.columns,
          values: result.values as unknown[][],
          totalRows: result.totalRows,
        };
      } else {
        const countRes = db.exec(`SELECT COUNT(*) FROM "${t.replace(/[^a-zA-Z0-9_]/g, '')}";`);
        const totalRows = countRes.length && countRes[0].values.length ? Number(countRes[0].values[0][0]) : 0;
        const maxFetch = 300;
        const result = totalRows > maxFetch
          ? queryTableData(db, t, maxFetch, 0)
          : queryTableAllRows(db, t);
        tableData[t] = {
          columns: result.columns,
          values: result.values as unknown[][],
          totalRows,
        };
      }
    }

    db.close();

    const singlePayload = {
      file: selectedDbMeta.storagePath,
      sessionLabel: selectedDbMeta.sessionLabel || null,
      sessionFolder: selectedDbMeta.sessionFolder || null,
      sessionTime: selectedDbMeta.sessionTime || null,
      dateKey: selectedDbMeta.dateKey || null,
      dateLabel: selectedDbMeta.dateLabel || null,
      size: selectedDbMeta.size || 0,
      averages,
      chartPoints,
      hourOptions,
      tables: tableData,
    };
    setCachedSession(sessionCacheKey, singlePayload);

    return NextResponse.json(singlePayload, {
      headers: {
        'Cache-Control': 'private, max-age=60',
        'X-ChickenSee-Cache': 'MISS',
      },
    });
  } catch (error: any) {
    console.error('Error loading full session database:', error);
    return NextResponse.json(
      { error: 'Failed to load session data', details: error.message },
      { status: 500 },
    );
  }
}
