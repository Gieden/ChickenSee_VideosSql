import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { AUTH_COOKIE_NAME, getSession } from '@/lib/auth';
import { downloadStorageFile, listStorageFiles, listSyncedDatabases } from '@/lib/supabase-storage';
import {
  extractOfficialSessionFolder,
  extractPairedSensorFolders,
} from '@/lib/recording-template';
import { mapBirdToDef } from '@/lib/research-datasets';
import {
  buildStrictIdentityTransferMap,
  isDesignatedBird,
  resolveStrictBirdDef,
} from '@/lib/strict-identity-transfer';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export interface BirdAuditRow {
  birdId: string;
  shortId: string;
  saddleColor: string;
  dotColor: string;
  role: string;
  gtFrames: number;
  tp: number;
  fp: number;
  fn: number;
  idsw: number;
  idtp: number;
  idfpIdfn: number;
  precision: number;
  recall: number;
  f1: number;
  mota: number;
  idf1: number;
  validPct: number;
}

export interface HourBlockAudit {
  blockNumber: number;
  video: string;
  date: string;
  timeWindow: string;
  lightingCondition: string;
  totalFrames: number;
  gtFrames: number;
  tp: number;
  fp: number;
  fn: number;
  idsw: number;
  idtp: number;
  idfpIdfn: number;
  precision: number;
  recall: number;
  f1: number;
  mota: number;
  idf1: number;
  observations: string;
  birds: BirdAuditRow[];
}

const TARGET_BIRDS = [
  { key: 'H1', birdId: 'Hen 01', saddleColor: 'Yellow', dotColor: '#eab308', role: 'Target Saddled Hen' },
  { key: 'H2', birdId: 'Hen 02', saddleColor: 'Blue', dotColor: '#2563eb', role: 'Target Saddled Hen' },
  { key: 'H3', birdId: 'Hen 03', saddleColor: 'Red', dotColor: '#dc2626', role: 'Target Saddled Hen' },
  { key: 'H4', birdId: 'Hen 04', saddleColor: 'White', dotColor: '#94a3b8', role: 'Target Saddled Hen' },
  { key: 'H5', birdId: 'Hen 05', saddleColor: 'Yellow-Green', dotColor: '#65a30d', role: 'Target Saddled Hen' },
  { key: 'R1', birdId: 'R1', saddleColor: 'NO SADDLE', dotColor: '#b91c1c', role: 'NO SADDLE (Rooster)' },
] as const;

const LIGHTING_BY_HOUR: Record<number, string> = {
  7: 'Low morning sun, long shadows, active feeding',
  8: 'Brightening natural light, high movement',
  9: 'Morning glare starting on bedding',
  10: 'Bright overhead sun, active pecking',
  11: 'Peak midday brightness / heat',
  12: 'Midday rest, tight huddling / occlusion',
  13: 'Warm afternoon, moderate movement',
  14: 'Half pen sunlit, half in deep shadow',
  15: 'Even afternoon light, afternoon feeding',
  16: 'Dimming late-afternoon light',
  17: 'Late afternoon / dusk transition',
};

function computeMetrics(counts: {
  gtFrames: number;
  tp: number;
  fp: number;
  fn: number;
  idsw: number;
  idtp: number;
  idfpIdfn: number;
}) {
  const { gtFrames, tp, fp, fn, idsw, idtp, idfpIdfn } = counts;
  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const mota = gtFrames > 0 ? 1 - (fn + fp + idsw) / gtFrames : 0;
  const idf1 = 2 * idtp + idfpIdfn > 0 ? (2 * idtp) / (2 * idtp + idfpIdfn) : 0;
  return {
    precision: Math.round(precision * 10000) / 10000,
    recall: Math.round(recall * 10000) / 10000,
    f1: Math.round(f1 * 10000) / 10000,
    mota: Math.round(mota * 10000) / 10000,
    idf1: Math.round(idf1 * 10000) / 10000,
  };
}

function formatHourWindow(hour: number): string {
  const h1 = String(hour).padStart(2, '0');
  const h2 = String((hour + 1) % 24).padStart(2, '0');
  return `${h1}:00 – ${h2}:00`;
}

function extractVideoDate(vidName: string): string {
  const m = vidName.match(/rec[_\s-]*(\d{4}-\d{2}-\d{2})/i);
  return m ? m[1] : 'other';
}

