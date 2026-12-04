"""
analytics/worker.py
Core Worker Daemon for ZAMPEN Layer Chicken Video & Sensor Analytics.
Manages watched-folder polling, OpenCV video decoding, YOLO26 Nano + ByteTrack inference,
interval sensor aggregation, and behavior metric persistence.
"""

import os
import json
import hashlib
import re
import sys
import time
import sqlite3
import datetime
import traceback
import threading
from contextlib import closing
from pathlib import Path
from typing import Dict, List, Optional, Tuple, Any
import cv2

from .config import CONFIG
from .database import DB, JobStatus
from .tracker import ZampenYOLOTracker
from .behavior_engine import BehaviorAnalysisEngine, BehaviorChunkSummary

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from local_store import (
    VIDEOS_DIR,
    get_dated_videos_dir,
    is_queue_paused,
    write_detection_status_json,
    write_live_detection_frame,
    write_results_json,
)
from .sensor_utils import is_official_video_with_sensors, read_sensor_db_status


class AnalysisCancelled(Exception):
    """Raised when the user cancels the active video analysis."""


def cleanup_orphaned_detected_files(videos_dir: Path, force_clean_processing: bool = False) -> None:
    """
    Cleans up any duplicate or orphaned files left from interrupted or failed transcodes:
    - Promotes .processing.mp4.h264.mp4 files to final .mp4 if duplicate exists (h264 is web-compatible).
    - Removes 0-byte or abandoned .processing.mp4 files (all of them on startup when force_clean_processing=True).
    - Removes leftover temporary transcoding files.
    """
    if not videos_dir or not videos_dir.is_dir():
        return
    try:
        for item in list(videos_dir.rglob("*")):
            if not item.is_file():
                continue
            name = item.name
            # 1. Consolidate orphaned .processing.mp4.h264.mp4 into final .mp4
            if name.endswith(".processing.mp4.h264.mp4"):
                base_detected_name = name.replace(".processing.mp4.h264.mp4", ".mp4")
                target_detected = item.parent / base_detected_name
                try:
                    if item.stat().st_size > 0:
                        if target_detected.is_file():
                            try:
                                target_detected.unlink(missing_ok=True)
                            except OSError:
                                pass
                        os.replace(str(item), str(target_detected))
                        print(f"[CLEANUP] Consolidated transcoded {name} -> {target_detected.name}")
                    else:
                        item.unlink(missing_ok=True)
                except OSError as exc:
                    print(f"[CLEANUP WARN] Could not consolidate {name}: {exc}")
            # 2. Remove 0-byte, stale, or startup-abandoned .processing.mp4 files
            elif name.endswith(".processing.mp4"):
                try:
                    if force_clean_processing or item.stat().st_size == 0 or (time.time() - item.stat().st_mtime > 60):
                        item.unlink(missing_ok=True)
                        print(f"[CLEANUP] Removed orphaned staging file: {name}")
                except OSError:
                    pass
            # 3. Remove leftover .transcoding or .tmp.mp4 files
            elif ".transcoding" in name or name.endswith(".tmp.mp4"):
                try:
                    item.unlink(missing_ok=True)
                except OSError:
                    pass
    except Exception as exc:
        print(f"[CLEANUP WARN] Error scanning for orphaned video files: {exc}")


