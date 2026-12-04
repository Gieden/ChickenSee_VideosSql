"""Shared local paths for annotated detection videos and result files."""

import os
import json
import shutil
import threading
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from datetime import datetime, date
from typing import Any, Optional


def _configured_local_root() -> str:
    project_root = Path(__file__).resolve().parent
    fallback = (project_root / "local-storage").resolve()

    def _try_path(p_str: str) -> Optional[str]:
        if not p_str:
            return None
        norm = p_str.replace("\\", "/").strip()
        # Standardize legacy external ChickenSee_Local_Storage or relative local-storage to <project_root>/local-storage
        if norm in ("./local-storage", "local-storage") or norm.endswith("/ChickenSee_Local_Storage"):
            fallback.mkdir(parents=True, exist_ok=True)
            return str(fallback)
        try:
            p = Path(p_str).expanduser()
            if not p.is_absolute():
                p = (project_root / p).resolve()
            p.mkdir(parents=True, exist_ok=True)
            return str(p.resolve())
        except Exception:
            return None

    configured = os.getenv("CHICKENSEE_LOCAL_STORAGE")
    if configured:
        resolved = _try_path(configured)
        if resolved:
            return resolved

    agent_env = Path(__file__).resolve().parent / "agent" / ".env"
    if agent_env.is_file():
        for line in agent_env.read_text(encoding="utf-8").splitlines():
            key, separator, value = line.partition("=")
            if separator and key.strip() == "CHICKENSEE_LOCAL_STORAGE":
                resolved = _try_path(value.strip().strip('"').strip("'"))
                if resolved:
                    return resolved

    try:
        fallback.mkdir(parents=True, exist_ok=True)
    except Exception:
        pass
    return str(fallback)


LOCAL_ROOT = Path(_configured_local_root())
VIDEOS_DIR = LOCAL_ROOT / "videos"
RESULTS_DIR = LOCAL_ROOT / "results"
_QUEUE_STATUS_LOCK = threading.Lock()
_QUEUE_HEARTBEAT_INTERVAL_SECONDS = 5


def ensure_dirs() -> None:
    VIDEOS_DIR.mkdir(parents=True, exist_ok=True)
    RESULTS_DIR.mkdir(parents=True, exist_ok=True)


def is_queue_paused() -> bool:
    """Return True if the detection queue has been paused by the user."""
    try:
        return (RESULTS_DIR / ".queue_paused").is_file()
    except OSError:
        return False


def set_queue_paused(paused: bool) -> bool:
    """Persist the detection queue pause state across worker and API processes."""
    ensure_dirs()
    flag_path = RESULTS_DIR / ".queue_paused"
    if paused:
        flag_path.write_text("paused\n", encoding="utf-8")
        return True
    try:
        flag_path.unlink(missing_ok=True)
    except OSError:
        pass
    return False


def json_default(obj: Any):
    if isinstance(obj, (datetime, date)):
        return obj.isoformat()
    if isinstance(obj, Path):
        return str(obj)
    if isinstance(obj, set):
        return list(obj)
    return str(obj)


def write_results_json(stem: str, payload: dict) -> Path:
    ensure_dirs()
    path = RESULTS_DIR / f"{stem}_results.json"
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, indent=2, default=json_default)
    return path


def write_queue_status_json(payload: dict) -> Path:
    ensure_dirs()
    path = RESULTS_DIR / "queue_status.json"
    with _QUEUE_STATUS_LOCK:
        try:
            existing = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            existing = None
        if isinstance(existing, dict):
            previous = {key: value for key, value in existing.items() if key != "updated_at"}
            current = {key: value for key, value in payload.items() if key != "updated_at"}
            try:
                updated_at = datetime.fromisoformat(
                    str(existing["updated_at"]).replace("Z", "+00:00")
                )
                if updated_at.tzinfo is None:
                    updated_at = updated_at.replace(tzinfo=datetime.now().astimezone().tzinfo)
                heartbeat_age = max(0, (
                    datetime.now().astimezone() - updated_at.astimezone()
                ).total_seconds())
            except (KeyError, TypeError, ValueError):
                heartbeat_age = _QUEUE_HEARTBEAT_INTERVAL_SECONDS
            if (
                previous == current
                and 0 <= heartbeat_age < _QUEUE_HEARTBEAT_INTERVAL_SECONDS
            ):
                return path
        _write_json_atomically(path, payload)
    return path


