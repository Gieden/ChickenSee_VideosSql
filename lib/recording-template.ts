/**
 * Official ChickenSee recording filename template & paired-sensor matching helpers.
 *
 * Official template:
 *   rec_YYYY-MM-DD_HH-MM-SS_<digits>_video.mp4
 * Example:
 *   rec_2026-11-25_16-00-01_218453_video.mp4
 */

const OFFICIAL_VIDEO_RE =
  /^(rec_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_\d+)_video\.mp4$/i;

const SESSION_FOLDER_RE =
  /(rec_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_\d+)/i;

/**
 * Strips any directory prefix, optional `behavior_summary_` / `frame_log_` prefix,
 * and optional `.json` suffix, then validates against the official recording template.
 * Returns the paired session folder name (e.g. `rec_2026-11-25_16-00-01_218453`)
 * if valid, or `null` otherwise.
 */
export function extractOfficialSessionFolder(rawName: string | null | undefined): string | null {
  if (!rawName) return null;
  const base = String(rawName).trim().split(/[\\/]/).pop() || '';
  const cleaned = base
    .replace(/^behavior_summary_/i, '')
    .replace(/^frame_log_/i, '')
    .replace(/\.json$/i, '');
  const m = cleaned.match(OFFICIAL_VIDEO_RE);
  return m ? m[1] : null;
}

/**
 * Returns true if and only if the video/log name matches the official
 * `rec_YYYY-MM-DD_HH-MM-SS_<digits>_video.mp4` recording template.
 */
export function isOfficialRecordingVideo(rawName: string | null | undefined): boolean {
  return extractOfficialSessionFolder(rawName) !== null;
}

/**
 * Extracts normalized `rec_YYYY-MM-DD_HH-MM-SS_<digits>` session folder names
 * from `listSyncedDatabases()` entries (each representing a paired `sensors.sqlite`).
 */
export function extractPairedSensorFolders(
  dbs: Array<{
    sessionFolder?: string | null;
    pathname?: string | null;
    storagePath?: string | null;
    localPath?: string | null;
  }>,
): Set<string> {
  const folders = new Set<string>();
  for (const db of dbs) {
    const candidates = [db.sessionFolder, db.pathname, db.storagePath, db.localPath];
    for (const cand of candidates) {
      if (!cand) continue;
      const m = String(cand).match(SESSION_FOLDER_RE);
      if (m) {
        folders.add(m[1].toLowerCase());
        break;
      }
    }
  }
  return folders;
}
