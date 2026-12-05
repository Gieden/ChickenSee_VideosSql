import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { AUTH_COOKIE_NAME, getSession } from '@/lib/auth';
import { listStorageFiles, listSyncedDatabases } from '@/lib/supabase-storage';
import {
  extractOfficialSessionFolder,
  extractPairedSensorFolders,
} from '@/lib/recording-template';
import {
  getArchivedDateCutoffs,
  isItemArchivedByDate,
  syncManifestFromCloud,
} from '@/lib/data-archive';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 30;

export interface VideoLogEntry {
  video: string;
  sessionFolder: string;
  date: string; // YYYY-MM-DD
  hour: number; // 0..23
  minute: number;
  second: number;
  timeLabel: string; // e.g. "3:00 PM – 4:00 PM"
  exactTimeLabel: string; // e.g. "3:00:01 PM"
  status: 'COMPLETED';
  progressPercent: number;
  hasPairedSensors: boolean;
  uploadedAt: string | null;
}

const CACHE_TTL_MS = 60 * 1000; // 60s cache for low Vercel/Supabase usage
let cachedPayload: { ts: number; videos: VideoLogEntry[]; dates: string[] } | null = null;

function formatClock12(hour: number, minute: number, second: number): string {
  const period = hour >= 12 ? 'PM' : 'AM';
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  const mm = String(minute).padStart(2, '0');
  const ss = String(second).padStart(2, '0');
  return `${h12}:${mm}:${ss} ${period}`;
}