def write_detection_status_json(payload: dict) -> Path:
    ensure_dirs()
    path = RESULTS_DIR / "detection_status.json"
    _write_json_atomically(path, payload)
    return path


def read_detection_status_json() -> Optional[dict]:
    path = RESULTS_DIR / "detection_status.json"
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    if not isinstance(payload, dict):
        return None
    return payload


def write_live_detection_frame(image_bytes: bytes) -> Path:
    ensure_dirs()
    path = RESULTS_DIR / "live_detection.jpg"
    temp_path = path.with_suffix(".jpg.tmp")
    temp_path.write_bytes(image_bytes)
    last_error = None
    for attempt in range(8):
        try:
            os.replace(temp_path, path)
            last_error = None
            break
        except PermissionError as error:
            last_error = error
            if attempt == 7:
                raise
            time.sleep(0.025 * (attempt + 1))
    if last_error is not None:
        raise last_error
    return path


def _write_json_atomically(path: Path, payload: dict) -> None:
    with _json_file_lock(path):
        _write_json_atomically_unlocked(path, payload)


@contextmanager
def _json_file_lock(path: Path):
    lock_path = path.with_suffix(path.suffix + ".lock")
    lock_fd = None
    try:
        for _ in range(100):
            try:
                lock_fd = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
                break
            except (FileExistsError, PermissionError):
                try:
                    if time.time() - lock_path.stat().st_mtime > 10:
                        lock_path.unlink()
                        continue
                except FileNotFoundError:
                    continue
                time.sleep(0.02)
        if lock_fd is None:
            raise TimeoutError(f"Could not acquire JSON write lock: {lock_path}")
        yield
    finally:
        if lock_fd is not None:
            os.close(lock_fd)
            try:
                lock_path.unlink()
            except FileNotFoundError:
                pass


def _write_json_atomically_unlocked(path: Path, payload: dict) -> None:
    # Use a unique temporary file so the final replace is atomic.
    fd, temp_name = tempfile.mkstemp(
        prefix=f".{path.name}.",
        suffix=".tmp",
        dir=path.parent,
    )
    temp_path = Path(temp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, indent=2, default=json_default)
            fh.flush()
            os.fsync(fh.fileno())
        replace_error = None
        for attempt in range(60):
            try:
                os.replace(temp_path, path)
                replace_error = None
                break
            except PermissionError as error:
                replace_error = error
                if attempt == 59:
                    break
                time.sleep(min(0.2, 0.025 * (attempt + 1)))
        if replace_error is not None:
            # Some Windows sync clients keep the destination open without
            # delete sharing. Keep the worker alive and refresh the snapshot.
            print(f"[LOCAL STORE WARN] Atomic replace blocked for {path}; using direct write.")
            with path.open("w", encoding="utf-8") as fh:
                json.dump(payload, fh, indent=2, default=json_default)
                fh.flush()
                os.fsync(fh.fileno())
    finally:
        if temp_path.exists():
            temp_path.unlink()