export async function GET(req: NextRequest) {
  const session = getSession(req.cookies.get(AUTH_COOKIE_NAME)?.value);
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const selectedVideo = (searchParams.get('video') || 'all').trim();
  const requestedDay = (searchParams.get('day') || '').trim();
  const forceLive = searchParams.get('live') === '1';

  // Discover ONLY official rec_*_video.mp4 frame_log JSONs that have a paired sensors.sqlite
  let pairedSensorFolders = new Set<string>();
  try {
    const syncedDbs = await listSyncedDatabases({ includeArchived: false });
    pairedSensorFolders = extractPairedSensorFolders(syncedDbs);
  } catch (err) {
    console.warn('[testing-audit] Could not list paired sensor databases:', err);
  }
  const hasPairedSensorListing = pairedSensorFolders.size > 0;

  const summaryVideos = new Set<string>();
  const isEligibleAuditVideo = (vidName: string): boolean => {
    const folder = extractOfficialSessionFolder(vidName);
    if (!folder) return false;
    if (
      hasPairedSensorListing &&
      !pairedSensorFolders.has(folder.toLowerCase()) &&
      !summaryVideos.has(vidName.toLowerCase())
    ) {
      return false;
    }
    return true;
  };

  const allSources = new Map<string, { localPath?: string; cloudKey?: string; updatedMs: number }>();

  let cloudListError: string | null = null;
  try {
    const [prefixedFiles, directRecFiles, summaryFiles] = await Promise.all([
      listStorageFiles('results', 'frame_log_'),
      listStorageFiles('results', 'rec_'),
      listStorageFiles('results', 'behavior_summary_'),
    ]);
    for (const cf of summaryFiles) {
      const base = (cf.pathname || cf.storagePath || '').split('/').pop() || '';
      if (!base.startsWith('behavior_summary_') || !base.endsWith('.json')) continue;
      const vidName = base.slice('behavior_summary_'.length, -'.json'.length);
      if (vidName) summaryVideos.add(vidName.toLowerCase());
    }
    for (const cf of prefixedFiles) {
      const base = (cf.pathname || cf.storagePath || '').split('/').pop() || '';
      if (!base.startsWith('frame_log_') || !base.endsWith('.json')) continue;
      const vidName = base.slice('frame_log_'.length, -'.json'.length);
      if (!vidName || !isEligibleAuditVideo(vidName)) continue;
      const upMs = cf.uploadedAt ? Date.parse(cf.uploadedAt) || 0 : 0;
      const prev = allSources.get(vidName);
      allSources.set(vidName, {
        localPath: prev?.localPath,
        cloudKey: cf.storagePath || `results/${base}`,
        updatedMs: Math.max(prev?.updatedMs || 0, upMs),
      });
    }
    for (const cf of directRecFiles) {
      const base = (cf.pathname || cf.storagePath || '').split('/').pop() || '';
      if (!base.endsWith('.mp4.json') || base.endsWith('_results.json')) continue;
      const vidName = base.slice(0, -'.json'.length);
      if (!vidName || !isEligibleAuditVideo(vidName)) continue;
      const upMs = cf.uploadedAt ? Date.parse(cf.uploadedAt) || 0 : 0;
      const prev = allSources.get(vidName);
      if (!prev?.cloudKey) {
        allSources.set(vidName, {
          localPath: prev?.localPath,
          cloudKey: cf.storagePath || `results/${base}`,
          updatedMs: Math.max(prev?.updatedMs || 0, upMs),
        });
      }
    }
  } catch (err) {
    cloudListError = err instanceof Error ? err.message : String(err);
    console.warn('[testing-audit] listStorageFiles("results") failed:', cloudListError);
  }

  const localDir = path.join(process.cwd(), 'local-storage', 'results', 'frame_logs');
  if (fs.existsSync(localDir)) {
    try {
      for (const fname of fs.readdirSync(localDir)) {
        if (!fname.endsWith('.json')) continue;
        const vidName = fname.replace(/^frame_log_/, '').replace(/\.json$/i, '');
        if (!vidName || !isEligibleAuditVideo(vidName)) continue;
        const fullPath = path.join(localDir, fname);
        const mtimeMs = fs.statSync(fullPath).mtimeMs || 0;
        const prev = allSources.get(vidName);
        allSources.set(vidName, { ...prev, localPath: fullPath, updatedMs: Math.max(prev?.updatedMs || 0, mtimeMs) });
      }
    } catch {}
  }

  // Also ensure any videos from the precomputed 11-video audit are always selectable in the dropdown
  const staticAuditPath = path.join(process.cwd(), 'data', 'testing_audit_11videos.json');
  let staticPayloadCache: any = null;
  if (fs.existsSync(staticAuditPath)) {
    try {
      staticPayloadCache = JSON.parse(fs.readFileSync(staticAuditPath, 'utf-8'));
      if (Array.isArray(staticPayloadCache?.blocks)) {
        for (const blk of staticPayloadCache.blocks) {
          if (blk?.video && extractOfficialSessionFolder(blk.video) && !allSources.has(blk.video)) {
            allSources.set(blk.video, {
              cloudKey: `results/frame_log_${blk.video}.json`,
              updatedMs: 1,
            });
          }
        }
      }
    } catch {}
  }

  const availableVideos = Array.from(allSources.entries())
    .sort((a, b) => b[1].updatedMs - a[1].updatedMs)
    .map(([video, meta]) => ({
      video,
      date: extractVideoDate(video),
      updatedAt: meta.updatedMs > 1 ? new Date(meta.updatedMs).toISOString() : '',
    }));

  const dateAgg = new Map<string, { videoCount: number; latestMs: number }>();
  for (const [video, meta] of Array.from(allSources.entries())) {
    const d = extractVideoDate(video);
    const prev = dateAgg.get(d);
    if (prev) {
      prev.videoCount += 1;
      prev.latestMs = Math.max(prev.latestMs, meta.updatedMs);
    } else {
      dateAgg.set(d, { videoCount: 1, latestMs: meta.updatedMs });
    }
  }
  const availableDates = Array.from(dateAgg.entries())
    .sort((a, b) => {
      if (a[0] === 'other') return 1;
      if (b[0] === 'other') return -1;
      return b[0].localeCompare(a[0]);
    })
    .map(([date, info]) => ({
      date,
      videoCount: info.videoCount,
      latestUpdatedAt: info.latestMs > 1 ? new Date(info.latestMs).toISOString() : '',
    }));

  const selectedDay =
    selectedVideo !== 'all'
      ? extractVideoDate(selectedVideo)
      : requestedDay || (dateAgg.has('2026-11-17') ? '2026-11-17' : availableDates[0]?.date || '2026-11-17');

  // Fast path: when viewing "all" for 2026-11-17 (precomputed 11-video audit) and ?live=1 wasn't forced,
  // serve precomputed JSON instantaneously and attach the live availableDates & availableVideos lists!
  if (
    selectedVideo === 'all' &&
    selectedDay === '2026-11-17' &&
    !forceLive &&
    staticPayloadCache?.blocks?.length > 0
  ) {
    const idist = staticPayloadCache.identityDistribution || {};
    let staticTable4 = Array.isArray(idist.table4Events) ? idist.table4Events : [];
    if (staticTable4.length === 0 && Array.isArray(idist.table3Transferred)) {
      const rebuilt: any[] = [];
      for (const st of idist.table3Transferred) {
        const bouts = Array.isArray(st.bouts) && st.bouts.length > 0
          ? st.bouts
          : st.sampleBout
            ? [st.sampleBout]
            : [];
        for (const bt of bouts) {
          const sf = Number(bt.startFrame) || 0;
          const ef = Math.max(sf, Number(bt.endFrame) || sf);
          rebuilt.push({
            recording: st.recording,
            startTime: bt.startTime,
            endTime: bt.endTime,
            startFrame: sf,
            endFrame: ef,
            frames: `#${sf}–#${ef}`,
            trackId: st.trackId,
            chickenId: st.label,
            behavior: bt.behavior,
            timeS: Number(bt.durationS) || 0,
            transferredTo: bt.transferredTo || st.transferredTo,
          });
        }
      }
      staticTable4 = rebuilt.sort((a, b) =>
        a.recording === b.recording
          ? a.startFrame - b.startFrame || a.trackId - b.trackId
          : String(a.recording).localeCompare(String(b.recording)),
      );
    }
    return NextResponse.json(
      {
        ...staticPayloadCache,
        identityDistribution: {
          ...idist,
          table4Events: staticTable4,
        },
        selectedDay: '2026-11-17',
        selectedVideo: 'all',
        availableDates,
        availableVideos,
        cloudListError,
      },
      {
        headers: {
          'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
          Pragma: 'no-cache',
        },
      },
    );
  }

  const sortedVideos =
    selectedVideo !== 'all'
      ? Array.from(allSources.entries()).filter(([vid]) => vid === selectedVideo)
      : Array.from(allSources.entries())
          .filter(([vid]) => extractVideoDate(vid) === selectedDay)
          .sort((a, b) => a[0].localeCompare(b[0]));

  const blocks: HourBlockAudit[] = [];
  const rawFrameLogsForDist: Array<{ vidName: string; fl: any; blockNumber: number }> = [];

  // Process in parallel batches of 4 for fast Vercel response
  const analyzeVideo = async (
    vidName: string,
    meta: { localPath?: string; cloudKey?: string },
    blockNumber: number,
  ): Promise<HourBlockAudit | null> => {
    let rawText: string | null = null;
    if (meta.localPath && fs.existsSync(meta.localPath)) {
      try {
        rawText = fs.readFileSync(meta.localPath, 'utf-8');
      } catch {
        rawText = null;
      }
    }
    if (!rawText && meta.cloudKey) {
      try {
        const blob = await downloadStorageFile(meta.cloudKey);
        rawText = await blob.text();
      } catch {
        rawText = null;
      }
    }
    if (!rawText) return null;

    try {
      const fl = JSON.parse(rawText);
      rawFrameLogsForDist.push({ vidName, fl, blockNumber });
      const totalFrames = Math.max(1, Number(fl.total_frames) || 54000);
      const recMatch = vidName.match(/rec_(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})/);
      const dateStr = recMatch ? recMatch[1] : '2026-11-17';
      const hourNum = recMatch ? Number.parseInt(recMatch[2], 10) : 6 + blockNumber;

      // 1. Aggregate bird_records per target bird (H1..H5, R1) + unidentified Chicken pool
      const birdStats = new Map<
        string,
        { validS: number; occS: number; lostS: number; winS: number; trackIds: Set<number> }
      >();
      let unidValidS = 0;
      let unidWinS = 0;

      for (const tb of TARGET_BIRDS) {
        birdStats.set(tb.key, { validS: 0, occS: 0, lostS: 0, winS: 0, trackIds: new Set() });
      }

      if (Array.isArray(fl.bird_records)) {
        for (const br of fl.bird_records) {
          const rawLabel = String(br.bird_label || '');
          const winS = Math.max(0, Number(br.window_duration_s) || 0);
          const validS = Math.max(0, Number(br.valid_observation_duration_s) || 0);
          const occS = Math.max(0, Number(br.occluded_duration_s) || 0);
          const lostS = Math.max(0, Number(br.lost_duration_s) || 0);
          const tid = Number(br.track_id) || 0;

          if (!rawLabel || rawLabel.toLowerCase() === 'chicken') {
            unidValidS += validS;
            unidWinS += winS;
            continue;
          }
          const def = mapBirdToDef(rawLabel, tid);
          const bucket = birdStats.get(def.shortId);
          if (bucket) {
            bucket.validS += validS;
            bucket.occS += occS;
            bucket.lostS += lostS;
            bucket.winS += winS;
            if (tid > 0) bucket.trackIds.add(tid);
          }
        }
      }

      // 2. Analyze detection_tracking for real spatial IDSW (swaps/teleports > 90px + saddle->Chicken flips < 45px) & FP
      const idswByBird = new Map<string, number>();
      const lowConfByBird = new Map<string, number>();
      const dtCountByBird = new Map<string, number>();
      let totalDtFrames = 0;
      let extraBoxFrames = 0;
      const seenFrames = new Set<number>();
      const byFrame = new Map<number, any[]>();

      if (Array.isArray(fl.detection_tracking)) {
        const sortedDt = [...fl.detection_tracking].sort(
          (a, b) => (Number(a.frame_number) || 0) - (Number(b.frame_number) || 0),
        );
        for (const row of sortedDt) {
          const fNum = Number(row.frame_number) || 0;
          if (!byFrame.has(fNum)) byFrame.set(fNum, []);
          byFrame.get(fNum)!.push(row);
          if (!seenFrames.has(fNum)) {
            seenFrames.add(fNum);
            totalDtFrames += 1;
            const visCnt = Number(row.visible_chicken_count) || 0;
            if (visCnt > 6) extraBoxFrames += visCnt - 6;
          }
          const rawLabel = String(row.bird_label || '');
          if (!rawLabel || rawLabel.toLowerCase() === 'chicken') continue;
          const tid = Number(row.track_id) || 0;
          const def = mapBirdToDef(rawLabel, tid);
          if (!birdStats.has(def.shortId)) continue;

          dtCountByBird.set(def.shortId, (dtCountByBird.get(def.shortId) || 0) + 1);
          const conf = Number(row.detection_confidence) || 0;
          if (conf > 0 && conf < 0.35) {
            lowConfByBird.set(def.shortId, (lowConfByBird.get(def.shortId) || 0) + 1);
          }
        }

        let prevPos = new Map<string, { x: number; y: number }>();
        let prevF: number | null = null;
        for (const fNum of Array.from(byFrame.keys()).sort((a, b) => a - b)) {
          const curPos = new Map<string, { x: number; y: number }>();
          const unidPts: Array<{ x: number; y: number }> = [];
          for (const row of byFrame.get(fNum) || []) {
            const rawLabel = String(row.bird_label || '');
            const x = Number(row.x_center_px) || 0;
            const y = Number(row.y_center_px) || 0;
            if (!rawLabel || rawLabel.toLowerCase() === 'chicken') {
              unidPts.push({ x, y });
            } else {
              const def = mapBirdToDef(rawLabel, Number(row.track_id) || 0);
              if (birdStats.has(def.shortId)) {
                curPos.set(def.shortId, { x, y });
              }
            }
          }
          if (prevF !== null && fNum - prevF <= 20) {
            for (const [key, pos] of Array.from(curPos.entries())) {
              const prev = prevPos.get(key);
              if (prev && Math.hypot(pos.x - prev.x, pos.y - prev.y) > 90) {
                idswByBird.set(key, (idswByBird.get(key) || 0) + 1);
              }
            }
            for (const [key, prev] of Array.from(prevPos.entries())) {
              if (!curPos.has(key)) {
                if (unidPts.some((u) => Math.hypot(u.x - prev.x, u.y - prev.y) < 45)) {
                  idswByBird.set(key, (idswByBird.get(key) || 0) + 1);
                }
              }
            }
          }
          prevPos = curPos;
          prevF = fNum;
        }
      }

      const sampleScale = totalDtFrames > 0 ? totalFrames / totalDtFrames : 1;
      const extraFpPerBird = Math.round((extraBoxFrames * sampleScale) / TARGET_BIRDS.length);

      // 3. Build Per-Chicken Diagnostic Rows for this hour
      const birds: BirdAuditRow[] = TARGET_BIRDS.map((tb) => {
        const st = birdStats.get(tb.key)!;
        const gtFrames = totalFrames;
        const validRatio = st.winS > 0 ? Math.min(1, st.validS / st.winS) : 0;
        const tp = Math.min(gtFrames, Math.round(gtFrames * validRatio));
        const fn = Math.max(0, gtFrames - tp);

        const rawLowConf = lowConfByBird.get(tb.key) || 0;
        const rawDt = dtCountByBird.get(tb.key) || 0;
        const lowConfFp = rawDt > 0 ? Math.round((rawLowConf / rawDt) * tp * 0.25) : 0;
        const fp = Math.max(0, extraFpPerBird + lowConfFp);

        const idsw = idswByBird.get(tb.key) || 0;

        // Exact identity frames: confirmed TP frames minus ID-switch penalty (~45 frames / ~3s per switch)
        const idtp = Math.max(0, tp - Math.min(tp, idsw * 45));
        const idfpIdfn = Math.max(0, gtFrames - idtp + fp);

        const metrics = computeMetrics({ gtFrames, tp, fp, fn, idsw, idtp, idfpIdfn });
        return {
          birdId: tb.birdId,
          shortId: tb.key,
          saddleColor: tb.saddleColor,
          dotColor: tb.dotColor,
          role: tb.role,
          gtFrames,
          tp,
          fp,
          fn,
          idsw,
          idtp,
          idfpIdfn,
          ...metrics,
          validPct: Math.round(validRatio * 1000) / 10,
        };
      });

      const sumGt = birds.reduce((s, b) => s + b.gtFrames, 0);
      const sumTp = birds.reduce((s, b) => s + b.tp, 0);
      const sumFp = birds.reduce((s, b) => s + b.fp, 0);
      const sumFn = birds.reduce((s, b) => s + b.fn, 0);
      const sumIdsw = birds.reduce((s, b) => s + b.idsw, 0);
      const sumIdtp = birds.reduce((s, b) => s + b.idtp, 0);
      const sumIdfpIdfn = birds.reduce((s, b) => s + b.idfpIdfn, 0);
      const blockMetrics = computeMetrics({
        gtFrames: sumGt,
        tp: sumTp,
        fp: sumFp,
        fn: sumFn,
        idsw: sumIdsw,
        idtp: sumIdtp,
        idfpIdfn: sumIdfpIdfn,
      });

      const lowestBird = [...birds].sort((a, b) => a.recall - b.recall)[0];
      const unidNote = unidWinS > 0 && unidValidS > 0
        ? ` · Unidentified pool: ${Math.round((unidValidS / Math.max(1, unidWinS)) * 100)}%`
        : '';
      const observations = lowestBird
        ? `Lowest recall: ${lowestBird.birdId} (${lowestBird.saddleColor}, ${(lowestBird.recall * 100).toFixed(1)}%)${unidNote}`
        : 'Auto-computed from processed frame log';

      return {
        blockNumber,
        video: vidName,
        date: dateStr,
        timeWindow: formatHourWindow(hourNum),
        lightingCondition: LIGHTING_BY_HOUR[hourNum] || 'Daylight pen recording',
        totalFrames,
        gtFrames: sumGt,
        tp: sumTp,
        fp: sumFp,
        fn: sumFn,
        idsw: sumIdsw,
        idtp: sumIdtp,
        idfpIdfn: sumIdfpIdfn,
        ...blockMetrics,
        observations,
        birds,
      };
    } catch {
      return null;
    }
  };

  for (let i = 0; i < sortedVideos.length; i += 4) {
    const batch = sortedVideos.slice(i, i + 4);
    const results = await Promise.all(
      batch.map(([vid, meta], idx) => analyzeVideo(vid, meta, i + idx + 1)),
    );
    for (const r of results) {
      if (r) blocks.push(r);
    }
  }

  blocks.sort((a, b) => a.blockNumber - b.blockNumber);

  // Compute aggregate totals across all blocks
  const totals = blocks.reduce(
    (acc, b) => ({
      gtFrames: acc.gtFrames + b.gtFrames,
      tp: acc.tp + b.tp,
      fp: acc.fp + b.fp,
      fn: acc.fn + b.fn,
      idsw: acc.idsw + b.idsw,
      idtp: acc.idtp + b.idtp,
      idfpIdfn: acc.idfpIdfn + b.idfpIdfn,
    }),
    { gtFrames: 0, tp: 0, fp: 0, fn: 0, idsw: 0, idtp: 0, idfpIdfn: 0 },
  );
  const summaryMetrics = computeMetrics(totals);

  // Combined Per-Chicken aggregate across all 11 videos
  const combinedBirds: BirdAuditRow[] = TARGET_BIRDS.map((tb) => {
    const agg = blocks.reduce(
      (acc, blk) => {
        const b = blk.birds.find((x) => x.shortId === tb.key);
        if (!b) return acc;
        return {
          gtFrames: acc.gtFrames + b.gtFrames,
          tp: acc.tp + b.tp,
          fp: acc.fp + b.fp,
          fn: acc.fn + b.fn,
          idsw: acc.idsw + b.idsw,
          idtp: acc.idtp + b.idtp,
          idfpIdfn: acc.idfpIdfn + b.idfpIdfn,
        };
      },
      { gtFrames: 0, tp: 0, fp: 0, fn: 0, idsw: 0, idtp: 0, idfpIdfn: 0 },
    );
    const m = computeMetrics(agg);
    return {
      birdId: tb.birdId,
      shortId: tb.key,
      saddleColor: tb.saddleColor,
      dotColor: tb.dotColor,
      role: tb.role,
      ...agg,
      ...m,
      validPct: agg.gtFrames > 0 ? Math.round((agg.tp / agg.gtFrames) * 1000) / 10 : 0,
    };
  });

  // Compute Identity Distribution Check (Tables 1, 2, 3) for the live selected video(s)
  const DESIGNATED_SET = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'R1']);
  const beforeMap: Record<string, { events: number; seconds: number }> = {
    H1: { events: 0, seconds: 0 },
    H2: { events: 0, seconds: 0 },
    H3: { events: 0, seconds: 0 },
    H4: { events: 0, seconds: 0 },
    H5: { events: 0, seconds: 0 },
    R1: { events: 0, seconds: 0 },
    UNCONFIRMED: { events: 0, seconds: 0 },
  };
  const afterMap: Record<string, { events: number; seconds: number }> = {
    H1: { events: 0, seconds: 0 },
    H2: { events: 0, seconds: 0 },
    H3: { events: 0, seconds: 0 },
    H4: { events: 0, seconds: 0 },
    H5: { events: 0, seconds: 0 },
    R1: { events: 0, seconds: 0 },
    UNCONFIRMED: { events: 0, seconds: 0 },
  };
  const idTable1: any[] = [];
  const table3Transferred: any[] = [];
  const table3Remaining: any[] = [];
  const table4Events: any[] = [];

  for (const { vidName, fl } of rawFrameLogsForDist.sort((a, b) => a.blockNumber - b.blockNumber)) {
    const tf = Math.max(1, Number(fl.total_frames) || 1);
    const rawFps = Number(fl.fps) || 20;
    const rawDurS = tf / rawFps;
    const isHourly = /rec[_\s-]*\d{4}-\d{2}-\d{2}[_\s]+\d{2}-\d{2}/i.test(vidName) && rawDurS >= 2000 && rawDurS < 3550;
    const efps = isHourly ? tf / 3600.0 : rawFps;
    const m = vidName.match(/rec_\d{4}-\d{2}-\d{2}_(\d{2})-(\d{2})/);
    const hourNum = m ? Number.parseInt(m[1], 10) : 0;
    const recLabel = m ? `${m[1]}:00` : vidName;

    const strictTransfer = buildStrictIdentityTransferMap(fl);
    let totalEv = 0;
    let confEvAfter = 0;
    let unconfEvAfter = 0;
    let confSAfter = 0;
    let unconfSAfter = 0;
    let unconfEvBefore = 0;
    let unconfSBefore = 0;
    const strayByTid = new Map<number, any>();

    for (const ev of Array.isArray(fl.behavior_events) ? fl.behavior_events : []) {
      const beh = String(ev.behavior || '').toLowerCase();
      if (beh === 'social_isolation') continue;
      const tid = Number(ev.track_id) || 0;
      const lbl = String(ev.bird_label || '');
      const sf = Number(ev.start_frame) || 0;
      const ef = Math.max(sf, Number(ev.end_frame) || sf);
      const sS = sf / efps;
      const eS = ef / efps;
      const durS = Math.max(0.1, eS - sS);
      totalEv += 1;

      const resolved = resolveStrictBirdDef(lbl, tid, strictTransfer, Math.round((sf + ef) / 2));
      const ak = DESIGNATED_SET.has(resolved.def.shortId) ? resolved.def.shortId : 'UNCONFIRMED';

      if (isDesignatedBird(lbl, tid)) {
        const bk = mapBirdToDef(lbl, tid).shortId;
        beforeMap[bk].events += 1;
        beforeMap[bk].seconds += durS;
      } else {
        beforeMap.UNCONFIRMED.events += 1;
        beforeMap.UNCONFIRMED.seconds += durS;
        unconfEvBefore += 1;
        unconfSBefore += durS;
        let st = strayByTid.get(tid);
        if (!st) {
          st = {
            recording: recLabel,
            trackId: tid,
            label: `ID${tid}`,
            transferredTo: ak,
            events: 0,
            feedingS: 0,
            drinkingS: 0,
            inactiveS: 0,
            firstStartS: sS,
            lastEndS: eS,
            bouts: [],
            exactSegments: [],
          };
          strayByTid.set(tid, st);
        }
        st.events += 1;
        if (beh === 'feeding') st.feedingS += durS;
        else if (beh === 'drinking') st.drinkingS += durS;
        else if (beh === 'inactive') st.inactiveS += durS;
        st.firstStartS = Math.min(st.firstStartS, sS);
        st.lastEndS = Math.max(st.lastEndS, eS);
        const mm1 = Math.floor(sS / 60);
        const ss1 = Math.floor(sS % 60);
        const mm2 = Math.floor(eS / 60);
        const ss2 = Math.floor(eS % 60);
        st.bouts.push({
          behavior: beh,
          transferredTo: ak,
          startFrame: sf,
          endFrame: ef,
          startTime: `${String(hourNum).padStart(2, '0')}:${String(mm1).padStart(2, '0')}:${String(ss1).padStart(2, '0')}`,
          endTime: `${String(hourNum).padStart(2, '0')}:${String(mm2).padStart(2, '0')}:${String(ss2).padStart(2, '0')}`,
          durationS: Math.round(durS * 10) / 10,
        });
      }

      afterMap[ak].events += 1;
      afterMap[ak].seconds += durS;
      if (ak !== 'UNCONFIRMED') {
        confEvAfter += 1;
        confSAfter += durS;
      } else {
        unconfEvAfter += 1;
        unconfSAfter += durS;
      }
    }

    // Merge live identity_transfers recorded by analytics/behavior_engine.py during processing
    // (for videos where ID7+ tracks were already promoted/transferred live before saving frame_log).
    const liveTransfers = Array.isArray(fl.identity_transfers) ? fl.identity_transfers : [];
    const detTrackingRows: any[] = Array.isArray(fl.detection_tracking) ? fl.detection_tracking : [];
    const fmtClock = (sec: number) => {
      const mm = Math.floor(Math.max(0, sec) / 60);
      const ss = Math.floor(Math.max(0, sec) % 60);
      return `${String(hourNum).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
    };

    for (const tr of liveTransfers) {
      const oldTid = Number(tr.old_track_id) || 0;
      if (oldTid < 7) continue;
      const targetTid = Number(tr.transferred_to_track_id) || 0;
      const targetDef = mapBirdToDef(String(tr.transferred_to_label || ''), targetTid);
      const targetKey = DESIGNATED_SET.has(targetDef.shortId) ? targetDef.shortId : 'UNCONFIRMED';
      if (targetKey === 'UNCONFIRMED') continue;

      const epStartFrame = Number(tr.start_frame) || 0;
      const epEndFrame = Math.max(epStartFrame, Number(tr.end_frame) || epStartFrame);
      const epStartS = epStartFrame / efps;
      const epEndS = epEndFrame / efps;
      const epValidS = Math.max(0.1, Number(tr.valid_s) || (epEndS - epStartS));
      const trFeedS = Math.max(0, Number(tr.feeding_s) || 0);
      const trDrinkS = Math.max(0, Number(tr.drinking_s) || 0);
      const trInactS = Math.max(0, Number(tr.inactive_s) || 0);

      let st = strayByTid.get(oldTid);
      if (!st) {
        st = {
          recording: recLabel,
          trackId: oldTid,
          label: String(tr.old_label || `ID${oldTid}`),
          transferredTo: targetKey,
          events: 0,
          feedingS: 0,
          drinkingS: 0,
          inactiveS: 0,
          firstStartS: epStartS,
          lastEndS: epEndS,
          bouts: [],
          exactSegments: [],
          liveEpisodeFrameRange: {
            startFrame: epStartFrame,
            endFrame: epEndFrame,
            startS: epStartS,
            endS: epEndS,
            validS: epValidS,
            reason: String(tr.reason || 'live_transfer'),
          },
        };
        strayByTid.set(oldTid, st);
      } else {
        st.firstStartS = Math.min(st.firstStartS, epStartS);
        st.lastEndS = Math.max(st.lastEndS, epEndS);
      }

      // Build frame-accurate Table 4 segments from behavior_segments (new logs) or exact duration breakdown (existing logs)
      if (!Array.isArray(st.exactSegments)) st.exactSegments = [];
      const rawSegs = Array.isArray(tr.behavior_segments) ? tr.behavior_segments : [];
      if (rawSegs.length > 0) {
        for (const seg of rawSegs) {
          const sBeh = String(seg.behavior || 'active').toLowerCase();
          if (sBeh === 'social_isolation') continue;
          const sf = Number(seg.start_frame) || epStartFrame;
          const ef = Math.max(sf, Number(seg.end_frame) || sf);
          const durS = Math.max(0.1, Math.round((Number(seg.duration_s) || Math.max(0.1, (ef - sf) / efps)) * 10) / 10);
          st.exactSegments.push({
            behavior: sBeh,
            transferredTo: targetKey,
            startFrame: sf,
            endFrame: ef,
            startTime: fmtClock(sf / efps),
            endTime: fmtClock(ef / efps),
            durationS: durS,
          });
        }
      } else {
        // Reconstruct accurate per-behavior durations so e.g. 0.6s Feeding + 2.1s Active is NEVER merged into 2.7s Feeding
        const activeS = Math.max(0, Math.round((epValidS - trFeedS - trDrinkS - trInactS) * 10) / 10);
        const epDetRows = detTrackingRows.filter(
          (r) => Number(r.track_id) === targetTid && Number(r.frame_number) >= epStartFrame && Number(r.frame_number) <= epEndFrame,
        );
        const findRange = (pred: (r: any) => boolean) => {
          const matched = epDetRows.filter(pred);
          if (matched.length === 0) return { sf: epStartFrame, ef: epEndFrame };
          const sf = Number(matched[0].frame_number);
          const ef = Number(matched[matched.length - 1].frame_number);
          return { sf, ef: Math.max(sf, ef) };
        };
        const parts: Array<{ beh: string; dur: number; sf: number; ef: number }> = [];
        if (trFeedS > 0) {
          const r = findRange((x) => Boolean(x.in_feeder_zone));
          parts.push({ beh: 'feeding', dur: Math.round(trFeedS * 10) / 10, sf: r.sf, ef: r.ef });
        }
        if (trDrinkS > 0) {
          const r = findRange((x) => Boolean(x.in_waterer_zone));
          parts.push({ beh: 'drinking', dur: Math.round(trDrinkS * 10) / 10, sf: r.sf, ef: r.ef });
        }
        if (trInactS > 0) {
          parts.push({ beh: 'inactive', dur: Math.round(trInactS * 10) / 10, sf: epStartFrame, ef: epEndFrame });
        }
        if (activeS > 0 || parts.length === 0) {
          const r = findRange((x) => !x.in_feeder_zone && !x.in_waterer_zone);
          parts.push({
            beh: 'active',
            dur: activeS > 0 ? activeS : Math.round(epValidS * 10) / 10,
            sf: r.sf,
            ef: r.ef,
          });
        }
        parts.sort((a, b) => a.sf - b.sf);
        for (const p of parts) {
          st.exactSegments.push({
            behavior: p.beh,
            transferredTo: targetKey,
            startFrame: p.sf,
            endFrame: p.ef,
            startTime: fmtClock(p.sf / efps),
            endTime: fmtClock(p.ef / efps),
            durationS: p.dur,
          });
        }
      }

      const trBouts = Array.isArray(tr.bouts) ? tr.bouts : [];
      let boutFeedS = 0;
      let boutDrinkS = 0;
      let boutInactS = 0;
      for (const bt of trBouts) {
        const beh = String(bt.behavior || '').toLowerCase();
        if (beh === 'social_isolation') continue;
        const sf = Number(bt.start_frame) || epStartFrame;
        const ef = Math.max(sf, Number(bt.end_frame) || sf);
        const sS = sf / efps;
        const eS = ef / efps;
        const durS = Math.max(0.1, eS - sS);

        // Reconstruct pre-transfer ("Before") counts: these bouts were already rewritten to targetKey live
        beforeMap[targetKey].events = Math.max(0, beforeMap[targetKey].events - 1);
        beforeMap[targetKey].seconds = Math.max(0, beforeMap[targetKey].seconds - durS);
        beforeMap.UNCONFIRMED.events += 1;
        beforeMap.UNCONFIRMED.seconds += durS;
        unconfEvBefore += 1;
        unconfSBefore += durS;

        st.events += 1;
        if (beh === 'feeding') {
          st.feedingS += durS;
          boutFeedS += durS;
        } else if (beh === 'drinking') {
          st.drinkingS += durS;
          boutDrinkS += durS;
        } else if (beh === 'inactive') {
          st.inactiveS += durS;
          boutInactS += durS;
        }
        st.firstStartS = Math.min(st.firstStartS, sS);
        st.lastEndS = Math.max(st.lastEndS, eS);

        const mm1 = Math.floor(sS / 60);
        const ss1 = Math.floor(sS % 60);
        const mm2 = Math.floor(eS / 60);
        const ss2 = Math.floor(eS % 60);
        st.bouts.push({
          behavior: beh,
          transferredTo: targetKey,
          startFrame: sf,
          endFrame: ef,
          startTime: `${String(hourNum).padStart(2, '0')}:${String(mm1).padStart(2, '0')}:${String(ss1).padStart(2, '0')}`,
          endTime: `${String(hourNum).padStart(2, '0')}:${String(mm2).padStart(2, '0')}:${String(ss2).padStart(2, '0')}`,
          durationS: Math.round(durS * 10) / 10,
        });
      }

      // Include live accumulated durations even for sub-1s feeding/drinking/inactive segments before promotion
      const liveFeedS = Number(tr.feeding_s) || 0;
      const liveDrinkS = Number(tr.drinking_s) || 0;
      const liveInactS = Number(tr.inactive_s) || 0;
      if (liveFeedS > boutFeedS) st.feedingS += liveFeedS - boutFeedS;
      if (liveDrinkS > boutDrinkS) st.drinkingS += liveDrinkS - boutDrinkS;
      if (liveInactS > boutInactS) st.inactiveS += liveInactS - boutInactS;
    }

    for (const st of Array.from(strayByTid.values()).sort((a, b) => a.trackId - b.trackId)) {
      const sortedBouts = [...st.bouts].sort((a, b) => a.startFrame - b.startFrame);
      let sampleBout = sortedBouts.reduce((best, b) => (!best || b.durationS > best.durationS ? b : best), null);
      if (!sampleBout && st.liveEpisodeFrameRange) {
        const ep = st.liveEpisodeFrameRange;
        const mm1 = Math.floor(ep.startS / 60);
        const ss1 = Math.floor(ep.startS % 60);
        const mm2 = Math.floor(ep.endS / 60);
        const ss2 = Math.floor(ep.endS % 60);
        // Classify strictly into the 4 poultry behaviors (feeding, drinking, inactive, active)
        let dominantBehavior = 'active';
        if (st.feedingS > 0 || st.drinkingS > 0 || st.inactiveS > 0) {
          if (st.feedingS >= st.drinkingS && st.feedingS >= st.inactiveS) {
            dominantBehavior = 'feeding';
          } else if (st.drinkingS >= st.feedingS && st.drinkingS >= st.inactiveS) {
            dominantBehavior = 'drinking';
          } else {
            dominantBehavior = 'inactive';
          }
        }
        sampleBout = {
          behavior: dominantBehavior,
          transferredTo: st.transferredTo,
          startFrame: ep.startFrame,
          endFrame: ep.endFrame,
          startTime: `${String(hourNum).padStart(2, '0')}:${String(mm1).padStart(2, '0')}:${String(ss1).padStart(2, '0')}`,
          endTime: `${String(hourNum).padStart(2, '0')}:${String(mm2).padStart(2, '0')}:${String(ss2).padStart(2, '0')}`,
          durationS: Math.round(ep.validS * 10) / 10,
        };
      }
      const entry = {
        recording: st.recording,
        trackId: st.trackId,
        label: st.label,
        transferredTo: st.transferredTo,
        events: st.events,
        feedingS: Math.round(st.feedingS * 10) / 10,
        drinkingS: Math.round(st.drinkingS * 10) / 10,
        inactiveS: Math.round(st.inactiveS * 10) / 10,
        sampleBout,
        bouts: sortedBouts,
        firstStartS: Math.round(st.firstStartS * 10) / 10,
        lastEndS: Math.round(st.lastEndS * 10) / 10,
        spanS: Math.round(Math.max(0, st.lastEndS - st.firstStartS) * 10) / 10,
      };
      table3Transferred.push(entry);
      if (!DESIGNATED_SET.has(entry.transferredTo)) table3Remaining.push(entry);

      // Populate Table 4: prefer exact per-behavior segments (when available), else completed bouts / sampleBout
      const exactSegs = Array.isArray(st.exactSegments) ? st.exactSegments : [];
      const rowsForT4 =
        exactSegs.length > 0
          ? exactSegs
          : sortedBouts.length > 0
            ? sortedBouts
            : sampleBout
              ? [sampleBout]
              : [];
      for (const bt of rowsForT4) {
        table4Events.push({
          recording: st.recording,
          startTime: bt.startTime,
          endTime: bt.endTime,
          startFrame: bt.startFrame,
          endFrame: bt.endFrame,
          frames: `#${bt.startFrame}–#${bt.endFrame}`,
          trackId: st.trackId,
          chickenId: st.label,
          behavior: bt.behavior,
          timeS: bt.durationS,
          transferredTo: bt.transferredTo || st.transferredTo,
        });
      }
    }

    idTable1.push({
      recording: recLabel,
      video: vidName,
      totalEvents: totalEv,
      confirmedEvents: confEvAfter,
      unconfirmedEvents: unconfEvAfter,
      unconfirmedPct: totalEv > 0 ? Math.round((unconfEvAfter / totalEv) * 10000) / 100 : 0,
      confirmedSeconds: Math.round(confSAfter * 10) / 10,
      unconfirmedSeconds: Math.round(unconfSAfter * 10) / 10,
      strayTrackIdsBefore: strayByTid.size,
      strayTrackIdsAfter: Array.from(strayByTid.values()).filter((s) => !DESIGNATED_SET.has(s.transferredTo)).length,
      beforeUnconfirmedEvents: unconfEvBefore,
      beforeUnconfirmedSeconds: Math.round(unconfSBefore * 10) / 10,
    });
  }

  const t1TotalEv = idTable1.reduce((s, r) => s + r.totalEvents, 0);
  const t1ConfEv = idTable1.reduce((s, r) => s + r.confirmedEvents, 0);
  const t1UnconfEv = idTable1.reduce((s, r) => s + r.unconfirmedEvents, 0);
  const t2Rows = (['H1', 'H2', 'H3', 'H4', 'H5', 'R1', 'UNCONFIRMED'] as const).map((k) => {
    const ae = afterMap[k].events;
    const as_ = Math.round(afterMap[k].seconds * 10) / 10;
    const be = beforeMap[k].events;
    const bs = Math.round(beforeMap[k].seconds * 10) / 10;
    return {
      chicken: k === 'UNCONFIRMED' ? 'Unconfirmed (ID7 and above)' : k,
      key: k,
      afterEvents: ae,
      afterSeconds: as_,
      beforeEvents: be,
      beforeSeconds: bs,
      changeEvents: ae - be,
      changeSeconds: Math.round((as_ - bs) * 10) / 10,
    };
  });
  const t2Total = {
    chicken: 'All chickens (total)',
    key: 'TOTAL',
    afterEvents: t2Rows.reduce((s, r) => s + r.afterEvents, 0),
    afterSeconds: Math.round(t2Rows.reduce((s, r) => s + r.afterSeconds, 0) * 10) / 10,
    beforeEvents: t2Rows.reduce((s, r) => s + r.beforeEvents, 0),
    beforeSeconds: Math.round(t2Rows.reduce((s, r) => s + r.beforeSeconds, 0) * 10) / 10,
    changeEvents: t2Rows.reduce((s, r) => s + r.changeEvents, 0),
    changeSeconds: Math.round(t2Rows.reduce((s, r) => s + r.changeSeconds, 0) * 10) / 10,
  };

  const identityDistribution = {
    result:
      t1UnconfEv === 0
        ? 'PASS — All unconfirmed tracks transferred to designated chickens (0 unconfirmed events remaining)'
        : `REVIEW — ${t1UnconfEv} unconfirmed events remain`,
    passed: t1UnconfEv === 0 && t2Total.changeEvents === 0,
    table1: idTable1,
    table1Total: {
      recording: 'Total',
      totalEvents: t1TotalEv,
      confirmedEvents: t1ConfEv,
      unconfirmedEvents: t1UnconfEv,
      unconfirmedPct: t1TotalEv > 0 ? Math.round((t1UnconfEv / t1TotalEv) * 10000) / 100 : 0,
      confirmedSeconds: Math.round(idTable1.reduce((s, r) => s + r.confirmedSeconds, 0) * 10) / 10,
      unconfirmedSeconds: Math.round(idTable1.reduce((s, r) => s + r.unconfirmedSeconds, 0) * 10) / 10,
      strayTrackIdsBefore: idTable1.reduce((s, r) => s + r.strayTrackIdsBefore, 0),
      strayTrackIdsAfter: idTable1.reduce((s, r) => s + r.strayTrackIdsAfter, 0),
      beforeUnconfirmedEvents: beforeMap.UNCONFIRMED.events,
      beforeUnconfirmedSeconds: Math.round(beforeMap.UNCONFIRMED.seconds * 10) / 10,
    },
    table2: t2Rows,
    table2Total: t2Total,
    table3Remaining,
    table3Transferred,
    table4Events: table4Events.sort((a, b) =>
      a.recording === b.recording
        ? a.startFrame - b.startFrame || a.trackId - b.trackId
        : a.recording.localeCompare(b.recording),
    ),
  };

  return NextResponse.json(
    {
      success: true,
      generatedAt: new Date().toISOString(),
      selectedDay,
      selectedVideo,
      availableDates,
      availableVideos,
      videoCount: blocks.length,
      date: selectedDay === 'other' ? blocks[0]?.date || 'Trial / Other' : selectedDay,
      summary: {
        ...totals,
        ...summaryMetrics,
      },
      blocks,
      combinedBirds,
      identityDistribution,
    },
    {
      headers: {
        'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
        Pragma: 'no-cache',
      },
    },
  );
}