function formatHourSlot(hour: number): string {
  const fmt = (h: number) => {
    const p = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${h12}:00 ${p}`;
  };
  return `${fmt(hour)} – ${fmt((hour + 1) % 24)}`;
}

function parseOfficialVideoMeta(vid: string): {
  sessionFolder: string;
  date: string;
  hour: number;
  minute: number;
  second: number;
} | null {
  const folder = extractOfficialSessionFolder(vid);
  if (!folder) return null;
  const m = folder.match(/^rec_(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})_(\d+)$/i);
  if (!m) return null;
  return {
    sessionFolder: folder,
    date: m[1],
    hour: Number.parseInt(m[2], 10),
    minute: Number.parseInt(m[3], 10),
    second: Number.parseInt(m[4], 10),
  };
}

export async function GET(req: NextRequest) {
  const session = getSession(req.cookies.get(AUTH_COOKIE_NAME)?.value);
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const forceRefresh = searchParams.get('refresh') === 'true';

  if (!forceRefresh && cachedPayload && Date.now() - cachedPayload.ts < CACHE_TTL_MS) {
    return NextResponse.json(
      {
        success: true,
        count: cachedPayload.videos.length,
        dates: cachedPayload.dates,
        videos: cachedPayload.videos,
      },
      {
        headers: {
          'Cache-Control': 'private, max-age=30, stale-while-revalidate=60',
          'X-ChickenSee-Cache': 'HIT',
        },
      },
    );
  }

  await syncManifestFromCloud();
  const archivedCutoffs = getArchivedDateCutoffs();

  let pairedSensorFolders = new Set<string>();
  try {
    const syncedDbs = await listSyncedDatabases({ includeArchived: false });
    pairedSensorFolders = extractPairedSensorFolders(syncedDbs);
  } catch {}
  const hasPairedListing = pairedSensorFolders.size > 0;

  const videoMap = new Map<string, { uploadedAt: string | null; updatedMs: number; hasSummary: boolean }>();

  // 1. Local frame logs
  const localFlDir = path.join(process.cwd(), 'local-storage', 'results', 'frame_logs');
  if (fs.existsSync(localFlDir)) {
    try {
      for (const fname of fs.readdirSync(localFlDir)) {
        if (!fname.endsWith('.json')) continue;
        const vid = fname.replace(/^frame_log_/i, '').replace(/\.json$/i, '');
        if (!extractOfficialSessionFolder(vid)) continue;
        const mtimeMs = fs.statSync(path.join(localFlDir, fname)).mtimeMs || 0;
        videoMap.set(vid, {
          uploadedAt: mtimeMs > 0 ? new Date(mtimeMs).toISOString() : null,
          updatedMs: mtimeMs,
          hasSummary: true,
        });
      }
    } catch {}
  }

  // 2. Cloud results/ (metadata-only list — zero file downloads!)
  try {
    const [sumFiles, flFiles, directRecFiles] = await Promise.all([
      listStorageFiles('results', 'behavior_summary_rec_'),
      listStorageFiles('results', 'frame_log_rec_'),
      listStorageFiles('results', 'rec_'),
    ]);

    const register = (vid: string, uploadedAt: string | undefined, isSummary: boolean) => {
      if (!extractOfficialSessionFolder(vid)) return;
      const upMs = uploadedAt ? Date.parse(uploadedAt) || 0 : 0;
      const prev = videoMap.get(vid);
      videoMap.set(vid, {
        uploadedAt: upMs >= (prev?.updatedMs || 0) ? (uploadedAt || prev?.uploadedAt || null) : (prev?.uploadedAt || null),
        updatedMs: Math.max(prev?.updatedMs || 0, upMs),
        hasSummary: Boolean(prev?.hasSummary || isSummary),
      });
    };

    for (const cf of sumFiles) {
      const base = (cf.pathname || cf.storagePath || '').split('/').pop() || '';
      if (!base.startsWith('behavior_summary_') || !base.endsWith('.json')) continue;
      register(base.slice('behavior_summary_'.length, -'.json'.length), cf.uploadedAt, true);
    }
    for (const cf of flFiles) {
      const base = (cf.pathname || cf.storagePath || '').split('/').pop() || '';
      if (!base.startsWith('frame_log_') || !base.endsWith('.json')) continue;
      register(base.slice('frame_log_'.length, -'.json'.length), cf.uploadedAt, false);
    }
    for (const cf of directRecFiles) {
      const base = (cf.pathname || cf.storagePath || '').split('/').pop() || '';
      if (!base.endsWith('.mp4.json') || base.endsWith('_results.json')) continue;
      register(base.slice(0, -'.json'.length), cf.uploadedAt, false);
    }
  } catch (err) {
    console.warn('[video-logs] Failed to list cloud results:', err);
  }

  const videos: VideoLogEntry[] = [];
  for (const [vid, info] of Array.from(videoMap.entries())) {
    const parsed = parseOfficialVideoMeta(vid);
    if (!parsed) continue;
    if (isItemArchivedByDate(parsed.date, info.updatedMs, archivedCutoffs)) continue;
    const hasPaired = pairedSensorFolders.has(parsed.sessionFolder.toLowerCase());
    if (hasPairedListing && !hasPaired && !info.hasSummary) continue;

    videos.push({
      video: vid,
      sessionFolder: parsed.sessionFolder,
      date: parsed.date,
      hour: parsed.hour,
      minute: parsed.minute,
      second: parsed.second,
      timeLabel: formatHourSlot(parsed.hour),
      exactTimeLabel: formatClock12(parsed.hour, parsed.minute, parsed.second),
      status: 'COMPLETED',
      progressPercent: 100,
      hasPairedSensors: hasPaired || info.hasSummary,
      uploadedAt: info.uploadedAt,
    });
  }

  // Sort by recording date (newest date first), then recording time (chronological or latest first — user-friendly ascending hour within each day: 7 AM -> 5 PM)
  videos.sort((a, b) => {
    if (a.date !== b.date) return b.date.localeCompare(a.date);
    if (a.hour !== b.hour) return a.hour - b.hour;
    if (a.minute !== b.minute) return a.minute - b.minute;
    if (a.second !== b.second) return a.second - b.second;
    return a.video.localeCompare(b.video);
  });

  const dates = Array.from(new Set(videos.map((v) => v.date))).sort((a, b) => b.localeCompare(a));

  cachedPayload = { ts: Date.now(), videos, dates };

  return NextResponse.json(
    {
      success: true,
      count: videos.length,
      dates,
      videos,
    },
    {
      headers: {
        'Cache-Control': forceRefresh
          ? 'no-store, no-cache, must-revalidate'
          : 'private, max-age=30, stale-while-revalidate=60',
        'X-ChickenSee-Cache': 'MISS',
      },
    },
  );
}