class ZampenAnalyticsWorker:
    """
    Automated background worker running on the Dell OptiPlex server.
    Monitors the agent's configured video directories, pairs sensor data,
    produces configurable time-chunked behavior and environmental intelligence,
    and saves annotated detection videos and reports locally.
    """

    def __init__(self):
        self.cfg = CONFIG
        self.tracker = ZampenYOLOTracker()
        self.behavior_engine = BehaviorAnalysisEngine()
        self.running = True
        self.current_job_id: Optional[int] = None
        self.current_progress_pct: float = 0.0
        self._fs_event = threading.Event()
        self._fs_stop_event = threading.Event()
        self._watcher_thread: Optional[threading.Thread] = None
        self._queue_snapshot_stop_event = threading.Event()
        self._queue_snapshot_thread: Optional[threading.Thread] = None
        
        VIDEOS_DIR.mkdir(parents=True, exist_ok=True)
        cleanup_orphaned_detected_files(VIDEOS_DIR, force_clean_processing=True)
        recovered = DB.recover_interrupted_jobs()
        if recovered > 0:
            print(f"[WORKER] Recovered {recovered} interrupted job(s) back to QUEUED for automatic reprocessing.")
        self._start_filesystem_watcher()

    def _start_filesystem_watcher(self):
        """Starts real-time filesystem watcher for all watched video directories."""
        def _watch_target_dirs():
            try:
                from watchfiles import watch
                while not self._fs_stop_event.is_set():
                    dirs = [str(d) for d in self._video_input_dirs() if d.is_dir()]
                    if not dirs:
                        time.sleep(1)
                        continue
                    try:
                        for changes in watch(*dirs, recursive=True, stop_event=self._fs_stop_event, rust_timeout=500):
                            has_video = any(
                                path.lower().endswith(".mp4") and "_detected" not in path.lower()
                                for _, path in changes
                            )
                            if has_video:
                                self._fs_event.set()
                    except Exception:
                        time.sleep(1)
            except Exception as error:
                print(f"[WORKER WARN] Filesystem watcher failed: {error}")

        self._watcher_thread = threading.Thread(target=_watch_target_dirs, daemon=True)
        self._watcher_thread.start()

    def trigger_scan(self):
        """Wakes the worker loop immediately to check for newly arrived videos."""
        self._fs_event.set()

    def start_daemon(self):
        """Main polling loop running continuously as an OptiPlex background service."""
        self._publish_queue_status_snapshot()
        self._queue_snapshot_thread = threading.Thread(
            target=self._publish_queue_status_periodically,
            daemon=True,
        )
        self._queue_snapshot_thread.start()
        print("═══════════════════════════════════════════════════════════════")
        print("  ZAMPEN Layer Chicken Analytics Pipeline - OptiPlex Daemon")
        print("  Model: YOLO26 Nano (yolo26n.pt) + ByteTrack")
        print(f"  Input Video Dirs: {', '.join(str(p) for p in self._video_input_dirs())}")
        print(f"  Local Results   : {VIDEOS_DIR.parent}")
        print(f"  Detected Videos : {VIDEOS_DIR}")
        print(f"  Sensor DB       : {self.cfg.sensor_db_url}")
        print(f"  Analytics DB    : {self.cfg.analytics_db_url}")
        print(f"  File stability  : {self.cfg.stability_threshold_s}s (Real-Time) | Analysis chunks: {self.cfg.chunk_minutes}m")
        print("═══════════════════════════════════════════════════════════════")

        while self.running:
            try:
                if is_queue_paused():
                    self._fs_event.wait(timeout=0.5)
                    self._fs_event.clear()
                    continue
                candidate = self._find_next_completed_hourly_video()
                if candidate:
                    filepath, filename, start_dt, end_dt = candidate
                    print(f"\n[DAEMON] Discovered stable video for processing: {filename}")
                    print(f"        Window: {start_dt.strftime('%Y-%m-%d %H:%M')} → {end_dt.strftime('%H:%M')}")
                    self._process_hourly_segment(filepath, filename, start_dt, end_dt)
                else:
                    self._fs_event.wait(timeout=self.cfg.poll_interval_s)
                    self._fs_event.clear()
            except KeyboardInterrupt:
                print("\n[DAEMON] Shutdown requested by user.")
                self.running = False
                self._fs_stop_event.set()
                self._fs_event.set()
                break
            except Exception as e:
                print(f"[DAEMON ERROR] Unexpected loop exception: {e}")
                traceback.print_exc()
                time.sleep(2)
        self._queue_snapshot_stop_event.set()
        if self._queue_snapshot_thread:
            self._queue_snapshot_thread.join(timeout=3)

    def _publish_queue_status_periodically(self) -> None:
        while self.running and not self._queue_snapshot_stop_event.is_set():
            self._queue_snapshot_stop_event.wait(timeout=3)
            if self.running and not self._queue_snapshot_stop_event.is_set():
                self._publish_queue_status_snapshot()

    @staticmethod
    def _publish_queue_status_snapshot() -> None:
        try:
            from .api import get_detection_queue
            response = get_detection_queue(limit=500)
            warnings = response.get("warnings", [])
            if warnings:
                print(f"[QUEUE WARN] Queue snapshot warnings: {'; '.join(warnings)}")
        except Exception as error:
            print(f"[QUEUE WARN] Could not publish current queue snapshot: {error}")

    def _video_input_dirs(self, directories_file: Optional[Path] = None) -> List[Path]:
        project_root = Path(__file__).resolve().parent.parent
        cfg = getattr(self, "cfg", CONFIG)
        default_dir = Path(cfg.video_dir).expanduser().resolve()
        config_file = directories_file or (
            project_root / "agent" / "directories.json"
        )
        if not config_file.is_file():
            return [default_dir]
        try:
            config = json.loads(config_file.read_text(encoding="utf-8"))
            if not isinstance(config, dict):
                raise ValueError("directory configuration must be an object")
            configured = config.get("directories", [])
            if not isinstance(configured, list) or not all(isinstance(path, str) for path in configured):
                raise ValueError("directories must be a list of paths")

            directories = set()
            for path in configured:
                p_norm = path.replace("\\", "/")
                if p_norm.endswith("/agent/data") and not Path(path).is_dir():
                    directories.add((project_root / "agent" / "data").resolve())
                else:
                    directories.add(Path(path).expanduser().resolve())

            if not directories:
                directories.add(default_dir)
            return sorted(directories, key=str)
        except (OSError, json.JSONDecodeError, ValueError) as error:
            print(f"[WORKER WARN] Could not read configured watch directories: {error}")
            return [default_dir]

    @staticmethod
    def _chunk_frame_ranges(total_frames: int, fps: float, chunk_minutes: int) -> List[Tuple[int, int]]:
        chunk_frames = max(1, round(max(fps, 0.001) * max(1, chunk_minutes) * 60))
        return [
            (first_frame, min(first_frame + chunk_frames, total_frames))
            for first_frame in range(0, max(0, total_frames), chunk_frames)
        ]

    def _find_next_completed_hourly_video(self) -> Optional[Tuple[str, str, datetime.datetime, datetime.datetime]]:
        """
        Finds the next stable MP4 to process:
        1. Priority: Any QUEUED job recovered after a power interruption / crash, oldest first.
        2. Normal queue: Oldest stable unprocessed MP4 from the configured watch folders.
        """
        # 1. Prioritize blackout-recovered QUEUED jobs so interrupted videos reprocess immediately
        for queued_job in DB.get_queued_jobs():
            qpath = Path(queued_job.video_path)
            if not qpath.is_file():
                DB.mark_missing_queued_job(queued_job.id)
                continue
            if not is_official_video_with_sensors(qpath):
                continue
            try:
                file_mtime = qpath.stat().st_mtime
                if (time.time() - file_mtime) < self.cfg.stability_threshold_s:
                    continue
                with open(qpath, "rb") as f:
                    f.seek(0, os.SEEK_END)
                    if f.tell() == 0:
                        continue
            except (OSError, PermissionError):
                continue
            start_dt, end_dt = self._extract_timestamps_from_file(qpath)
            print(f"[RECOVERY] Prioritizing interrupted video for reprocessing: {qpath.name}")
            return str(qpath), qpath.name, start_dt, end_dt

        # 2. Scan all watched directories oldest-first
        mp4_files = []
        for video_dir in self._video_input_dirs():
            if video_dir.is_dir():
                mp4_files.extend(
                    path for path in video_dir.rglob("*")
                    if path.is_file() and path.suffix.casefold() == ".mp4"
                )

        mp4_files.sort(key=lambda path: path.stat().st_mtime)

        for p in mp4_files:
            filename = p.name
            stem = p.stem.lower()
            # Skip videos we already wrote as annotated output or staging files inside local-storage
            if stem.endswith("_detected") or "_detected" in stem or ".processing" in stem:
                continue
            p_norm = str(p.resolve()).replace("\\", "/").lower()
            if "/local-storage/" in p_norm or "/chickensee_local_storage/" in p_norm or "/archive/" in p_norm:
                continue
            if not is_official_video_with_sensors(p):
                continue

            # Skip if already processed in DB
            filepath = str(p.resolve())
            signature = DB.file_signature(filepath)
            if DB.is_file_processed(
                filepath,
                filepath=filepath,
                signature=signature,
            ):
                continue
            if DB.has_failed_file_version(
                filepath, signature
            ):
                continue

            # Ensure file is stable and not actively being written
            file_mtime = p.stat().st_mtime
            age_s = time.time() - file_mtime
            if age_s < self.cfg.stability_threshold_s:
                continue

            # Verify file can be read and is not locked by a camera or writer process
            try:
                with open(p, "rb") as f:
                    f.seek(0, os.SEEK_END)
                    if f.tell() == 0:
                        continue
            except (OSError, PermissionError):
                continue

            # Parse start and end timestamps from filename or modification time
            start_dt, end_dt = self._extract_timestamps_from_file(p)

            return str(p), filename, start_dt, end_dt

        return None

    _REC_FOLDER_RE = re.compile(
        r"rec_(\d{4})\s*-\s*(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})_(\d+)"
    )

    def _extract_timestamps_from_file(self, path: Path) -> Tuple[datetime.datetime, datetime.datetime]:
        """
        Parses video start and end datetime from filename or parent folder conventions.

        Checked in order:
        1. Filename: detection_YYYY-MM-DD_HHMM
        2. Any ancestor folder name: rec_YYYY - MM-DD_HH-MM-SS_ffffff
           (structure: watched_dir / cam_folder / rec_<timestamp> / video.mp4)
        3. Filename: YYYYMMDD_HHMMSS
        4. Fallback: file modification time
        """
        fname = path.name

        # Pattern 1: detection_YYYY-MM-DD_HHMM  (in filename)
        m1 = re.search(r"detection_(\d{4}-\d{2}-\d{2})_(\d{2})(\d{2})", fname)
        if m1:
            date_s, hh, mm = m1.groups()
            start_dt = datetime.datetime.strptime(f"{date_s} {hh}:{mm}:00", "%Y-%m-%d %H:%M:%S")
            end_dt = start_dt + datetime.timedelta(hours=1)
            return start_dt, end_dt

        # Pattern 2: rec_YYYY - MM-DD_HH-MM-SS_ffffff  (in filename OR any parent folder name)
        # Structure: watched_dir / cam_folder / rec_<timestamp> / video.mp4
        #        or: watched_dir / cam_folder / rec_<timestamp>.mp4
        for part in path.parts[::-1]:  # check filename first, then walk parents inward→outward
            m2 = self._REC_FOLDER_RE.search(part)
            if m2:
                y, mo, d, hh, mm, ss, _us = m2.groups()
                start_dt = datetime.datetime.strptime(
                    f"{y}-{mo}-{d} {hh}:{mm}:{ss}", "%Y-%m-%d %H:%M:%S"
                )
                end_dt = start_dt + datetime.timedelta(hours=1)
                return start_dt, end_dt

        # Pattern 3: YYYYMMDD_HHMMSS  (in filename)
        m3 = re.search(r"(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})", fname)
        if m3:
            y, mo, d, hh, mm, ss = m3.groups()
            start_dt = datetime.datetime.strptime(f"{y}-{mo}-{d} {hh}:{mm}:{ss}", "%Y-%m-%d %H:%M:%S")
            end_dt = start_dt + datetime.timedelta(hours=1)
            return start_dt, end_dt

        # Fallback: when a video has no explicit date in its filename or session folder,
        # use the current local processing time rather than an old preserved file mtime
        # (e.g. a file copied/downloaded from an earlier day).
        now_local = datetime.datetime.now().replace(microsecond=0)
        return now_local, now_local

    @staticmethod
    def _find_paired_sensor_db(video_path: str) -> Optional[Path]:
        """
        Looks for a paired sensor SQLite file inside the video session folder
        or its immediate containing folder using the unified sensor_utils matcher.
        """
        from .sensor_utils import find_paired_sensor_db
        paired = find_paired_sensor_db(video_path)
        if paired is not None:
            print(f"[WORKER] Paired sensor DB found: {paired}")
        return paired

    def _pull_sensor_averages_for_range(
        self,
        chunk_start: datetime.datetime,
        chunk_end: datetime.datetime,
        paired_db: Optional[Path] = None,
    ) -> Dict[str, Any]:
        """
        Queries raw sensor records from a SQLite database for the analysis interval
        and computes arithmetic averages, extrema, THI, and heat stress alerts.

        Priority:
          1. paired_db — the session-local sensor file found next to the video
          2. self.cfg.sensor_db_url — the globally configured sensor database
        """
        sensor_db = paired_db if paired_db is not None else Path(self.cfg.sensor_db_url.replace("sqlite:///", ""))
        defaults = {
            "temp_avg_c": None,
            "temp_min_c": None,
            "temp_max_c": None,
            "humidity_avg_pct": None,
            "humidity_min_pct": None,
            "humidity_max_pct": None,
            "ammonia_ppm_avg": None,
            "ammonia_ppm_max": None,
            "lux_avg": None,
            "thi_avg": None,
            "heat_stress_level": "Unavailable",
            "sensor_data_available": False,
        }

        if not sensor_db.exists():
            return defaults

        try:
            start_iso = chunk_start.strftime("%Y-%m-%d %H:%M:%S")
            end_iso = chunk_end.strftime("%Y-%m-%d %H:%M:%S")

            with closing(sqlite3.connect(sensor_db)) as conn:
                conn.row_factory = sqlite3.Row
                cursor = conn.cursor()

                cursor.execute("SELECT name FROM sqlite_master WHERE type='table';")
                tables = {r["name"] for r in cursor.fetchall()}

                row = None
                calculated_thi = None
                lux_val = None

                if "environmental_logs_raw" in tables:
                    cursor.execute("""
                        SELECT
                            AVG(temperature_c) as t_avg, MIN(temperature_c) as t_min, MAX(temperature_c) as t_max,
                            AVG(humidity_pct) as h_avg, MIN(humidity_pct) as h_min, MAX(humidity_pct) as h_max,
                            AVG(ammonia_ppm) as nh3_avg, MAX(ammonia_ppm) as nh3_max,
                            AVG(lux) as lux_avg, AVG(thi) as thi_avg
                        FROM environmental_logs_raw
                        WHERE datetime(timestamp) >= datetime(?) AND datetime(timestamp) <= datetime(?)
                    """, (start_iso, end_iso))
                    candidate_row = cursor.fetchone()
                    if candidate_row and any(candidate_row[key] is not None for key in ("t_avg", "h_avg", "nh3_avg", "lux_avg", "thi_avg")):
                        row = candidate_row
                        if row["thi_avg"] is not None:
                            calculated_thi = float(row["thi_avg"])
                        if row["lux_avg"] is not None:
                            lux_val = float(row["lux_avg"])

                elif "sensor_logs" in tables:
                    recording_start = None
                    if "recording" in tables:
                        recording = cursor.execute(
                            "SELECT started_at FROM recording ORDER BY id LIMIT 1"
                        ).fetchone()
                        if recording and recording["started_at"]:
                            recording_start = datetime.datetime.fromisoformat(
                                recording["started_at"].replace("Z", "+00:00")
                            )
                            if recording_start.tzinfo is not None:
                                recording_start = recording_start.astimezone().replace(tzinfo=None)

                    if recording_start is not None:
                        elapsed_start = max(0.0, (chunk_start - recording_start).total_seconds())
                        elapsed_end = max(0.0, (chunk_end - recording_start).total_seconds())
                        cursor.execute("""
                            SELECT
                                AVG(temperature) as t_avg, MIN(temperature) as t_min, MAX(temperature) as t_max,
                                AVG(humidity) as h_avg, MIN(humidity) as h_min, MAX(humidity) as h_max,
                                AVG(ammonia_ppm) as nh3_avg, MAX(ammonia_ppm) as nh3_max
                            FROM sensor_logs
                            WHERE elapsed_seconds >= ? AND elapsed_seconds <= ?
                        """, (elapsed_start, elapsed_end))
                    else:
                        chunk_start_utc = chunk_start.astimezone(datetime.timezone.utc).isoformat()
                        chunk_end_utc = chunk_end.astimezone(datetime.timezone.utc).isoformat()
                        cursor.execute("""
                            SELECT
                                AVG(temperature) as t_avg, MIN(temperature) as t_min, MAX(temperature) as t_max,
                                AVG(humidity) as h_avg, MIN(humidity) as h_min, MAX(humidity) as h_max,
                                AVG(ammonia_ppm) as nh3_avg, MAX(ammonia_ppm) as nh3_max
                            FROM sensor_logs
                            WHERE datetime(captured_at) >= datetime(?) AND datetime(captured_at) <= datetime(?)
                        """, (chunk_start_utc, chunk_end_utc))
                    row = cursor.fetchone()

                    if row and row["t_avg"] is not None and row["h_avg"] is not None:
                        t = float(row["t_avg"])
                        h = float(row["h_avg"])
                        calculated_thi = 0.8 * t + (h / 100.0) * (t - 14.4) + 46.4

                if row and any(row[key] is not None for key in ("t_avg", "h_avg", "nh3_avg")):
                    thi = calculated_thi
                    if thi is None:
                        heat_level = "Unavailable"
                    elif thi >= 84.0:
                        heat_level = "Emergency"
                    elif thi >= 79.0:
                        heat_level = "Severe"
                    elif thi >= 74.0:
                        heat_level = "Moderate"
                    else:
                        heat_level = "Normal"

                    return {
                        "temp_avg_c": round(float(row["t_avg"]), 2) if row["t_avg"] is not None else None,
                        "temp_min_c": round(float(row["t_min"]), 2) if row["t_min"] is not None else None,
                        "temp_max_c": round(float(row["t_max"]), 2) if row["t_max"] is not None else None,
                        "humidity_avg_pct": round(float(row["h_avg"]), 1) if row["h_avg"] is not None else None,
                        "humidity_min_pct": round(float(row["h_min"]), 1) if row["h_min"] is not None else None,
                        "humidity_max_pct": round(float(row["h_max"]), 1) if row["h_max"] is not None else None,
                        "ammonia_ppm_avg": round(float(row["nh3_avg"]), 6) if row["nh3_avg"] is not None else None,
                        "ammonia_ppm_max": round(float(row["nh3_max"]), 6) if row["nh3_max"] is not None else None,
                        "lux_avg": round(lux_val, 1) if lux_val is not None else None,
                        "thi_avg": round(thi, 2) if thi is not None else None,
                        "heat_stress_level": heat_level,
                        "sensor_data_available": True,
                    }
        except Exception as e:
            print(f"[WORKER SENSOR WARN] Failed to query sensor DB: {e}")

        return defaults

    def _process_hourly_segment(
        self,
        video_path: str,
        filename: str,
        start_dt: datetime.datetime,
        end_dt: datetime.datetime,
    ):
        """
        Executes frame-by-frame YOLO26 Nano + ByteTrack inference, splits the video
        into configured intervals, pairs sensor data, commits to analytics database,
        and saves the annotated detection video plus JSON results locally.
        """
        file_signature = DB.file_signature(video_path)
        cap = cv2.VideoCapture(video_path)
        if not cap.isOpened():
            err = f"Failed to open video file via OpenCV: {video_path}"
            print(f"[WORKER ERROR] {err}")
            job = DB.lease_job(
                filename, video_path, start_dt, end_dt, signature=file_signature
            )
            if job:
                DB.mark_job_failed(job.id, err)
            cap.release()
            return

        total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT)) or 1
        raw_fps = cap.get(cv2.CAP_PROP_FPS) or 20.0
        fps = raw_fps
        if total_frames > 1 and raw_fps > 0:
            raw_duration_s = total_frames / raw_fps
            is_hourly_rec = bool(
                re.search(r"rec[_\s-]*\d{4}-\d{2}-\d{2}[_\s]+\d{2}-\d{2}", f"{filename} {video_path}", re.IGNORECASE)
            )
            if is_hourly_rec and 2000.0 <= raw_duration_s < 3550.0:
                fps = total_frames / 3600.0
                duration_s = 3600.0
                print(
                    f"[WORKER] Fast-forwarded 1h recording detected ({filename}): "
                    f"{raw_duration_s / 60.0:.1f}m @ {raw_fps:.1f} FPS -> scaled to 60.0m @ {fps:.2f} FPS"
                )
            else:
                duration_s = raw_duration_s
            if start_dt == end_dt:
                start_dt = datetime.datetime.fromtimestamp(Path(video_path).stat().st_mtime) - datetime.timedelta(seconds=duration_s)
            end_dt = start_dt + datetime.timedelta(seconds=duration_s)

        job = DB.lease_job(
            filename, video_path, start_dt, end_dt, signature=file_signature
        )
        if not job:
            print(f"[WORKER] Skipping {filename} (already completed or active).")
            cap.release()
            return

        self.current_job_id = job.id
        self.current_progress_pct = 0.0
        self.tracker.reset_video_state()
        DB.update_job_progress(job.id, 0, total_frames)
        self._update_persisted_queue_status(
            job.id, filename, 0.0, 0, total_frames, "PROCESSING", video_path
        )
        t_start_processing = time.time()
        src_w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)) or 640
        src_h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT)) or 360
        stride = max(1, self.cfg.frame_stride)
        writer, detected_path, staging_path = self._open_detected_writer(
            filename,
            src_w,
            src_h,
            fps,
            stride,
            target_date=datetime.date.today(),
            video_path=video_path,
        )
        if writer is None or detected_path is None or staging_path is None:
            cap.release()
            error = f"Could not create annotated detection video for {filename}"
            DB.mark_job_failed(job.id, error)
            self._update_persisted_queue_status(
                job.id, filename, None, 0, total_frames, "FAILED", video_path
            )
            self.current_job_id = None
            raise RuntimeError(error)

        paired_db = self._find_paired_sensor_db(video_path)
        sensor_status = read_sensor_db_status(paired_db, filename, limit_recent=10)
        write_detection_status_json({
            "job_id": job.id,
            "video_filename": filename,
            "status": "PROCESSING",
            "frame_idx": 0,
            "total_frames": total_frames,
            "bird_count": 0,
            "identified_count": 0,
            "rooster_count": 0,
            "paired_sensor_database": paired_db.name if paired_db else None,
            "sensor_data": sensor_status.get("current") if sensor_status.get("available") else None,
            "sensor_summary": sensor_status.get("summary") if sensor_status.get("available") else None,
            "captured_at": datetime.datetime.utcnow().isoformat() + "Z",
        })

        try:
            frames_processed, elapsed_s = self._run_chunked_inference(
                cap=cap,
                writer=writer,
                detected_path=detected_path,
                video_path=video_path,
                filename=filename,
                start_dt=start_dt,
                end_dt=end_dt,
                job=job,
                t_start_processing=t_start_processing,
                total_frames=total_frames,
                fps=fps,
                stride=stride,
                paired_db=paired_db,
            )
            self._raise_if_cancelled(job.id)
            writer.release()
            del writer
            writer = None
            import gc
            gc.collect()

            # Transcode raw OpenCV output to web-compatible H.264
            h264_transcoded = False
            temp_transcode = detected_path + ".transcoding.tmp"
            try:
                import imageio_ffmpeg, subprocess
                ffmpeg_exe = imageio_ffmpeg.get_ffmpeg_exe()
                cmd = [
                    ffmpeg_exe, "-y", "-i", staging_path,
                    "-c:v", "libx264", "-pix_fmt", "yuv420p",
                    "-movflags", "+faststart",
                    temp_transcode
                ]
                res = subprocess.run(cmd, capture_output=True)
                if res.returncode == 0 and os.path.isfile(temp_transcode) and os.path.getsize(temp_transcode) > 0:
                    if os.path.isfile(detected_path):
                        try:
                            os.remove(detected_path)
                        except OSError:
                            pass
                    os.replace(temp_transcode, detected_path)
                    h264_transcoded = True
            except Exception as error:
                print(f"[WORKER WARN] H.264 transcode failed for {filename}: {error}")
            finally:
                if os.path.isfile(temp_transcode):
                    try:
                        os.remove(temp_transcode)
                    except OSError:
                        pass

            if h264_transcoded:
                # Successfully created H.264 video at detected_path. Remove raw staging video.
                for _ in range(5):
                    try:
                        if os.path.isfile(staging_path):
                            os.remove(staging_path)
                        break
                    except OSError:
                        time.sleep(0.3)
            else:
                # Fallback: promote staging raw video directly to detected_path
                if os.path.isfile(detected_path):
                    try:
                        os.remove(detected_path)
                    except OSError:
                        pass
                os.replace(staging_path, detected_path)

            DB.mark_job_completed(job.id, frames_processed, total_frames, elapsed_s)
            self._update_persisted_queue_status(
                job.id, filename, 100.0, total_frames, total_frames, "COMPLETED", video_path
            )
            write_detection_status_json({
                "job_id": job.id,
                "video_filename": filename,
                "status": "COMPLETED",
                "paired_sensor_database": paired_db.name if paired_db else None,
                "captured_at": datetime.datetime.utcnow().isoformat() + "Z",
            })
        except AnalysisCancelled:
            if writer is not None:
                try:
                    writer.release()
                except Exception:
                    pass
                del writer
                writer = None
            if staging_path and os.path.isfile(staging_path):
                try:
                    os.remove(staging_path)
                except OSError:
                    pass
            write_detection_status_json({
                "job_id": job.id,
                "video_filename": filename,
                "status": "CANCELLED",
                "paired_sensor_database": paired_db.name if paired_db else None,
                "captured_at": datetime.datetime.utcnow().isoformat() + "Z",
            })
            DB.cancel_processing_job(job.id)
            self._update_persisted_queue_status(
                job.id, filename, None, 0, total_frames, "CANCELLED", video_path
            )
            print(f"[WORKER] Analysis cancelled by user: {filename}")
        except Exception as error:
            if writer is not None:
                try:
                    writer.release()
                except Exception:
                    pass
                del writer
                writer = None
            if staging_path and os.path.isfile(staging_path):
                try:
                    os.remove(staging_path)
                except OSError:
                    pass
            write_detection_status_json({
                "job_id": job.id,
                "video_filename": filename,
                "status": "FAILED",
                "error": str(error),
                "paired_sensor_database": paired_db.name if paired_db else None,
                "captured_at": datetime.datetime.utcnow().isoformat() + "Z",
            })
            DB.mark_job_failed(job.id, str(error))
            self._update_persisted_queue_status(
                job.id, filename, None, 0, total_frames, "FAILED", video_path
            )
            raise
        finally:
            if cap is not None:
                cap.release()
            if writer is not None:
                writer.release()
            if staging_path and os.path.isfile(staging_path):
                try:
                    os.remove(staging_path)
                except OSError as error:
                    print(f"[WORKER WARN] Could not remove incomplete detection video: {error}")
            if os.path.isfile(detected_path):
                sz_mb = os.path.getsize(detected_path) / 1024 / 1024
                print(f"[LOCAL STORE] Saved annotated detection video: {detected_path} ({sz_mb:.2f} MB)")
            self.current_job_id = None

        self.current_progress_pct = 100.0

    @staticmethod
    def _raise_if_cancelled(job_id: int) -> None:
        if DB.is_job_cancelled(job_id):
            raise AnalysisCancelled("Video analysis was cancelled by the user.")
        if is_queue_paused():
            print(f"[WORKER] Analysis paused at user request (job #{job_id}). Waiting for resume...")
            while is_queue_paused():
                if DB.is_job_cancelled(job_id):
                    raise AnalysisCancelled("Video analysis was cancelled by the user.")
                time.sleep(0.4)
            print(f"[WORKER] Analysis resumed (job #{job_id}).")

    def _update_persisted_queue_status(
        self,
        job_id: Optional[int],
        filename: Optional[str],
        pct: Optional[float],
        frame_idx: int,
        total_frames: int,
        status_str: str,
        video_path: str,
    ) -> None:
        try:
            from local_store import read_detection_status_json, update_queue_status_json
            is_proc = status_str == "PROCESSING"
            is_comp = status_str == "COMPLETED"
            detection_status = read_detection_status_json()
            active_detection = (
                detection_status
                if is_proc and detection_status and detection_status.get("job_id") == job_id
                else None
            )
            now_iso = datetime.datetime.utcnow().isoformat() + "Z"
            update_queue_status_json({
                "updated_at": now_iso,
                "job_id": job_id,
                "video_filename": filename,
                "source_item_id": f"file-{hashlib.sha256(os.path.normcase(os.path.abspath(video_path)).encode('utf-8')).hexdigest()[:20]}",
                "status": status_str,
                "progress_percent": 100.0 if is_comp else (round(pct, 1) if (is_proc and pct is not None) else None),
                "frames": f"{total_frames} / {total_frames}" if (is_comp and total_frames) else (f"{frame_idx} / {total_frames}" if is_proc else "—"),
                "created_at": now_iso if is_proc else None,
                "completed_at": now_iso if is_comp else None,
                "active_detection": active_detection,
            })
        except Exception as error:
            print(f"[QUEUE WARN] Could not update queue status for {filename}: {error}")

    def _run_chunked_inference(
        self,
        cap,
        writer,
        detected_path,
        video_path,
        filename,
        start_dt,
        end_dt,
        job,
        t_start_processing,
        total_frames,
        fps,
        stride,
        paired_db: Optional[Path] = None,
    ):
        fps = fps if fps > 0 else 20.0
        frame_ranges = self._chunk_frame_ranges(total_frames, fps, self.cfg.chunk_minutes)
        chunk_metrics_results = []
        chunk_bird_records = []
        chunk_summaries = []
        frame_idx = 0
        frames_processed = 0
        dt = stride / fps
        video_ended = False

        print(f"[WORKER] Video: {filename} | Total Frames: {total_frames} @ {fps:.1f} FPS")

        for chunk_index, (first_frame, last_frame) in enumerate(frame_ranges, start=1):
            chunk_start = start_dt + datetime.timedelta(seconds=first_frame / fps)
            chunk_end = min(end_dt, start_dt + datetime.timedelta(seconds=last_frame / fps))
            self.behavior_engine.reset_chunk()
            print(
                f"[WORKER] >>> Processing interval {chunk_index}: "
                f"{chunk_start.strftime('%Y-%m-%d %H:%M:%S')} – {chunk_end.strftime('%H:%M:%S')}"
            )

            while self.running and frame_idx < last_frame:
                if frame_idx % 25 == 0:
                    self._raise_if_cancelled(job.id)
                ret, frame = cap.read()
                if not ret:
                    video_ended = True
                    break

                frame_out = None
                annotated = None
                if frame_idx % stride == 0:
                    frame_out = self.tracker.process_frame(frame, frame_idx, fps)
                    self.behavior_engine.process_frame(frame_out, dt)
                    frames_processed += 1
                    if writer is not None:
                        annotated = self.tracker.annotate_frame(
                            frame,
                            frame_out,
                            live_behaviors=self.behavior_engine.get_live_bird_behaviors(),
                        )
                        writer.write(annotated)

                frame_idx += 1
                if frame_out is not None and (
                    frames_processed == 1 or frames_processed % 25 == 0
                ):
                    self.current_progress_pct = (frame_idx / total_frames) * 100.0
                    DB.update_job_progress(job.id, frame_idx, total_frames)
                    bird_count = len(frame_out.birds)
                    identified_count = sum(
                        bird.bird_label != "Chicken" for bird in frame_out.birds
                    )
                    rooster_count = sum(
                        bird.class_name == "Rooster" for bird in frame_out.birds
                    )
                    paired_name = paired_db.name if paired_db else None
                    captured_at = datetime.datetime.utcnow().isoformat() + "Z"
                    current_sensor = None
                    try:
                        sensor_info = read_sensor_db_status(paired_db, filename, limit_recent=1)
                        if sensor_info.get("available"):
                            current_sensor = sensor_info.get("current")
                    except Exception:
                        pass
                    write_detection_status_json({
                        "job_id": job.id,
                        "video_filename": filename,
                        "status": "PROCESSING",
                        "frame_idx": frame_idx,
                        "total_frames": total_frames,
                        "bird_count": bird_count,
                        "identified_count": identified_count,
                        "rooster_count": rooster_count,
                        "paired_sensor_database": paired_name,
                        "sensor_data": current_sensor,
                        "captured_at": captured_at,
                    })
                    self._update_persisted_queue_status(
                        job.id, filename, self.current_progress_pct, frame_idx,
                        total_frames, "PROCESSING", video_path
                    )
                    if annotated is not None:
                        try:
                            preview_width = min(640, annotated.shape[1])
                            preview_height = max(
                                1,
                                round(annotated.shape[0] * preview_width / annotated.shape[1]),
                            )
                            preview = cv2.resize(
                                annotated,
                                (preview_width, preview_height),
                                interpolation=cv2.INTER_AREA,
                            )
                            encoded, image_buffer = cv2.imencode(
                                ".jpg", preview, [cv2.IMWRITE_JPEG_QUALITY, 70]
                            )
                            if encoded:
                                write_live_detection_frame(image_buffer.tobytes())
                            else:
                                print("[WORKER WARN] Could not encode live detection preview as JPEG.")
                        except (OSError, cv2.error) as error:
                            print(f"[WORKER WARN] Could not update live detection preview: {error}")
                if frame_idx % 200 == 0:
                    print(f"[PROGRESS] Frame {frame_idx}/{total_frames} ({self.current_progress_pct:.1f}%)")

            if not self.running:
                raise RuntimeError("Video analysis was stopped before completion")
            self._raise_if_cancelled(job.id)
            DB.update_job_progress(job.id, frame_idx, total_frames)

            actual_chunk_end = start_dt + datetime.timedelta(seconds=frame_idx / fps) if video_ended else chunk_end
            summary = self.behavior_engine.compute_chunk_summary()
            sensors = self._pull_sensor_averages_for_range(chunk_start, actual_chunk_end, paired_db=paired_db)
            chunk_record = {
                "date_slot": chunk_start.strftime("%Y-%m-%d"),
                "hour_slot": chunk_start.strftime("%H:00"),
                "chunk_index": chunk_index,
                "chunk_start": chunk_start,
                "chunk_end": actual_chunk_end,
                **sensors,
                "unique_birds_tracked": summary.unique_birds,
                "avg_birds_in_frame": summary.avg_birds_present,
                "flock_mobility_px_s": summary.flock_mobility_px_s,
                # 1. Reduced Feeding Behavior
                "feeding_time_total_s": summary.feeding_time_total_s,
                "feeding_bouts": summary.feeding_bouts,
                "reduced_feeding_events": summary.reduced_feeding_events,
                "reduced_eating_events": summary.reduced_eating_events,
                "reduced_eating_index": summary.reduced_eating_index,
                # 2. Reduced Drinking Behavior
                "drinking_time_total_s": summary.drinking_time_total_s,
                "drinking_bouts": summary.drinking_bouts,
                "drinking_frequency_per_bird": summary.drinking_frequency_per_bird,
                "reduced_drinking_events": summary.reduced_drinking_events,
                # 3. Prolonged Low Activity
                "inactivity_time_total_s": summary.inactivity_time_total_s,
                "inactivity_pct": summary.inactivity_pct,
                "prolonged_low_activity_events": summary.prolonged_low_activity_events,
                "lethargic_birds_flagged": summary.lethargic_birds_flagged,
                # 4. Social Isolation
                "social_isolation_events": summary.social_isolation_events,
                "feather_pecking_events": summary.feather_pecking_events,
                "agitation_score": summary.agitation_score,
            }
            chunk_metrics_results.append(chunk_record)
            chunk_bird_records.append(summary.bird_records)
            chunk_summaries.append(summary)

            if video_ended:
                end_dt = actual_chunk_end
                break

        if not chunk_metrics_results:
            raise RuntimeError(f"No frames could be analyzed in {filename}")

        # ── Save analysis report for the annotated output video ───────────────
        stem = Path(filename).stem
        path_suffix = hashlib.sha256(str(Path(video_path).resolve()).encode("utf-8")).hexdigest()[:10]
        results_path = write_results_json(f"{stem}_{path_suffix}", {
            "job_id": job.id,
            "source_video": filename,
            "source_path": video_path,
            "detected_video": str(detected_path) if detected_path else None,
            "processed_at": datetime.datetime.now().isoformat(),
            "window": {
                "start": start_dt.isoformat(),
                "end": end_dt.isoformat(),
            },
            "chunks": chunk_metrics_results,
            "bird_records": chunk_bird_records,
        })
        print(f"[LOCAL STORE] Saved detection results JSON: {results_path}")

        # Persist exact frame-by-frame behavior bouts & detection tracking for manual verification
        try:
            from local_store import RESULTS_DIR
            frame_logs_dir = RESULTS_DIR / "frame_logs"
            frame_logs_dir.mkdir(parents=True, exist_ok=True)
            all_behavior_events = []
            all_detection_tracking = []
            all_bird_records = []
            all_identity_transfers = []
            for idx_s, s in enumerate(chunk_summaries):
                chunk_first_frame = frame_ranges[idx_s][0] if idx_s < len(frame_ranges) else 0
                chunk_offset_s = chunk_first_frame / fps if fps > 0 else 0.0
                for ev in (getattr(s, "behavior_events", []) or []):
                    ev_copy = dict(ev)
                    if ev_copy.get("start_frame") is not None and fps > 0:
                        ev_copy["start_s"] = round(float(ev_copy["start_frame"]) / fps, 1)
                        ev_copy["end_s"] = round(float(ev_copy.get("end_frame", ev_copy["start_frame"])) / fps, 1)
                        ev_copy["duration_s"] = round(max(0.1, ev_copy["end_s"] - ev_copy["start_s"]), 1)
                    elif chunk_offset_s > 0:
                        ev_copy["start_s"] = round(float(ev_copy.get("start_s", 0.0)) + chunk_offset_s, 1)
                        ev_copy["end_s"] = round(float(ev_copy.get("end_s", 0.0)) + chunk_offset_s, 1)
                    all_behavior_events.append(ev_copy)
                for dt_row in (getattr(s, "detection_tracking", []) or []):
                    dt_copy = dict(dt_row)
                    if dt_copy.get("frame_number") is not None and fps > 0:
                        dt_copy["elapsed_s"] = round(float(dt_copy["frame_number"]) / fps, 1)
                    elif chunk_offset_s > 0:
                        dt_copy["elapsed_s"] = round(float(dt_copy.get("elapsed_s", 0.0)) + chunk_offset_s, 1)
                    all_detection_tracking.append(dt_copy)
                for tr in (getattr(s, "identity_transfers", []) or []):
                    tr_copy = dict(tr)
                    sf = int(tr_copy.get("start_frame") or 0)
                    ef = max(sf, int(tr_copy.get("end_frame") or sf))
                    if fps > 0:
                        tr_copy["first_start_s"] = round(float(sf) / fps, 1)
                        tr_copy["last_end_s"] = round(float(ef) / fps, 1)
                    bouts_norm = []
                    for bt in (tr_copy.get("bouts") or []):
                        bt_copy = dict(bt)
                        if bt_copy.get("start_frame") is not None and fps > 0:
                            bt_copy["start_s"] = round(float(bt_copy["start_frame"]) / fps, 1)
                            bt_copy["end_s"] = round(float(bt_copy.get("end_frame", bt_copy["start_frame"])) / fps, 1)
                            bt_copy["duration_s"] = round(max(0.1, bt_copy["end_s"] - bt_copy["start_s"]), 1)
                        bouts_norm.append(bt_copy)
                    tr_copy["bouts"] = bouts_norm
                    all_identity_transfers.append(tr_copy)
                all_bird_records.extend(getattr(s, "bird_records", []) or [])
            env_readings_payload = []
            for cm in chunk_metrics_results:
                if cm.get("sensor_data_available") or (cm.get("temp_avg_c") or 0) > 0 or (cm.get("humidity_avg_pct") or 0) > 0:
                    c_start = cm.get("chunk_start")
                    ts_str = c_start.strftime("%Y-%m-%d %H:%M:%S") if hasattr(c_start, "strftime") else str(c_start or start_dt.isoformat())
                    env_readings_payload.append({
                        "timestamp": ts_str,
                        "temperature_c": round(float(cm.get("temp_avg_c") or 0.0), 1),
                        "humidity_pct": round(float(cm.get("humidity_avg_pct") or 0.0), 1),
                        "ammonia_ppm": round(float(cm.get("ammonia_ppm_avg") or 0.0), 5),
                        "sound_db": round(float(cm.get("sound_db_avg") or 0.0), 1),
                    })
            log_video_name = str(getattr(job, "video_filename", "") or filename)
            frame_log_path = frame_logs_dir / f"{log_video_name}.json"
            frame_log_payload = {
                "video": log_video_name,
                "fps": round(float(fps), 2),
                "total_frames": int(total_frames),
                "start_time": start_dt.isoformat(),
                "end_time": end_dt.isoformat(),
                "behavior_events": all_behavior_events,
                "detection_tracking": all_detection_tracking,
                "bird_records": all_bird_records,
                "environment_readings": env_readings_payload,
                "identity_transfers": all_identity_transfers,
            }
            frame_log_path.write_text(json.dumps(frame_log_payload), encoding="utf-8")
            print(f"[LOCAL STORE] Saved frame-by-frame verification log: {frame_log_path} ({len(all_behavior_events)} events, {len(all_detection_tracking)} frames, {len(all_identity_transfers)} identity transfers)")
            # Also upload frame-by-frame log + paired sensors.sqlite via Vercel /api/sync with 3x retry so
            # chickensee.vercel.app reflects every newly processed video in real time without any git push.
            try:
                _project_root = Path(__file__).resolve().parent.parent
                sync_url = (os.getenv("VERCEL_SYNC_URL") or "").strip()
                sync_secret = (os.getenv("SYNC_SECRET") or "").strip()
                if not (sync_url and sync_secret):
                    for env_file in (_project_root / "agent" / ".env", _project_root / ".env.local", _project_root / ".env"):
                        if env_file.is_file():
                            for line in env_file.read_text(encoding="utf-8", errors="ignore").splitlines():
                                if "=" in line and not line.strip().startswith("#"):
                                    k, v = line.split("=", 1)
                                    k, v = k.strip(), v.strip().strip('"').strip("'")
                                    if k == "VERCEL_SYNC_URL" and not sync_url:
                                        sync_url = v
                                    elif k == "SYNC_SECRET" and not sync_secret:
                                        sync_secret = v
                if sync_url and sync_secret:
                    import urllib.request as _urlreq
                    import urllib.parse as _urlparse

                    def _upload_with_retry(target_name: str, payload_bytes: bytes, content_type: str, folder: Optional[str] = None, put_timeout: int = 90) -> bool:
                        last_err: Optional[Exception] = None
                        for attempt in range(1, 4):
                            try:
                                headers = {
                                    "user-agent": "ChickenSee-Worker/1.0",
                                    "x-sync-secret": sync_secret,
                                    "x-filename": _urlparse.quote(target_name),
                                    "x-action": "get-upload-url",
                                }
                                if folder:
                                    headers["x-folder"] = _urlparse.quote(folder)
                                sign_req = _urlreq.Request(sync_url, data=b"", method="POST", headers=headers)
                                with _urlreq.urlopen(sign_req, timeout=25) as _sresp:
                                    up_info = json.loads(_sresp.read().decode("utf-8"))
                                up_url = up_info.get("uploadUrl")
                                if not up_url:
                                    raise RuntimeError("Missing uploadUrl from /api/sync")
                                put_req = _urlreq.Request(
                                    up_url,
                                    data=payload_bytes,
                                    method="PUT",
                                    headers={
                                        "user-agent": "ChickenSee-Worker/1.0",
                                        "content-type": content_type,
                                        "content-length": str(len(payload_bytes)),
                                        "x-upsert": "true",
                                    },
                                )
                                with _urlreq.urlopen(put_req, timeout=put_timeout) as _uresp:
                                    print(f"[CLOUD SYNC] Uploaded {up_info.get('storagePath')} ({_uresp.status}, attempt {attempt})")
                                    return True
                            except Exception as exc:
                                last_err = exc
                                if attempt < 3:
                                    backoff = 2 * attempt
                                    print(f"[CLOUD SYNC RETRY] {target_name} attempt {attempt} failed ({exc}); retrying in {backoff}s...")
                                    time.sleep(backoff)
                        print(f"[CLOUD SYNC WARN] Failed to upload {target_name} after 3 attempts: {last_err}")
                        return False

                    _upload_with_retry(
                        f"frame_log_{log_video_name}.json",
                        frame_log_path.read_bytes(),
                        "application/json",
                        put_timeout=90,
                    )

                    # Also upload tiny (~2 KB) behavior_summary sidecar so /api/behavior-results
                    # never has to download 3.2 MB frame_logs (saves >99.9% Supabase Cached Egress)
                    behavior_summary_bytes = json.dumps({
                        "video": log_video_name,
                        "fps": round(float(fps), 2),
                        "total_frames": int(total_frames),
                        "start_time": start_dt.isoformat(),
                        "end_time": end_dt.isoformat(),
                        "bird_records": all_bird_records,
                        "environment_readings": env_readings_payload,
                    }).encode("utf-8")
                    _upload_with_retry(
                        f"behavior_summary_{log_video_name}.json",
                        behavior_summary_bytes,
                        "application/json",
                        put_timeout=30,
                    )

                    # Also upload paired sensors.sqlite + tiny (~0.5 KB) sensor_summary sidecar
                    if paired_db and Path(paired_db).is_file() and Path(paired_db).name.lower() == "sensors.sqlite":
                        _sess_folder = Path(paired_db).parent.name
                        _upload_with_retry(
                            "sensors.sqlite",
                            Path(paired_db).read_bytes(),
                            "application/octet-stream",
                            folder=_sess_folder,
                            put_timeout=120,
                        )
                        try:
                            import sqlite3 as _sq
                            _sc = _sq.connect(str(paired_db))
                            _row = _sc.execute(
                                "SELECT COUNT(*), AVG(temperature), AVG(humidity), AVG(ammonia_ppm), AVG(sound_db), "
                                "MIN(temperature), MAX(temperature), MIN(humidity), MAX(humidity), "
                                "MIN(ammonia_ppm), MAX(ammonia_ppm), MIN(sound_db), MAX(sound_db) FROM sensor_logs"
                            ).fetchone()
                            _rec = None
                            try:
                                _rec = _sc.execute("SELECT video_file, started_at, ended_at, frame_count, duration_seconds FROM recording LIMIT 1").fetchone()
                            except Exception:
                                pass
                            _sc.close()
                            if _row and (_row[0] or 0) > 0:
                                _t_avg = round(float(_row[1]), 1) if _row[1] is not None else None
                                _h_avg = round(float(_row[2]), 1) if _row[2] is not None else None
                                _thi = round(_t_avg - (0.55 - 0.0055 * _h_avg) * (_t_avg - 14.5), 1) if (_t_avg is not None and _h_avg is not None) else None
                                _sum_obj = {
                                    "totalReadings": int(_row[0]),
                                    "avgTemperature": _t_avg,
                                    "avgHumidity": _h_avg,
                                    "avgAmmoniaPpm": round(float(_row[3]), 5) if _row[3] is not None else None,
                                    "avgSoundDb": round(float(_row[4]), 1) if _row[4] is not None else None,
                                    "minTemperature": round(float(_row[5]), 1) if _row[5] is not None else None,
                                    "maxTemperature": round(float(_row[6]), 1) if _row[6] is not None else None,
                                    "minHumidity": round(float(_row[7]), 1) if _row[7] is not None else None,
                                    "maxHumidity": round(float(_row[8]), 1) if _row[8] is not None else None,
                                    "minAmmoniaPpm": round(float(_row[9]), 5) if _row[9] is not None else None,
                                    "maxAmmoniaPpm": round(float(_row[10]), 5) if _row[10] is not None else None,
                                    "minSoundDb": round(float(_row[11]), 1) if _row[11] is not None else None,
                                    "maxSoundDb": round(float(_row[12]), 1) if _row[12] is not None else None,
                                    "thi": _thi,
                                    "videoFile": str(_rec[0]) if (_rec and _rec[0]) else None,
                                    "startedAt": str(_rec[1]) if (_rec and _rec[1]) else None,
                                    "endedAt": str(_rec[2]) if (_rec and _rec[2]) else None,
                                    "frameCount": int(_rec[3]) if (_rec and _rec[3] is not None) else None,
                                    "durationSeconds": float(_rec[4]) if (_rec and _rec[4] is not None) else None,
                                }
                                _upload_with_retry(
                                    f"sensor_summary_{_sess_folder}.json",
                                    json.dumps(_sum_obj).encode("utf-8"),
                                    "application/json",
                                    put_timeout=30,
                                )
                        except Exception as _ss_err:
                            print(f"[CLOUD SYNC WARN] Could not upload sensor_summary sidecar: {_ss_err}")
            except Exception as up_err:
                print(f"[CLOUD SYNC WARN] Could not upload frame log via /api/sync: {up_err}")
        except Exception as fl_err:
            print(f"[LOCAL STORE WARN] Could not save frame-by-frame log: {fl_err}")

        # Persist results to SQLite/SQLAlchemy database
        DB.save_30m_metrics(job.id, chunk_metrics_results, chunk_bird_records)
        elapsed_s = time.time() - t_start_processing

        print(f"\n[WORKER SUCCESS] Successfully processed hourly block: {filename}")
        print(f"                Elapsed Time: {elapsed_s:.1f}s | Inferred Frames: {frames_processed}")
        print(f"                Analysis intervals: {len(chunk_summaries)}")
        for index, summary in enumerate(chunk_summaries, start=1):
            print(
                f"                Interval {index}: {summary.unique_birds} birds | "
                f"Inactivity: {summary.inactivity_pct:.1f}% | "
                f"Pecking: {summary.feather_pecking_events}"
            )
        return frames_processed, elapsed_s

    @staticmethod
    def _build_unique_output_stem(filename: str, video_path: Optional[str] = None) -> str:
        """
        Builds a unique output stem so multiple camera session folders containing 'video.mp4'
        each produce their own distinct '*_detected.mp4' file instead of overwriting a single file.
        """
        stem = Path(filename).stem
        if not video_path:
            return stem
        try:
            resolved = Path(video_path).resolve()
            parent_name = resolved.parent.name
            generic_parents = {"data", "videos", "test", "cam01", "cam02", "chicks", "agent"}
            if parent_name and parent_name.lower() not in generic_parents:
                clean_parent = re.sub(r"[^a-zA-Z0-9_-]+", "_", parent_name).strip("_")
                if clean_parent and not stem.lower().startswith(clean_parent.lower()):
                    return f"{clean_parent}_{stem}"
            if stem.lower() in {"video", "recording", "clip", "output", "stream"}:
                short_hash = hashlib.sha256(str(resolved).encode("utf-8")).hexdigest()[:8]
                return f"{stem}_{short_hash}"
        except Exception:
            pass
        return stem

    def _open_detected_writer(
        self,
        filename: str,
        width: int,
        height: int,
        fps: float,
        stride: int,
        target_date: Optional[datetime.date] = None,
        video_path: Optional[str] = None,
    ) -> Tuple[Optional[cv2.VideoWriter], Optional[str], Optional[str]]:
        """Writes to a staging file inside a date-formatted folder so sync only sees a completed annotated video."""
        date_dir = get_dated_videos_dir(target_date)
        stem = self._build_unique_output_stem(filename, video_path)
        out_path = str(date_dir / f"{stem}_detected.mp4")
        staging_path = str(date_dir / f"{stem}_detected.processing.mp4")
        if os.path.isfile(staging_path):
            os.remove(staging_path)
        write_fps = max(5.0, (fps or 20.0) / max(1, stride))
        size = (max(2, width), max(2, height))
        for codec in ("mp4v", "XVID", "avc1"):
            writer = cv2.VideoWriter(
                staging_path, cv2.VideoWriter_fourcc(*codec), write_fps, size
            )
            if writer.isOpened():
                print(f"[RECORDER] Writing annotated video to date folder ({date_dir.name}): {staging_path} ({size[0]}x{size[1]} @ {write_fps:.1f}fps, {codec})")
                return writer, out_path, staging_path
            writer.release()
            if os.path.isfile(staging_path):
                os.remove(staging_path)
        print("[RECORDER WARN] Could not open VideoWriter for annotated output.")
        return None, None, None


