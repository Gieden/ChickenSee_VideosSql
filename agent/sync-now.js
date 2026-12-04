import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '.env') });

const SYNC_URL = (process.env.VERCEL_SYNC_URL || 'https://chickensee-portal.vercel.app/api/sync').trim();
const SYNC_SECRET = (process.env.SYNC_SECRET || 'chickensee-secret-key-2026').trim();
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DEFAULT_LOCAL_STORAGE = path.resolve(PROJECT_ROOT, 'local-storage');
const rawLocalStorage = (process.env.CHICKENSEE_LOCAL_STORAGE || '').trim();
const configuredLocalStorage =
  !rawLocalStorage || rawLocalStorage === './local-storage' || rawLocalStorage === 'local-storage'
    ? DEFAULT_LOCAL_STORAGE
    : path.isAbsolute(rawLocalStorage)
      ? rawLocalStorage
      : path.resolve(PROJECT_ROOT, rawLocalStorage);
// Fall back to <repo>/local-storage automatically if a copied .env path doesn't exist on this device
const LOCAL_STORAGE = fs.existsSync(configuredLocalStorage) ? configuredLocalStorage : DEFAULT_LOCAL_STORAGE;
const RESULTS_DIR = path.join(LOCAL_STORAGE, 'results');
const REPO_DATA_RESULTS = path.resolve(PROJECT_ROOT, 'data', 'results');

const OFFICIAL_FRAME_LOG_RE = /^(?:frame_log_)?(rec_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_\d+)_video\.mp4\.json$/i;
const OFFICIAL_SESSION_DIR_RE = /^rec_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_\d+$/i;

if (!fs.existsSync(REPO_DATA_RESULTS)) {
  fs.mkdirSync(REPO_DATA_RESULTS, { recursive: true });
}

console.log('--- ChickenSee Universal Results & Sensor Sync Tool ---');
console.log('Project root  :', PROJECT_ROOT);
console.log('Results folder:', RESULTS_DIR);
console.log('Vercel Target :', SYNC_URL);

function collectWatchDirs() {
  const dirs = new Set();
  const dirConfigPath = path.join(__dirname, 'directories.json');
  if (fs.existsSync(dirConfigPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(dirConfigPath, 'utf-8'));
      if (Array.isArray(cfg?.directories)) {
        for (const d of cfg.directories) {
          if (typeof d === 'string' && d.trim() && fs.existsSync(d.trim())) {
            dirs.add(path.resolve(d.trim()));
          }
        }
      }
    } catch {}
  }
  const envDirs = `${process.env.WATCH_DIRS || ''},${process.env.WATCH_DIR || ''}`
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const d of envDirs) {
    if (fs.existsSync(d)) dirs.add(path.resolve(d));
  }
  const defaultAgentData = path.join(__dirname, 'data');
  if (fs.existsSync(defaultAgentData)) dirs.add(defaultAgentData);
  return Array.from(dirs);
}

function findOfficialSensorDbs(watchDirs) {
  const found = new Map();
  const walk = (dir, depth = 0) => {
    if (depth > 4) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      if (OFFICIAL_SESSION_DIR_RE.test(entry.name)) {
        const sq = path.join(full, 'sensors.sqlite');
        if (fs.existsSync(sq)) {
          found.set(entry.name, sq);
        }
      } else if (!entry.name.startsWith('.') && entry.name !== 'node_modules') {
        walk(full, depth + 1);
      }
    }
  };
  for (const d of watchDirs) walk(d, 0);
  return found;
}

async function uploadBuffer(remoteFilename, content, contentType, extraHeaders = {}) {
  const signedUrlResponse = await fetch(SYNC_URL, {
    method: 'POST',
    headers: {
      'x-sync-secret': SYNC_SECRET,
      'x-filename': encodeURIComponent(remoteFilename),
      'x-action': 'get-upload-url',
      ...extraHeaders,
    },
  });

  const uploadInfo = await signedUrlResponse.json().catch(() => ({}));
  if (!signedUrlResponse.ok || !uploadInfo.uploadUrl || !uploadInfo.storagePath) {
    throw new Error(uploadInfo.error || `Upload URL request failed (${signedUrlResponse.status})`);
  }

  const uploadResponse = await fetch(uploadInfo.uploadUrl, {
    method: 'PUT',
    headers: {
      'content-type': contentType,
      'content-length': content.length.toString(),
      'x-upsert': 'true',
    },
    body: content,
  });

  if (!uploadResponse.ok) {
    const responseText = await uploadResponse.text();
    throw new Error(`${uploadResponse.status}: ${responseText || 'Upload error'}`);
  }
  return uploadInfo.storagePath;
}