def update_queue_status_json(payload: dict) -> Path:
    RESULTS_DIR.mkdir(parents=True, exist_ok=True)
    path = RESULTS_DIR / "queue_status.json"
    with _QUEUE_STATUS_LOCK:
        with _json_file_lock(path):
            try:
                existing = json.loads(path.read_text(encoding="utf-8"))
                if not isinstance(existing, dict):
                    existing = {}
            except (OSError, json.JSONDecodeError):
                existing = {}

            summary = existing.get("summary")
            if not isinstance(summary, dict):
                summary = {status.lower(): 0 for status in (
                    "PROCESSING", "QUEUED", "WAITING", "COMPLETED", "FAILED", "CANCELLED"
                )}
            else:
                summary = dict(summary)

            items = existing.get("items")
            items = [dict(item) for item in items if isinstance(item, dict)] if isinstance(items, list) else []
            job_id = payload.get("job_id")
            video_filename = payload.get("video_filename")
            source_item_id = payload.get("source_item_id")
            status = payload.get("status")
            if job_id is not None and status:
                item_id = f"job-{job_id}"
                item_index = next(
                    (
                        index for index, item in enumerate(items)
                        if item.get("item_id") in (item_id, source_item_id)
                    ),
                    None,
                )
                previous_status = items[item_index].get("status") if item_index is not None else None
                item = items[item_index] if item_index is not None else {"item_id": item_id}
                created_at = item.get("created_at") or payload.get("created_at") or payload.get("updated_at")
                completed_at = payload.get("completed_at") if status == "COMPLETED" else item.get("completed_at")
                if status == "COMPLETED" and not completed_at:
                    completed_at = payload.get("updated_at")
                progress_val = payload.get("progress_percent")
                if status == "COMPLETED" and progress_val is None:
                    progress_val = 100.0
                frames_val = payload.get("frames")
                if not frames_val or (status == "COMPLETED" and frames_val == "—"):
                    frames_val = item.get("frames", "—")
                item.update({
                    "item_id": item_id,
                    "video_filename": video_filename,
                    "status": status,
                    "progress_percent": progress_val,
                    "frames": frames_val,
                    "created_at": created_at,
                    "completed_at": completed_at,
                })
                if item_index is None:
                    items.insert(0, item)
                elif status == "PROCESSING" and item_index > 0:
                    items.insert(0, items.pop(item_index))
                # Ensure no stale ghost item remains in PROCESSING when a newer job is active or finished
                for other in items:
                    if other.get("item_id") != item_id and other.get("status") == "PROCESSING":
                        other["status"] = "COMPLETED" if other.get("progress_percent") == 100 else "CANCELLED"
                if previous_status != status:
                    if previous_status:
                        previous_key = previous_status.lower()
                        summary[previous_key] = max(0, summary.get(previous_key, 0) - 1)
                    current_key = status.lower()
                    summary[current_key] = summary.get(current_key, 0) + 1

            summary = {
                state: sum(str(item.get("status", "")).lower() == state for item in items)
                for state in ("processing", "queued", "waiting", "completed", "failed", "cancelled")
            }
            active_item = next((item for item in items if item.get("status") == "PROCESSING"), None)
            result = {
                **existing,
                "updated_at": payload.get("updated_at"),
                "is_queueing": sum(summary.get(status, 0) for status in ("processing", "queued", "waiting")) > 0,
                "active_video": active_item.get("video_filename") if active_item else None,
                "active_progress": active_item.get("progress_percent") if active_item else None,
                "active_frames": active_item.get("frames") if active_item else None,
                "active_detection": (
                    payload.get("active_detection", existing.get("active_detection"))
                    if active_item else None
                ),
                "summary": summary,
                "items": items,
            }
            _write_json_atomically_unlocked(path, result)
    return path


def get_dated_videos_dir(target_date: Optional[date] = None) -> Path:
    """Returns the dated subfolder inside VIDEOS_DIR for the given date (formatted YYYY-MM-DD, defaults to today)."""
    d = target_date or datetime.now().date()
    folder_name = d.strftime("%Y-%m-%d")
    date_dir = VIDEOS_DIR / folder_name
    date_dir.mkdir(parents=True, exist_ok=True)
    return date_dir


def copy_video_locally(
    src: str,
    dest_name: Optional[str] = None,
    target_date: Optional[date] = None,
) -> Optional[Path]:
    """Copies a finished video into the local dated videos folder."""
    if not src or not os.path.isfile(src):
        return None
    ensure_dirs()
    dest_dir = get_dated_videos_dir(target_date)
    dest = dest_dir / (dest_name or Path(src).name)
    shutil.copy2(src, dest)
    return dest


def copy_result_file(src: str) -> Optional[Path]:
    if not src or not os.path.isfile(src):
        return None
    ensure_dirs()
    dest = RESULTS_DIR / Path(src).name
    shutil.copy2(src, dest)
    return dest


ensure_dirs()