def _acquire_worker_singleton_lock():
    """
    OS-level non-blocking lock on analytics/.worker.lock so two analytics.worker
    processes can NEVER run simultaneously and overwrite each other's job progress.
    """
    lock_path = Path(__file__).resolve().parent / ".worker.lock"
    lock_fp = open(lock_path, "a+")
    try:
        if os.name == "nt":
            import msvcrt
            lock_fp.seek(0)
            msvcrt.locking(lock_fp.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(lock_fp.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        lock_fp.seek(0)
        lock_fp.truncate()
        lock_fp.write(str(os.getpid()))
        lock_fp.flush()
        return lock_fp
    except OSError:
        lock_fp.close()
        return None


def main():
    lock_fp = _acquire_worker_singleton_lock()
    if lock_fp is None:
        print("[WORKER] Another analytics.worker instance is already running (lock held). Exiting duplicate.")
        sys.exit(0)
    try:
        worker = ZampenAnalyticsWorker()
        worker.start_daemon()
    finally:
        try:
            if os.name == "nt":
                import msvcrt
                lock_fp.seek(0)
                msvcrt.locking(lock_fp.fileno(), msvcrt.LK_UNLCK, 1)
            lock_fp.close()
        except Exception:
            pass


if __name__ == "__main__":
    main()