async function syncAll() {
  if (!fs.existsSync(RESULTS_DIR)) {
    console.error(`Local results folder does not exist: ${RESULTS_DIR}`);
    return;
  }

  const frameLogsDir = path.join(RESULTS_DIR, 'frame_logs');
  const frameLogFiles = fs.existsSync(frameLogsDir)
    ? fs.readdirSync(frameLogsDir).filter((f) => OFFICIAL_FRAME_LOG_RE.test(f)).sort()
    : [];

  const watchDirs = collectWatchDirs();
  const sensorDbs = findOfficialSensorDbs(watchDirs);

  console.log(`Found ${frameLogFiles.length} official frame_log file(s) and ${sensorDbs.size} paired sensors.sqlite file(s).\n`);

  let successCount = 0;
  let failCount = 0;

  // 1. Upload official frame_logs + compact behavior_summary sidecars
  for (const file of frameLogFiles) {
    const fullPath = path.join(frameLogsDir, file);
    const vidName = file.replace(/^frame_log_/i, '').replace(/\.json$/i, '');
    const remoteFrameLog = `frame_log_${vidName}.json`;
    const remoteSummary = `behavior_summary_${vidName}.json`;
    const content = fs.readFileSync(fullPath);

    try {
      process.stdout.write(`Syncing ${remoteFrameLog} (${(content.length / 1024).toFixed(1)} KB)... `);
      const sp = await uploadBuffer(remoteFrameLog, content, 'application/json');
      console.log(`✓ OK (${sp})`);
      successCount++;

      // Also build and upload tiny behavior_summary sidecar so Behavior Results loads quickly
      try {
        const parsed = JSON.parse(content.toString('utf-8'));
        const bs = parsed?.behavior_summary && typeof parsed.behavior_summary === 'object' ? parsed.behavior_summary : {};
        const summary = {
          video: parsed?.video || vidName,
          start_time: parsed?.start_time || null,
          fps: parsed?.fps || null,
          total_frames: parsed?.total_frames || null,
          bird_records: parsed?.bird_records || bs.bird_records || [],
          environment_readings: parsed?.environment_readings || bs.environment_readings || [],
        };
        const summaryBuf = Buffer.from(JSON.stringify(summary), 'utf-8');
        process.stdout.write(`Syncing ${remoteSummary} (${summaryBuf.length} B)... `);
        const spSum = await uploadBuffer(remoteSummary, summaryBuf, 'application/json');
        console.log(`✓ OK (${spSum})`);
        successCount++;
      } catch (sumErr) {
        console.log(`✗ Summary error: ${sumErr.message}`);
        failCount++;
      }
    } catch (err) {
      console.log(`✗ Error: ${err.message}`);
      failCount++;
    }
  }

  // 2. Upload paired sensors.sqlite files for each official session folder
  for (const [sessionFolder, sqlitePath] of Array.from(sensorDbs.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
    try {
      const buf = fs.readFileSync(sqlitePath);
      process.stdout.write(`Syncing ${sessionFolder}/sensors.sqlite (${(buf.length / 1024 / 1024).toFixed(2)} MB)... `);
      const sp = await uploadBuffer('sensors.sqlite', buf, 'application/x-sqlite3', {
        'x-session-folder': encodeURIComponent(sessionFolder),
      });
      console.log(`✓ OK (${sp})`);
      successCount++;
    } catch (err) {
      console.log(`✗ Error: ${err.message}`);
      failCount++;
    }
  }

  console.log(`\n========================================`);
  console.log(`Sync completed: ${successCount} succeeded, ${failCount} failed.`);
  console.log(`========================================`);
}

syncAll();
