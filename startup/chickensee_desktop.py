import json
import os
import queue
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
import tkinter as tk
from tkinter import filedialog, messagebox, ttk
import webbrowser

try:
    import ctypes
    ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("ChickenSee.ControlCenter.App")
except Exception:
    pass

try:
    from PIL import Image, ImageTk
except ImportError:
    Image = None
    ImageTk = None

import psutil

if __package__:
    from .configuration import (
        AGENT_DIR,
        DEFAULT_STORAGE_ROOT,
        PROJECT_ROOT,
        read_agent_settings,
        validate_agent_settings,
        write_agent_settings,
        write_watch_directories,
    )
else:
    from configuration import (
        AGENT_DIR,
        DEFAULT_STORAGE_ROOT,
        PROJECT_ROOT,
        read_agent_settings,
        validate_agent_settings,
        write_agent_settings,
        write_watch_directories,
    )

if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))


HEALTH_URL = "http://127.0.0.1:8000/health"
QUEUE_URL = "http://127.0.0.1:8000/queue"
REFRESH_INTERVAL_MS = 2000
POWERSHELL = "powershell.exe"

COLORS = {
    "background":     "#0d0f17",         # Deep midnight background
    "surface":        "#151824",         # Rich dark card surface
    "surface_alt":    "#1a1e2e",         # Secondary/table alternate surface
    "surface_raised": "#202538",         # Elevated cards, inputs, dropdowns
    "ink":            "#f1f5f9",         # High contrast crisp white
    "ink_dim":        "#94a3b8",         # Secondary slate
    "muted":          "#56627a",         # Muted labels/placeholders
    "primary":        "#6366f1",         # Modern Indigo/Electric Violet (replacing harsh orange)
    "primary_dark":   "#4f46e5",         # Pressed indigo
    "primary_hover":  "#818cf8",         # Hover soft indigo
    "primary_soft":   "#1e1f3d",         # Subtle tinted indigo background
    "primary_glow":   "#312e81",         # Focus and active borders
    "green":          "#10b981",         # Emerald green
    "green_hover":    "#059669",
    "green_soft":     "#062e20",         # Tinted emerald badge background
    "green_text":     "#34d399",         # High-legibility emerald text
    "red":            "#ef4444",         # Coral red
    "red_hover":      "#dc2626",
    "red_soft":       "#2d1014",         # Tinted red badge background
    "red_text":       "#f87171",         # High-legibility red text
    "amber":          "#f59e0b",         # Amber/gold
    "amber_soft":     "#2b1f07",         # Tinted amber badge background
    "amber_text":     "#fbbf24",         # High-legibility amber text
    "blue_soft":      "#0c283f",         # Tinted sky blue card background
    "blue_text":      "#38bdf8",         # High-legibility sky blue text
    "purple_soft":    "#241442",         # Tinted violet card background
    "purple_text":    "#c084fc",         # High-legibility violet text
    "border":         "#23293d",         # Clean subtle structural border
    "border_active":  "#6366f1",         # Active border
    "header_bg":      "#090b12",         # Sleek dark header
    "soft_blue":      "#1e1f3d",         # Backward-compatibility alias
}

SUPERVISOR_SCRIPT = Path("startup") / "run-chickensee.ps1"


def find_service_processes() -> Dict[str, List[int]]:
    matches: Dict[str, List[int]] = {
        "sync-agent": [],
        "analytics-api": [],
        "analytics-worker": [],
        "sensor-streamer": [],
        "supervisor": [],
    }
    for process in psutil.process_iter(["pid", "name", "cmdline"]):
        try:
            name = (process.info["name"] or "").lower()
            command = " ".join(process.info["cmdline"] or []).lower()
        except (psutil.AccessDenied, psutil.NoSuchProcess, psutil.ZombieProcess):
            continue

        if name in ("node.exe", "node") and "watcher.js" in command:
            matches["sync-agent"].append(process.info["pid"])
        elif name.startswith("python") and "-m analytics.api" in command:
            matches["analytics-api"].append(process.info["pid"])
        elif name.startswith("python") and "-m analytics.worker" in command:
            matches["analytics-worker"].append(process.info["pid"])
        elif name.startswith("python") and "sensor_live_streamer.py" in command:
            matches["sensor-streamer"].append(process.info["pid"])
        elif "run-chickensee.ps1" in command:
            matches["supervisor"].append(process.info["pid"])
    return matches


def start_supervisor(
    project_root: Path = PROJECT_ROOT,
    storage_root: Path = DEFAULT_STORAGE_ROOT,
) -> subprocess.Popen:
    script_path = project_root / SUPERVISOR_SCRIPT
    if not script_path.is_file():
        raise FileNotFoundError(f"ChickenSee startup supervisor not found: {script_path}")
    log_dir = storage_root.expanduser() / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    launch_log = log_dir / "startup-launch.log"
    with launch_log.open("a", encoding="utf-8") as output:
        return subprocess.Popen(
            [
                POWERSHELL,
                "-NoProfile",
                "-WindowStyle",
                "Hidden",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(script_path),
            ],
            cwd=project_root,
            stdout=output,
            stderr=subprocess.STDOUT,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )


def capture_service_processes() -> Dict[str, List[Tuple[psutil.Process, float]]]:
    procs = find_service_processes()
    captured: Dict[str, List[Tuple[psutil.Process, float]]] = {
        category: [] for category in procs.keys()
    }
    for category, pids in procs.items():
        for pid in pids:
            try:
                process = psutil.Process(pid)
                captured[category].append((process, process.create_time()))
            except (psutil.AccessDenied, psutil.NoSuchProcess, psutil.ZombieProcess):
                continue
    return captured


def stop_processes_after_signal(
    targets: Dict[str, List[Tuple[psutil.Process, float]]],
    graceful_timeout_s: float = 1.0,
) -> bool:
    """Immediately force-stop all ChickenSee service processes.

    On Windows, terminate() (SIGTERM) may be ignored for several seconds by
    Python/Node processes.  We therefore collect every target PID and all of
    their child PIDs first, then issue kill() (TerminateProcess) on all of
    them in one pass — no graceful wait, no sequential per-process timeouts.
    This keeps the total stop time well under one second.
    """

    def _kill_tree(proc: psutil.Process) -> None:
        """Kill a process and all its descendants, ignoring errors."""
        try:
            children = proc.children(recursive=True)
        except Exception:
            children = []
        for child in children:
            try:
                child.kill()
            except (psutil.AccessDenied, psutil.NoSuchProcess, psutil.ZombieProcess):
                pass
        try:
            proc.kill()
        except (psutil.AccessDenied, psutil.NoSuchProcess, psutil.ZombieProcess):
            pass

    # Collect all process objects across every category
    all_procs: List[psutil.Process] = []
    supervisor_procs: List[psutil.Process] = []
    for name, group in targets.items():
        for proc, _ in group:
            all_procs.append(proc)
            if name == "supervisor":
                supervisor_procs.append(proc)

    # Kill supervisors first so they cannot respawn children
    for proc in supervisor_procs:
        _kill_tree(proc)

    # Kill remaining service processes
    for proc in all_procs:
        if proc not in supervisor_procs:
            _kill_tree(proc)

    # Brief pause then wait for all PIDs to disappear (no rescan of system processes)
    if all_procs:
        try:
            psutil.wait_procs(all_procs, timeout=0.5)
        except Exception:
            pass

    return True


def request_stop(
    storage_root: Path,
    supervisor_pids: List[int],
    agent_dir: Path = AGENT_DIR,
) -> None:
    timestamp = datetime.now().isoformat()
    storage_roots = {storage_root}
    supervisor_state = agent_dir / ".supervisor-state.json"
    if supervisor_state.is_file():
        state = json.loads(supervisor_state.read_text(encoding="utf-8-sig"))
        if state.get("process_id") in supervisor_pids:
            storage_roots.add(Path(state["storage_root"]))
    stop_files = [agent_dir / ".stop-request"]
    stop_files.extend(root / "logs" / "stop-request" for root in storage_roots)
    for stop_file in stop_files:
        stop_file.parent.mkdir(parents=True, exist_ok=True)
        stop_file.write_text(timestamp, encoding="utf-8")


def format_queue_progress(status: str, progress_percent: Optional[float]) -> str:
    if progress_percent is None:
        return "Waiting" if status in ("QUEUED", "WAITING") else "—"
    return f"{max(0.0, min(float(progress_percent), 100.0)):.1f}%"


class ChickenSeeDesktop:
    def __init__(self, root: tk.Tk):
        self.root = root
        self.root.title("ChickenSee Control Center")
        self.root.geometry("1050x760")
        self.root.minsize(900, 650)
        self.root.configure(bg=COLORS["background"])
        self.root.protocol("WM_DELETE_WINDOW", self.root.destroy)
        self._apply_window_icon()
        self.events: "queue.Queue[tuple]" = queue.Queue()
        self.refresh_in_progress = False
        self.refresh_pending = False
        self.active_job_id: Optional[int] = None
        self.cancel_in_progress = False
        self.starting_services = False
        self.stopping_services = False
        self.settings = read_agent_settings()
        self._configure_styles()
        self._build_layout()
        self._load_settings_into_form()
        # Immediately reflect any already-running processes so the buttons are
        # correct from the very first frame (e.g. after a laptop reboot with
        # autostart enabled, services are running before the GUI opens).
        try:
            _initial_procs = find_service_processes()
            self._update_power_buttons(_initial_procs)
            # If services are not running yet when Control Center opens on boot, auto-start the supervisor
            if not any(_initial_procs.get(k) for k in ("sync-agent", "analytics-api", "analytics-worker", "supervisor")):
                try:
                    storage_root = Path(str(self.settings.get("storage_root") or DEFAULT_STORAGE_ROOT))
                    start_supervisor(PROJECT_ROOT, storage_root)
                except Exception:
                    pass
        except Exception:
            pass
        self._refresh_status()
        self.root.after(250, self._drain_events)
        self.root.after(REFRESH_INTERVAL_MS, self._schedule_refresh)

    def _configure_styles(self) -> None:
        style = ttk.Style(self.root)
        style.theme_use("clam")

        # Configure Combobox popdown listbox via option database for dark mode
        self.root.option_add("*ComboboxListbox.background", COLORS["surface_raised"])
        self.root.option_add("*ComboboxListbox.foreground", COLORS["ink"])
        self.root.option_add("*ComboboxListbox.selectBackground", COLORS["primary_soft"])
        self.root.option_add("*ComboboxListbox.selectForeground", COLORS["ink"])
        self.root.option_add("*TCombobox*Listbox.background", COLORS["surface_raised"])
        self.root.option_add("*TCombobox*Listbox.foreground", COLORS["ink"])
        self.root.option_add("*TCombobox*Listbox.selectBackground", COLORS["primary_soft"])
        self.root.option_add("*TCombobox*Listbox.selectForeground", COLORS["ink"])
        self.root.option_add("*TCombobox*Listbox.relief", "flat")
        self.root.option_add("*TCombobox*Listbox.borderWidth", "0")

        style.configure("TFrame", background=COLORS["background"])
        style.configure("Surface.TFrame", background=COLORS["surface"])
        style.configure(
            "TLabel",
            background=COLORS["background"],
            foreground=COLORS["ink"],
            font=("Segoe UI", 10),
        )
        style.configure(
            "Title.TLabel",
            background=COLORS["header_bg"],
            foreground=COLORS["ink"],
            font=("Segoe UI Semibold", 23),
        )
        style.configure(
            "Subtitle.TLabel",
            background=COLORS["background"],
            foreground=COLORS["ink_dim"],
            font=("Segoe UI", 10),
        )
        style.configure(
            "Card.TLabel",
            background=COLORS["surface"],
            foreground=COLORS["ink"],
            font=("Segoe UI", 10),
        )
        style.configure(
            "TButton",
            padding=(14, 8),
            font=("Segoe UI Semibold", 10),
            borderwidth=0,
            focuscolor="none",
            background=COLORS["surface_raised"],
            foreground=COLORS["ink"],
        )
        style.map(
            "TButton",
            background=[("active", COLORS["border"])],
            foreground=[("active", COLORS["ink"])],
        )
        style.configure(
            "Primary.TButton",
            background=COLORS["primary"],
            foreground="#ffffff",
            padding=(16, 9),
            font=("Segoe UI Semibold", 10),
            focuscolor="none",
        )
        style.map(
            "Primary.TButton",
            background=[("active", COLORS["primary_hover"]), ("disabled", COLORS["border"])],
            foreground=[("disabled", COLORS["muted"]), ("active", "#ffffff")],
        )
        style.configure(
            "Secondary.TButton",
            background=COLORS["surface_raised"],
            foreground=COLORS["ink"],
            bordercolor=COLORS["border"],
            borderwidth=1,
            relief="solid",
            padding=(14, 7),
            font=("Segoe UI Semibold", 9),
            focuscolor="none",
        )
        style.map("Secondary.TButton", background=[("active", COLORS["border"])])
        style.configure(
            "Cancel.TButton",
            background=COLORS["red_soft"],
            foreground=COLORS["red_text"],
            bordercolor=COLORS["red"],
            borderwidth=1,
            relief="solid",
            padding=(12, 6),
            font=("Segoe UI Semibold", 9),
            focuscolor="none",
        )
        style.map(
            "Cancel.TButton",
            background=[("active", COLORS["red_hover"]), ("disabled", COLORS["surface"])],
            foreground=[("active", "#ffffff"), ("disabled", COLORS["muted"])],
        )
        style.configure(
            "Start.TButton",
            background=COLORS["green_soft"],
            foreground=COLORS["green_text"],
            bordercolor=COLORS["green"],
            borderwidth=1,
            relief="solid",
            padding=(14, 7),
            font=("Segoe UI Semibold", 9),
            focuscolor="none",
        )
        style.map(
            "Start.TButton",
            background=[
                ("disabled", COLORS["surface"]),
                ("active", COLORS["green"]),
            ],
            foreground=[
                ("disabled", COLORS["muted"]),
                ("active", "#ffffff"),
            ],
            bordercolor=[
                ("disabled", COLORS["surface_raised"]),
                ("active", COLORS["green_hover"]),
            ],
        )
        style.configure(
            "Stop.TButton",
            background=COLORS["red_soft"],
            foreground=COLORS["red_text"],
            bordercolor=COLORS["red"],
            borderwidth=1,
            relief="solid",
            padding=(14, 7),
            font=("Segoe UI Semibold", 9),
            focuscolor="none",
        )
        style.map(
            "Stop.TButton",
            background=[
                ("disabled", COLORS["surface"]),
                ("active", COLORS["red"]),
            ],
            foreground=[
                ("disabled", COLORS["muted"]),
                ("active", "#ffffff"),
            ],
            bordercolor=[
                ("disabled", COLORS["surface_raised"]),
                ("active", COLORS["red_hover"]),
            ],
        )
        style.configure(
            "StartDisabled.TButton",
            background=COLORS["surface"],
            foreground=COLORS["muted"],
            bordercolor=COLORS["surface_raised"],
            borderwidth=1,
            relief="solid",
            padding=(14, 7),
            font=("Segoe UI Semibold", 9),
            focuscolor="none",
        )
        style.configure(
            "StopDisabled.TButton",
            background=COLORS["surface"],
            foreground=COLORS["muted"],
            bordercolor=COLORS["surface_raised"],
            borderwidth=1,
            relief="solid",
            padding=(14, 7),
            font=("Segoe UI Semibold", 9),
            focuscolor="none",
        )
        style.configure("TNotebook", background=COLORS["background"], borderwidth=0)
        style.configure(
            "TNotebook.Tab",
            padding=(22, 11),
            background=COLORS["surface"],
            foreground=COLORS["ink_dim"],
            font=("Segoe UI Semibold", 10),
            focuscolor="none",
            borderwidth=0,
        )
        style.map(
            "TNotebook.Tab",
            background=[("selected", COLORS["background"])],
            foreground=[("selected", COLORS["primary"])],
        )
        style.configure(
            "TLabelframe",
            background=COLORS["surface"],
            bordercolor=COLORS["border"],
            relief="solid",
            borderwidth=1,
        )
        style.configure(
            "TLabelframe.Label",
            background=COLORS["surface"],
            foreground=COLORS["ink_dim"],
            font=("Segoe UI Semibold", 10),
        )
        style.configure(
            "Treeview",
            background=COLORS["surface"],
            fieldbackground=COLORS["surface"],
            foreground=COLORS["ink"],
            bordercolor=COLORS["border"],
            borderwidth=0,
            rowheight=36,
            font=("Segoe UI", 10),
        )
        style.configure(
            "Treeview.Heading",
            background=COLORS["surface_raised"],
            foreground=COLORS["ink_dim"],
            font=("Segoe UI Semibold", 9),
            relief="flat",
            borderwidth=0,
            padding=(12, 10),
        )
        style.map("Treeview.Heading", background=[("active", COLORS["border"])])
        style.map(
            "Treeview",
            background=[("selected", COLORS["primary_soft"])],
            foreground=[("selected", COLORS["primary_hover"])],
        )
        style.configure(
            "Horizontal.TProgressbar",
            troughcolor=COLORS["surface_raised"],
            background=COLORS["primary"],
            bordercolor=COLORS["border"],
            lightcolor=COLORS["primary"],
            darkcolor=COLORS["primary_dark"],
            relief="flat",
            borderwidth=0,
            thickness=6,
        )
        style.configure(
            "TEntry",
            fieldbackground=COLORS["surface_raised"],
            foreground=COLORS["ink"],
            insertcolor=COLORS["ink"],
            bordercolor=COLORS["border"],
            selectbackground=COLORS["primary_soft"],
            selectforeground=COLORS["primary_hover"],
        )
        style.configure(
            "TCombobox",
            fieldbackground=COLORS["surface_raised"],
            foreground=COLORS["ink"],
            background=COLORS["surface_raised"],
            selectbackground=COLORS["primary_soft"],
            selectforeground=COLORS["ink"],
            arrowcolor=COLORS["ink"],
            bordercolor=COLORS["border"],
            darkcolor=COLORS["surface_raised"],
            lightcolor=COLORS["surface_raised"],
        )
        style.map(
            "TCombobox",
            fieldbackground=[
                ("readonly", COLORS["surface_raised"]),
                ("disabled", COLORS["surface"]),
                ("focus", COLORS["surface_raised"]),
                ("!disabled", COLORS["surface_raised"]),
            ],
            background=[
                ("readonly", COLORS["surface_raised"]),
                ("disabled", COLORS["surface"]),
                ("!disabled", COLORS["surface_raised"]),
            ],
            foreground=[
                ("readonly", COLORS["ink"]),
                ("disabled", COLORS["muted"]),
                ("!disabled", COLORS["ink"]),
            ],
            selectbackground=[
                ("readonly", COLORS["surface_raised"]),
                ("!disabled", COLORS["surface_raised"]),
            ],
            selectforeground=[
                ("readonly", COLORS["ink"]),
                ("!disabled", COLORS["ink"]),
            ],
            arrowcolor=[
                ("readonly", COLORS["ink"]),
                ("!disabled", COLORS["ink"]),
            ],
        )
        style.configure(
            "TScrollbar",
            background=COLORS["surface_raised"],
            troughcolor=COLORS["surface"],
            arrowcolor=COLORS["ink_dim"],
            borderwidth=0,
            relief="flat",
        )
        style.map("TScrollbar", background=[("active", COLORS["border"])])
        style.configure(
            "TRadiobutton",
            background=COLORS["background"],
            foreground=COLORS["ink_dim"],
            font=("Segoe UI", 9),
            focuscolor="none",
        )
        style.map(
            "TRadiobutton",
            foreground=[("selected", COLORS["primary"]), ("active", COLORS["ink"])],
        )
        style.configure(
            "TCheckbutton",
            background=COLORS["surface"],
            foreground=COLORS["ink"],
            font=("Segoe UI", 10),
            focuscolor="none",
        )

    def _apply_window_icon(self) -> None:
        icon_ico = PROJECT_ROOT / "favicon.ico"
        icon_png = Path(__file__).resolve().parent / "favicon_logo256.png"
        if not icon_ico.is_file():
            icon_ico = Path(__file__).resolve().parent / "favicon.ico"
        if not icon_png.is_file():
            icon_png = PROJECT_ROOT / "favicon.png"

        if icon_ico.is_file():
            try:
                self.root.iconbitmap(default=str(icon_ico))
            except Exception:
                try:
                    self.root.iconbitmap(str(icon_ico))
                except Exception:
                    pass

        if icon_png.is_file():
            try:
                if Image and ImageTk:
                    # Provide multi-resolution icons for crystal-clear titlebar and taskbar rendering
                    pil_master = Image.open(icon_png).convert("RGBA")
                    self._icon_photos = [
                        ImageTk.PhotoImage(pil_master.resize((size, size), Image.Resampling.LANCZOS))
                        for size in (16, 24, 32, 48, 64, 128)
                    ]
                    self.root.iconphoto(True, *self._icon_photos)
                else:
                    self._icon_photo = tk.PhotoImage(file=str(icon_png))
                    self.root.iconphoto(True, self._icon_photo)
            except Exception:
                pass

    def _build_layout(self) -> None:
        # Dark header strip
        header = tk.Frame(
            self.root,
            bg=COLORS["header_bg"],
            padx=24,
            pady=16,
        )
        header.pack(fill="x")
        heading = tk.Frame(header, bg=COLORS["header_bg"])
        heading.pack(side="left", fill="x", expand=True)

        brand_row = tk.Frame(heading, bg=COLORS["header_bg"])
        brand_row.pack(side="left", fill="x")

        self._header_logo_photo = None
        logo_candidates = [
            Path(__file__).resolve().parent / "favicon_badge.png",
            Path(__file__).resolve().parent / "favicon_logo256.png",
            PROJECT_ROOT / "favicon.png",
        ]
        logo_path = next((p for p in logo_candidates if p.is_file()), None)
        if logo_path and Image and ImageTk:
            try:
                logo_raw = Image.open(logo_path).convert("RGBA")
                logo_img = logo_raw.resize((48, 48), Image.Resampling.LANCZOS)
                self._header_logo_photo = ImageTk.PhotoImage(logo_img)
                logo_label = tk.Label(
                    brand_row,
                    image=self._header_logo_photo,
                    bg=COLORS["header_bg"],
                    bd=0,
                )
                logo_label.pack(side="left", padx=(0, 16))
            except Exception:
                pass

        titles = tk.Frame(brand_row, bg=COLORS["header_bg"])
        titles.pack(side="left")
        tk.Label(
            titles,
            text="ChickenSee",
            bg=COLORS["header_bg"],
            fg=COLORS["ink"],
            font=("Segoe UI Semibold", 22),
        ).pack(anchor="w")
        tk.Label(
            titles,
            text="Video analysis and sync at a glance",
            bg=COLORS["header_bg"],
            fg=COLORS["ink_dim"],
            font=("Segoe UI", 10),
        ).pack(anchor="w", pady=(3, 0))
        self.header_status = tk.Label(
            header,
            text="● Checking system…",
            bg=COLORS["primary_soft"],
            fg=COLORS["primary"],
            font=("Segoe UI Semibold", 9),
            padx=14,
            pady=8,
        )
        self.header_status.pack(side="right", anchor="center")

        # Custom Segmented Navigation Bar
        nav_container = tk.Frame(self.root, bg=COLORS["header_bg"], padx=24)
        nav_container.pack(fill="x")

        self.tab_buttons: Dict[str, tk.Label] = {}
        self.tab_indicators: Dict[str, tk.Frame] = {}
        self.pages: Dict[str, tk.Frame] = {}
        self.active_tab = "dashboard"

        tab_items = [
            ("dashboard", "Dashboard", "📊"),
            ("sensors", "Data Sensors", "📡"),
            ("queue", "Queue", "⚡"),
            ("setup", "Setup & Settings", "⚙"),
        ]

        for tab_id, label_text, icon in tab_items:
            tab_frame = tk.Frame(nav_container, bg=COLORS["header_bg"], cursor="hand2")
            tab_frame.pack(side="left", padx=(0, 4))

            tab_btn = tk.Label(
                tab_frame,
                text=f"{icon}  {label_text}",
                bg=COLORS["header_bg"],
                fg=COLORS["ink_dim"],
                font=("Segoe UI Semibold", 10),
                padx=18,
                pady=11,
                cursor="hand2",
            )
            tab_btn.pack(side="top")

            indicator = tk.Frame(tab_frame, bg=COLORS["header_bg"], height=3)
            indicator.pack(side="bottom", fill="x")

            self.tab_buttons[tab_id] = tab_btn
            self.tab_indicators[tab_id] = indicator

            for w in (tab_frame, tab_btn, indicator):
                w.bind("<Button-1>", lambda e, tid=tab_id: self._switch_tab(tid))
                w.bind("<Enter>", lambda e, tid=tab_id: self._on_tab_hover(tid, True))
                w.bind("<Leave>", lambda e, tid=tab_id: self._on_tab_hover(tid, False))

        # Thin divider below navigation
        nav_divider = tk.Frame(self.root, bg=COLORS["border"], height=1)
        nav_divider.pack(fill="x")

        # Page Container
        self.page_container = tk.Frame(self.root, bg=COLORS["background"], padx=24, pady=20)
        self.page_container.pack(fill="both", expand=True)

        self.dashboard = tk.Frame(self.page_container, bg=COLORS["background"])
        self.sensors_page = tk.Frame(self.page_container, bg=COLORS["background"])
        self.queue_page = tk.Frame(self.page_container, bg=COLORS["background"])
        self.setup = tk.Frame(self.page_container, bg=COLORS["background"])

        self.pages["dashboard"] = self.dashboard
        self.pages["sensors"] = self.sensors_page
        self.pages["queue"] = self.queue_page
        self.pages["setup"] = self.setup

        # Notebook compatibility object
        class _TabsCompat:
            def __init__(self, parent):
                self.parent = parent
            def select(self, target=None):
                if target is None:
                    return self.parent.pages.get(self.parent.active_tab)
                for tid, page in self.parent.pages.items():
                    if target in (tid, page):
                        self.parent._switch_tab(tid)
                        return
        self.tabs = _TabsCompat(self)

        self._build_dashboard()
        self._build_sensors_page()
        self._build_queue()
        self._build_setup()

        # Activate initial tab
        self._switch_tab("dashboard")

    def _switch_tab(self, tab_id: str) -> None:
        self.active_tab = tab_id
        for tid, page in self.pages.items():
            if tid == tab_id:
                page.pack(fill="both", expand=True)
            else:
                page.pack_forget()

        for tid, btn in self.tab_buttons.items():
            indicator = self.tab_indicators[tid]
            if tid == tab_id:
                btn.configure(fg=COLORS["ink"])
                indicator.configure(bg=COLORS["primary"])
            else:
                btn.configure(fg=COLORS["ink_dim"])
                indicator.configure(bg=COLORS["header_bg"])

    def _on_tab_hover(self, tab_id: str, is_hover: bool) -> None:
        if tab_id == self.active_tab:
            return
        btn = self.tab_buttons[tab_id]
        if is_hover:
            btn.configure(fg=COLORS["ink"])
        else:
            btn.configure(fg=COLORS["ink_dim"])


    def _build_dashboard(self) -> None:
        actions = ttk.Frame(self.dashboard)
        actions.pack(fill="x", pady=(0, 18))
        self.start_button = ttk.Button(
            actions,
            text="▶  Start ChickenSee",
            style="Start.TButton",
            command=self.start_services,
        )
        self.start_button.pack(side="left", padx=(0, 8))
        self.stop_button = ttk.Button(
            actions,
            text="■  Stop ChickenSee",
            style="Stop.TButton",
            command=self.stop_services,
            state="disabled",
        )
        self.stop_button.pack(side="left")
        ttk.Button(
            actions, text="Open API docs", style="Secondary.TButton", command=self.open_api_docs
        ).pack(side="right")
        ttk.Button(
            actions, text="Open logs", style="Secondary.TButton", command=self.open_logs
        ).pack(side="right", padx=(0, 8))
        ttk.Button(
            actions,
            text="Open videos",
            style="Secondary.TButton",
            command=self.open_videos_folder,
        ).pack(side="right", padx=(0, 8))

        cards = ttk.Frame(self.dashboard)
        cards.pack(fill="x")
        self.service_labels: Dict[str, tk.Label] = {}
        card_names = [
            ("sync-agent", "Folder watcher"),
            ("analytics-api", "Analytics API"),
            ("analytics-worker", "Video analyzer"),
        ]
        for index, (key, title) in enumerate(card_names):
            card = tk.Frame(
                cards,
                bg=COLORS["surface"],
                highlightbackground=COLORS["border"],
                highlightthickness=1,
                padx=20,
                pady=18,
            )
            card.grid(row=0, column=index, sticky="nsew", padx=(0 if index == 0 else 10, 0))
            cards.columnconfigure(index, weight=1)
            # Accent top border strip
            accent = tk.Frame(card, bg=COLORS["primary"], height=3)
            accent.pack(fill="x", pady=(0, 10))
            tk.Label(
                card,
                text=title.upper(),
                bg=COLORS["surface"],
                fg=COLORS["ink_dim"],
                font=("Segoe UI Semibold", 9),
            ).pack(anchor="w")
            label = tk.Label(
                card,
                text="Checking…",
                bg=COLORS["surface"],
                fg=COLORS["ink"],
                font=("Segoe UI Semibold", 16),
            )
            label.pack(anchor="w", pady=(8, 0))
            self.service_labels[key] = label

        active_card = tk.Frame(
            self.dashboard,
            bg=COLORS["surface"],
            highlightbackground=COLORS["primary_glow"],
            highlightthickness=1,
            padx=20,
            pady=16,
        )
        active_card.pack(fill="x", pady=(14, 14))
        tk.Label(
            active_card,
            text="CURRENT ANALYSIS",
            bg=COLORS["surface"],
            fg=COLORS["primary"],
            font=("Segoe UI Semibold", 9),
        ).pack(anchor="w")
        self.job_label = tk.Label(
            active_card,
            text="No active video",
            bg=COLORS["surface"],
            fg=COLORS["ink"],
            font=("Segoe UI Semibold", 14),
        )
        self.job_label.pack(anchor="w", pady=(6, 0))
        self.storage_label = tk.Label(
            active_card,
            text="",
            bg=COLORS["surface"],
            fg=COLORS["ink_dim"],
            font=("Segoe UI", 9),
            wraplength=900,
            justify="left",
        )
        self.storage_label.pack(anchor="w", pady=(4, 0))

        # Dashboard: Paired Sensors Overview Card
        sensor_card = tk.Frame(
            self.dashboard,
            bg=COLORS["surface"],
            highlightbackground=COLORS["border"],
            highlightthickness=1,
            padx=20,
            pady=16,
        )
        sensor_card.pack(fill="x", pady=(0, 14))

        s_head = tk.Frame(sensor_card, bg=COLORS["surface"])
        s_head.pack(fill="x")
        tk.Label(
            s_head,
            text="PAIRED DATA SENSORS (SQLITE)",
            bg=COLORS["surface"],
            fg=COLORS["primary"],
            font=("Segoe UI Semibold", 9),
        ).pack(side="left")
        self.dash_sensor_badge = tk.Label(
            s_head,
            text="●  STANDBY",
            bg=COLORS["primary_soft"],
            fg=COLORS["primary_hover"],
            font=("Segoe UI Semibold", 8),
            padx=8,
            pady=3,
        )
        self.dash_sensor_badge.pack(side="right")

        s_grid = tk.Frame(sensor_card, bg=COLORS["surface"])
        s_grid.pack(fill="x", pady=(10, 8))
        for col in range(4):
            s_grid.columnconfigure(col, weight=1)

        metric_items = [
            ("TEMP", "dash_temp_label", "-- °C"),
            ("HUMIDITY", "dash_humidity_label", "-- %"),
            ("AMMONIA", "dash_ammonia_label", "-- ppm"),
            ("HEAT STRESS", "dash_thi_label", "--"),
        ]
        for col_idx, (m_title, attr_name, default_val) in enumerate(metric_items):
            m_box = tk.Frame(s_grid, bg=COLORS["surface_raised"], padx=12, pady=10)
            m_box.grid(row=0, column=col_idx, sticky="nsew", padx=(0 if col_idx == 0 else 8, 0))
            tk.Label(
                m_box,
                text=m_title,
                bg=COLORS["surface_raised"],
                fg=COLORS["ink_dim"],
                font=("Segoe UI Semibold", 8),
            ).pack(anchor="w")
            lbl = tk.Label(
                m_box,
                text=default_val,
                bg=COLORS["surface_raised"],
                fg=COLORS["ink"],
                font=("Segoe UI Semibold", 13),
            )
            lbl.pack(anchor="w", pady=(3, 0))
            setattr(self, attr_name, lbl)

        s_bottom = tk.Frame(sensor_card, bg=COLORS["surface"])
        s_bottom.pack(fill="x")
        self.dash_sensor_detail = tk.Label(
            s_bottom,
            text="Detecting paired SQLite telemetry databases alongside video files…",
            bg=COLORS["surface"],
            fg=COLORS["ink_dim"],
            font=("Segoe UI", 9),
        )
        self.dash_sensor_detail.pack(side="left", anchor="w")
        ttk.Button(
            s_bottom,
            text="📡  Open sensor visualizer →",
            style="Secondary.TButton",
            command=lambda: self._switch_tab("sensors"),
        ).pack(side="right")

        test_card = tk.Frame(
            self.dashboard,
            bg=COLORS["surface"],
            highlightbackground=COLORS["border"],
            highlightthickness=1,
            padx=20,
            pady=16,
        )
        test_card.pack(fill="x", pady=(0, 16))

        t_head = tk.Frame(test_card, bg=COLORS["surface"])
        t_head.pack(fill="x", pady=(0, 10))
        tk.Label(
            t_head,
            text="QUICK VIDEO TEST",
            bg=COLORS["surface"],
            fg=COLORS["primary"],
            font=("Segoe UI Semibold", 9),
        ).pack(anchor="w")
        tk.Label(
            t_head,
            text="Copy a test video into a watched folder to verify detection pipeline and queue processing without altering the original.",
            bg=COLORS["surface"],
            fg=COLORS["ink_dim"],
            font=("Segoe UI", 9),
        ).pack(anchor="w", pady=(2, 0))

        test_row = tk.Frame(test_card, bg=COLORS["surface"])
        test_row.pack(fill="x")
        self.test_directory = tk.StringVar()
        self.test_directory_combo = ttk.Combobox(
            test_row,
            textvariable=self.test_directory,
            state="readonly",
        )
        self.test_directory_combo.pack(side="left", fill="x", expand=True, padx=(0, 12))
        ttk.Button(
            test_row,
            text="▶  Choose video & test",
            style="Primary.TButton",
            command=self.run_video_test,
        ).pack(side="right")

        # Activity log card
        log_card = tk.Frame(
            self.dashboard,
            bg=COLORS["surface"],
            highlightbackground=COLORS["border"],
            highlightthickness=1,
            padx=20,
            pady=16,
        )
        log_card.pack(fill="both", expand=True)

        l_head = tk.Frame(log_card, bg=COLORS["surface"])
        l_head.pack(fill="x", pady=(0, 10))
        tk.Label(
            l_head,
            text="●  ACTIVITY & SERVICE LOG",
            bg=COLORS["surface"],
            fg=COLORS["green_text"],
            font=("Segoe UI Semibold", 9),
        ).pack(side="left")
        tk.Label(
            l_head,
            text="Live events, edge worker updates, and detection status",
            bg=COLORS["surface"],
            fg=COLORS["ink_dim"],
            font=("Segoe UI", 9),
        ).pack(side="left", padx=(10, 0))

        self.activity = tk.Text(
            log_card,
            height=6,
            wrap="word",
            bg=COLORS["surface_raised"],
            fg=COLORS["ink_dim"],
            relief="flat",
            borderwidth=0,
            highlightthickness=1,
            highlightbackground=COLORS["border"],
            highlightcolor=COLORS["border_active"],
            font=("Consolas", 9),
            insertbackground=COLORS["ink"],
            state="disabled",
        )
        self.activity.pack(fill="both", expand=True)

    def _build_sensors_page(self) -> None:
        heading = tk.Frame(self.sensors_page, bg=COLORS["background"])
        heading.pack(fill="x", pady=(0, 14))

        title_box = tk.Frame(heading, bg=COLORS["background"])
        title_box.pack(side="left", fill="x", expand=True)

        tk.Label(
            title_box,
            text="Paired Data Sensors (SQLite)",
            bg=COLORS["background"],
            fg=COLORS["ink"],
            font=("Segoe UI Semibold", 18),
        ).pack(anchor="w")
        tk.Label(
            title_box,
            text="Real-time SQLite sensor telemetry & environmental intelligence synchronized with video recordings.",
            bg=COLORS["background"],
            fg=COLORS["ink_dim"],
            font=("Segoe UI", 10),
        ).pack(anchor="w", pady=(3, 0))

        h_actions = tk.Frame(heading, bg=COLORS["background"])
        h_actions.pack(side="right", anchor="n")

        ttk.Button(
            h_actions,
            text="📂  Open DB Folder",
            style="Secondary.TButton",
            command=self.open_sensor_db_folder,
        ).pack(side="right")

        ttk.Button(
            h_actions,
            text="🔄  Refresh Sensors",
            style="Secondary.TButton",
            command=self._refresh_status,
        ).pack(side="right", padx=(0, 8))

        # Pairing Status Banner Card
        banner = tk.Frame(
            self.sensors_page,
            bg=COLORS["surface"],
            highlightbackground=COLORS["border"],
            highlightthickness=1,
            padx=20,
            pady=14,
        )
        banner.pack(fill="x", pady=(0, 14))

        b_left = tk.Frame(banner, bg=COLORS["surface"])
        b_left.pack(side="left", fill="x", expand=True)

        self.sensors_video_title = tk.Label(
            b_left,
            text="🎬  No video actively paired",
            bg=COLORS["surface"],
            fg=COLORS["ink"],
            font=("Segoe UI Semibold", 12),
        )
        self.sensors_video_title.pack(anchor="w")

        self.sensors_db_title = tk.Label(
            b_left,
            text="💾  Database: Searching for paired SQLite database…",
            bg=COLORS["surface"],
            fg=COLORS["ink_dim"],
            font=("Segoe UI", 9),
        )
        self.sensors_db_title.pack(anchor="w", pady=(3, 0))

        self.sensors_db_path_label = tk.Label(
            b_left,
            text="",
            bg=COLORS["surface"],
            fg=COLORS["muted"],
            font=("Segoe UI", 8),
        )
        self.sensors_db_path_label.pack(anchor="w", pady=(2, 0))

        b_right = tk.Frame(banner, bg=COLORS["surface"])
        b_right.pack(side="right", anchor="center")

        self.sensors_sync_badge = tk.Label(
            b_right,
            text="●  SCANNING",
            bg=COLORS["amber_soft"],
            fg=COLORS["amber_text"],
            font=("Segoe UI Semibold", 9),
            padx=12,
            pady=6,
        )
        self.sensors_sync_badge.pack(side="right")

        # 4 Environmental Metric Gauge Cards Grid
        metrics_grid = tk.Frame(self.sensors_page, bg=COLORS["background"])
        metrics_grid.pack(fill="x", pady=(0, 14))

        for i in range(4):
            metrics_grid.columnconfigure(i, weight=1)

        self.sensor_cards = {}
        cards_def = [
            ("temp", "🌡 TEMPERATURE", COLORS["blue_text"], COLORS["blue_soft"]),
            ("humidity", "💧 HUMIDITY", COLORS["blue_text"], COLORS["blue_soft"]),
            ("ammonia", "🧪 AMMONIA (NH3)", COLORS["amber_text"], COLORS["amber_soft"]),
            ("thi", "☀️ HEAT STRESS (THI)", COLORS["purple_text"], COLORS["purple_soft"]),
        ]

        for idx, (cid, title, accent_color, accent_bg) in enumerate(cards_def):
            card = tk.Frame(
                metrics_grid,
                bg=COLORS["surface"],
                highlightbackground=COLORS["border"],
                highlightthickness=1,
                padx=16,
                pady=14,
            )
            card.grid(row=0, column=idx, sticky="nsew", padx=(0 if idx == 0 else 8, 0))

            c_top = tk.Frame(card, bg=COLORS["surface"])
            c_top.pack(fill="x")
            tk.Label(
                c_top,
                text=title,
                bg=COLORS["surface"],
                fg=COLORS["ink_dim"],
                font=("Segoe UI Semibold", 9),
            ).pack(side="left")

            badge = tk.Label(
                c_top,
                text="—",
                bg=accent_bg,
                fg=accent_color,
                font=("Segoe UI Semibold", 8),
                padx=6,
                pady=2,
            )
            badge.pack(side="right")

            val_label = tk.Label(
                card,
                text="--",
                bg=COLORS["surface"],
                fg=COLORS["ink"],
                font=("Segoe UI Semibold", 20),
            )
            val_label.pack(anchor="w", pady=(8, 4))

            sub_label = tk.Label(
                card,
                text="Awaiting SQLite readings",
                bg=COLORS["surface"],
                fg=COLORS["muted"],
                font=("Segoe UI", 8),
            )
            sub_label.pack(anchor="w")

            self.sensor_cards[cid] = {
                "val": val_label,
                "badge": badge,
                "sub": sub_label,
            }

        # Telemetry Log Records Table
        t_card = tk.Frame(
            self.sensors_page,
            bg=COLORS["surface"],
            highlightbackground=COLORS["border"],
            highlightthickness=1,
            padx=16,
            pady=12,
        )
        t_card.pack(fill="both", expand=True)

        t_head = tk.Frame(t_card, bg=COLORS["surface"])
        t_head.pack(fill="x", pady=(0, 8))

        tk.Label(
            t_head,
            text="LATEST PAIRED SENSOR LOG RECORDS (SQLITE)",
            bg=COLORS["surface"],
            fg=COLORS["primary"],
            font=("Segoe UI Semibold", 9),
        ).pack(side="left")

        self.sensor_records_summary = tk.Label(
            t_head,
            text="0 records loaded",
            bg=COLORS["surface"],
            fg=COLORS["ink_dim"],
            font=("Segoe UI", 9),
        )
        self.sensor_records_summary.pack(side="right")

        table_frame = tk.Frame(t_card, bg=COLORS["surface"])
        table_frame.pack(fill="both", expand=True)

        columns = ("time", "timestamp", "temp", "humidity", "ammonia", "sound", "thi", "stress")
        self.sensor_tree = ttk.Treeview(
            table_frame, columns=columns, show="headings", height=8
        )
        for key, label, width in (
            ("time", "Video Time / Elapsed", 130),
            ("timestamp", "Timestamp", 190),
            ("temp", "Temp (°C)", 90),
            ("humidity", "Humidity (%)", 90),
            ("ammonia", "Ammonia (ppm)", 110),
            ("sound", "Sound (dB) / Lux", 110),
            ("thi", "THI Index", 85),
            ("stress", "Heat Stress Level", 120),
        ):
            self.sensor_tree.heading(key, text=label)
            self.sensor_tree.column(key, width=width, anchor="w")

        self.sensor_tree.tag_configure("normal", foreground=COLORS["ink"])
        self.sensor_tree.tag_configure("moderate", foreground=COLORS["amber_text"])
        self.sensor_tree.tag_configure("severe", foreground=COLORS["red_text"])
        self.sensor_tree.tag_configure("emergency", foreground="#f43f5e", font=("Segoe UI Semibold", 9))

        s_scroll = ttk.Scrollbar(table_frame, orient="vertical", command=self.sensor_tree.yview)
        self.sensor_tree.configure(yscrollcommand=s_scroll.set)
        self.sensor_tree.pack(side="left", fill="both", expand=True)
        s_scroll.pack(side="right", fill="y")

    def _build_queue(self) -> None:
        heading = ttk.Frame(self.queue_page)
        heading.pack(fill="x")
        title = ttk.Frame(heading)
        title.pack(side="left", fill="x", expand=True)
        ttk.Label(title, text="Detection queue", font=("Segoe UI Semibold", 18)).pack(
            anchor="w"
        )
        ttk.Label(
            title,
            text="Videos are ordered by the analyzer’s oldest-first discovery. Waiting files do not show a fabricated percentage.",
            style="Subtitle.TLabel",
        ).pack(anchor="w", pady=(4, 0))
        ttk.Button(
            heading,
            text="Refresh now",
            style="Secondary.TButton",
            command=self._refresh_status,
        ).pack(side="right", anchor="n")

        current = tk.Frame(
            self.queue_page,
            bg=COLORS["surface"],
            highlightbackground=COLORS["border"],
            highlightthickness=1,
            padx=20,
            pady=16,
        )
        current.pack(fill="x", pady=(16, 14))

        meta_row = tk.Frame(current, bg=COLORS["surface"])
        meta_row.pack(fill="x")
        tk.Label(
            meta_row,
            text="CURRENT ANALYSIS",
            bg=COLORS["surface"],
            fg=COLORS["primary"],
            font=("Segoe UI Semibold", 9),
        ).pack(side="left")
        self.queue_status_badge = tk.Label(
            meta_row,
            text="●  IDLE",
            bg=COLORS["green_soft"],
            fg=COLORS["green_text"],
            font=("Segoe UI Semibold", 8),
            padx=10,
            pady=4,
        )
        self.queue_status_badge.pack(side="right")

        current_header = tk.Frame(current, bg=COLORS["surface"])
        current_header.pack(fill="x", pady=(6, 0))
        self.queue_active_label = tk.Label(
            current_header,
            text="No active analysis",
            bg=COLORS["surface"],
            fg=COLORS["ink"],
            font=("Segoe UI Semibold", 13),
        )
        self.queue_active_label.pack(side="left", anchor="w")
        self.cancel_analysis_button = ttk.Button(
            current_header,
            text="Cancel analysis",
            style="Cancel.TButton",
            command=self._cancel_active_analysis,
            state="disabled",
        )
        self.cancel_analysis_button.pack(side="right")

        self.queue_paused = False
        self.pause_in_progress = False
        self.pause_queue_button = ttk.Button(
            current_header,
            text="Pause queue",
            style="Secondary.TButton",
            command=self._toggle_pause_queue,
            state="disabled",
        )
        self.pause_queue_button.pack(side="right", padx=(0, 8))

        self.queue_progress = ttk.Progressbar(
            current, orient="horizontal", mode="determinate", maximum=100
        )
        self.queue_progress.pack(fill="x", pady=(10, 6))
        self.queue_summary = tk.Label(
            current,
            text="Waiting for queue data…",
            bg=COLORS["surface"],
            fg=COLORS["ink_dim"],
            font=("Segoe UI", 9),
            anchor="w",
            justify="left",
        )
        self.queue_summary.pack(fill="x")

        # ── Filter toolbar ─────────────────────────────────────────────
        filter_bar = tk.Frame(self.queue_page, bg=COLORS["background"])
        filter_bar.pack(fill="x", pady=(10, 4))

        tk.Label(
            filter_bar,
            text="History:",
            bg=COLORS["background"],
            fg=COLORS["ink_dim"],
            font=("Segoe UI", 9),
        ).pack(side="left", padx=(0, 6))

        self._queue_date_var = tk.StringVar(value="All dates")
        self.queue_date_combo = ttk.Combobox(
            filter_bar,
            textvariable=self._queue_date_var,
            state="readonly",
            width=28,
            font=("Segoe UI", 9),
        )
        self.queue_date_combo["values"] = ["All dates"]
        self.queue_date_combo.pack(side="left", padx=(0, 12))
        self.queue_date_combo.bind("<<ComboboxSelected>>", lambda _e: self._apply_queue_filter())

        tk.Label(
            filter_bar,
            text="Status:",
            bg=COLORS["background"],
            fg=COLORS["ink_dim"],
            font=("Segoe UI Semibold", 9),
        ).pack(side="left", padx=(0, 8))

        self._queue_status_var = tk.StringVar(value="All")
        self._status_pills: Dict[str, tk.Label] = {}
        for pill_label in ("All", "Completed", "Cancelled", "Failed"):
            is_active = (pill_label == "All")
            pill_lbl = tk.Label(
                filter_bar,
                text=pill_label,
                bg=COLORS["primary"] if is_active else COLORS["surface_raised"],
                fg="#ffffff" if is_active else COLORS["ink_dim"],
                font=("Segoe UI Semibold", 8),
                padx=11,
                pady=4,
                cursor="hand2",
                relief="flat",
            )
            pill_lbl.pack(side="left", padx=(0, 5))
            pill_lbl.bind("<Button-1>", lambda e, val=pill_label: self._set_status_filter(val))
            pill_lbl.bind("<Enter>", lambda e, val=pill_label: self._on_status_pill_hover(val, True))
            pill_lbl.bind("<Leave>", lambda e, val=pill_label: self._on_status_pill_hover(val, False))
            self._status_pills[pill_label] = pill_lbl

        self.reprocess_in_progress = False
        self._queue_items_by_iid: Dict[str, Dict[str, Any]] = {}
        self.reprocess_cancelled_button = ttk.Button(
            filter_bar,
            text="Reprocess cancelled",
            style="Secondary.TButton",
            command=self._reprocess_cancelled_videos,
            state="disabled",
        )
        self.reprocess_cancelled_button.pack(side="right")

        self._cached_queue_data: Optional[Dict[str, Any]] = None
        # ───────────────────────────────────────────────────────────────

        table_frame = tk.Frame(
            self.queue_page,
            bg=COLORS["surface"],
            highlightbackground=COLORS["border"],
            highlightthickness=1,
        )
        table_frame.pack(fill="both", expand=True)
        columns = ("video", "status", "progress", "frames", "details")
        self.queue_tree = ttk.Treeview(
            table_frame, columns=columns, show="tree headings", height=16
        )
        # Hide the phantom tree column, use it only for expand arrows
        self.queue_tree.column("#0", width=0, minwidth=0, stretch=False)
        for key, label, width in (
            ("video", "Video", 240),
            ("status", "Status", 130),
            ("progress", "Progress", 90),
            ("frames", "Frames read / total", 145),
            ("details", "Details", 330),
        ):
            self.queue_tree.heading(key, text=label)
            self.queue_tree.column(key, width=width, anchor="w")
        self.queue_tree.tag_configure("processing", foreground=COLORS["amber_text"], font=("Segoe UI Semibold", 10))
        self.queue_tree.tag_configure("queued", foreground=COLORS["ink"])
        self.queue_tree.tag_configure("waiting", foreground=COLORS["ink_dim"])
        self.queue_tree.tag_configure("cancelled", foreground=COLORS["amber_text"])
        self.queue_tree.tag_configure("failed", foreground=COLORS["red_text"])
        self.queue_tree.tag_configure("completed", foreground=COLORS["green_text"])
        # Date-group header row style
        self.queue_tree.tag_configure(
            "date_header",
            foreground=COLORS["primary_hover"],
            font=("Segoe UI Semibold", 9),
            background=COLORS["surface_alt"],
        )
        scrollbar = ttk.Scrollbar(
            table_frame, orient="vertical", command=self.queue_tree.yview
        )
        self.queue_tree.configure(yscrollcommand=scrollbar.set)
        self.queue_tree.bind("<<TreeviewSelect>>", lambda _e: self._sync_reprocess_button_state())
        self.queue_tree.bind("<Double-1>", self._on_queue_row_double_click)
        self.queue_tree.pack(side="left", fill="both", expand=True)
        scrollbar.pack(side="right", fill="y")

    def _build_setup(self) -> None:
        heading = tk.Frame(self.setup, bg=COLORS["background"])
        heading.pack(fill="x", pady=(0, 16))
        tk.Label(
            heading,
            text="System Settings & Configuration",
            bg=COLORS["background"],
            fg=COLORS["ink"],
            font=("Segoe UI Semibold", 18),
        ).pack(anchor="w")
        tk.Label(
            heading,
            text="Configure video directories to monitor, local analysis storage, and cloud sync credentials.",
            bg=COLORS["background"],
            fg=COLORS["ink_dim"],
            font=("Segoe UI", 10),
        ).pack(anchor="w", pady=(3, 0))

        # Card 1: Watched folders
        folder_card = tk.Frame(
            self.setup,
            bg=COLORS["surface"],
            highlightbackground=COLORS["border"],
            highlightthickness=1,
            padx=20,
            pady=16,
        )
        folder_card.pack(fill="x", pady=(0, 14))

        f_head = tk.Frame(folder_card, bg=COLORS["surface"])
        f_head.pack(fill="x", pady=(0, 10))
        tk.Label(
            f_head,
            text="WATCHED VIDEO FOLDERS",
            bg=COLORS["surface"],
            fg=COLORS["primary"],
            font=("Segoe UI Semibold", 9),
        ).pack(anchor="w")
        tk.Label(
            f_head,
            text="Directories actively monitored for poultry footage (.mp4, .avi, .mkv). Videos are processed in order of arrival.",
            bg=COLORS["surface"],
            fg=COLORS["ink_dim"],
            font=("Segoe UI", 9),
        ).pack(anchor="w", pady=(2, 0))

        tree_frame = tk.Frame(
            folder_card,
            bg=COLORS["surface_raised"],
            highlightbackground=COLORS["border"],
            highlightthickness=1,
        )
        tree_frame.pack(fill="x", expand=True)

        self.directory_tree = ttk.Treeview(
            tree_frame,
            columns=("path",),
            show="headings",
            height=3,
            selectmode="extended",
        )
        self.directory_tree.heading("path", text="Watched directory path")
        self.directory_tree.column("path", anchor="w")
        self.directory_tree.pack(fill="x", expand=True)
        self.directory_tree.bind(
            "<<TreeviewSelect>>", self._update_remove_directory_button
        )

        f_buttons = tk.Frame(folder_card, bg=COLORS["surface"])
        f_buttons.pack(fill="x", pady=(10, 0))
        ttk.Button(
            f_buttons,
            text="＋  Add folder…",
            style="Primary.TButton",
            command=self.add_directory,
        ).pack(side="left")
        self.remove_directory_button = ttk.Button(
            f_buttons,
            text="✕  Remove selected",
            style="Secondary.TButton",
            command=self.remove_directories,
            state="disabled",
        )
        self.remove_directory_button.pack(side="left", padx=(8, 0))
        self.clean_directory_button = ttk.Button(
            f_buttons,
            text="🧹  Clean missing",
            style="Secondary.TButton",
            command=self.clean_invalid_directories,
        )
        self.clean_directory_button.pack(side="left", padx=(8, 0))
        tk.Label(
            f_buttons,
            text="Video files in watched directories are never altered or deleted.",
            bg=COLORS["surface"],
            fg=COLORS["muted"],
            font=("Segoe UI", 9),
        ).pack(side="left", padx=(14, 0))

        # Card 2: Local storage
        storage_card = tk.Frame(
            self.setup,
            bg=COLORS["surface"],
            highlightbackground=COLORS["border"],
            highlightthickness=1,
            padx=20,
            pady=16,
        )
        storage_card.pack(fill="x", pady=(0, 14))

        s_head = tk.Frame(storage_card, bg=COLORS["surface"])
        s_head.pack(fill="x", pady=(0, 10))
        tk.Label(
            s_head,
            text="LOCAL STORAGE & RESULTS",
            bg=COLORS["surface"],
            fg=COLORS["primary"],
            font=("Segoe UI Semibold", 9),
        ).pack(anchor="w")
        tk.Label(
            s_head,
            text="Destination path for analyzed detection outputs, behavior JSON metrics, and process log files.",
            bg=COLORS["surface"],
            fg=COLORS["ink_dim"],
            font=("Segoe UI", 9),
        ).pack(anchor="w", pady=(2, 0))

        s_row = tk.Frame(storage_card, bg=COLORS["surface"])
        s_row.pack(fill="x")
        self.storage_path = tk.StringVar()
        ttk.Entry(s_row, textvariable=self.storage_path).pack(
            side="left", fill="x", expand=True
        )
        ttk.Button(
            s_row,
            text="📂  Browse…",
            style="Secondary.TButton",
            command=self.choose_storage,
        ).pack(side="left", padx=(10, 0))

        # Card 3: Cloud sync
        cloud_card = tk.Frame(
            self.setup,
            bg=COLORS["surface"],
            highlightbackground=COLORS["border"],
            highlightthickness=1,
            padx=20,
            pady=16,
        )
        cloud_card.pack(fill="x", pady=(0, 14))

        c_head = tk.Frame(cloud_card, bg=COLORS["surface"])
        c_head.pack(fill="x", pady=(0, 10))
        tk.Label(
            c_head,
            text="CLOUD SYNCHRONIZATION (VERCEL)",
            bg=COLORS["surface"],
            fg=COLORS["primary"],
            font=("Segoe UI Semibold", 9),
        ).pack(anchor="w")
        tk.Label(
            c_head,
            text="Optionally forward detection metrics, aggregate behavior counts, and analysis summaries to your online dashboard.",
            bg=COLORS["surface"],
            fg=COLORS["ink_dim"],
            font=("Segoe UI", 9),
        ).pack(anchor="w", pady=(2, 0))

        self.cloud_sync = tk.BooleanVar()
        ttk.Checkbutton(
            cloud_card,
            text="Sync analysis results, queue status, and databases to Supabase (videos stay local)",
            variable=self.cloud_sync,
        ).pack(anchor="w", pady=(0, 10))

        form_grid = tk.Frame(cloud_card, bg=COLORS["surface"])
        form_grid.pack(fill="x")
        form_grid.columnconfigure(1, weight=1)

        tk.Label(
            form_grid,
            text="Sync URL",
            bg=COLORS["surface"],
            fg=COLORS["ink_dim"],
            font=("Segoe UI Semibold", 9),
        ).grid(row=0, column=0, sticky="w", pady=5)
        self.sync_url = tk.StringVar()
        ttk.Entry(form_grid, textvariable=self.sync_url).grid(
            row=0, column=1, sticky="ew", padx=(14, 0), pady=5
        )

        tk.Label(
            form_grid,
            text="Sync Secret",
            bg=COLORS["surface"],
            fg=COLORS["ink_dim"],
            font=("Segoe UI Semibold", 9),
        ).grid(row=1, column=0, sticky="w", pady=5)
        self.sync_secret = tk.StringVar()
        secret_box = tk.Frame(form_grid, bg=COLORS["surface"])
        secret_box.grid(row=1, column=1, sticky="ew", padx=(14, 0), pady=5)
        secret_box.columnconfigure(0, weight=1)

        self.secret_entry = ttk.Entry(
            secret_box, textvariable=self.sync_secret, show="•"
        )
        self.secret_entry.grid(row=0, column=0, sticky="ew")

        self.secret_visible = False
        def _toggle_secret():
            self.secret_visible = not self.secret_visible
            self.secret_entry.configure(show="" if self.secret_visible else "•")
            self.secret_btn.configure(text="Hide" if self.secret_visible else "Show")

        self.secret_btn = ttk.Button(
            secret_box,
            text="Show",
            style="Secondary.TButton",
            command=_toggle_secret,
            width=6,
        )
        self.secret_btn.grid(row=0, column=1, padx=(6, 0))

        tk.Label(
            cloud_card,
            text="🔒  Cloud sync is optional. Secret is stored locally in ignored agent/.env and is never committed.",
            bg=COLORS["surface"],
            fg=COLORS["muted"],
            font=("Segoe UI", 9),
        ).pack(anchor="w", pady=(8, 0))

        # Bottom action bar card
        actions_card = tk.Frame(
            self.setup,
            bg=COLORS["surface"],
            highlightbackground=COLORS["border"],
            highlightthickness=1,
            padx=20,
            pady=14,
        )
        actions_card.pack(fill="x")

        ttk.Button(
            actions_card,
            text="💾  Save settings",
            style="Primary.TButton",
            command=self.save_settings,
        ).pack(side="left")

        ttk.Button(
            actions_card,
            text="🛠  Initialize / repair",
            style="Secondary.TButton",
            command=self.initialize_system,
        ).pack(side="left", padx=(10, 0))

        ttk.Button(
            actions_card,
            text="Remove startup",
            style="Secondary.TButton",
            command=self.uninstall_startup,
        ).pack(side="right")

        ttk.Button(
            actions_card,
            text="Enable startup",
            style="Secondary.TButton",
            command=self.install_startup,
        ).pack(side="right", padx=(0, 8))

    def _load_settings_into_form(self) -> None:
        for row in self.directory_tree.get_children():
            self.directory_tree.delete(row)
        for directory in self.settings["directories"]:
            self.directory_tree.insert("", "end", values=(directory,))
        self._update_remove_directory_button()
        self.storage_path.set(str(self.settings["storage_root"]))
        self.cloud_sync.set(bool(self.settings["cloud_sync"]))
        self.sync_url.set(str(self.settings["sync_url"]))
        self.sync_secret.set(str(self.settings["sync_secret"]))
        self._update_test_directory_options()

    def _get_form_settings(self) -> Dict[str, object]:
        directories = [
            self.directory_tree.item(row, "values")[0]
            for row in self.directory_tree.get_children()
        ]
        return {
            **self.settings,
            "directories": directories,
            "storage_root": self.storage_path.get().strip(),
            "cloud_sync": self.cloud_sync.get(),
            "sync_url": self.sync_url.get().strip(),
            "sync_secret": self.sync_secret.get(),
        }

    def _update_test_directory_options(self) -> None:
        directories = [
            self.directory_tree.item(row, "values")[0]
            for row in self.directory_tree.get_children()
        ]
        self.test_directory_combo["values"] = directories
        if directories and self.test_directory.get() not in directories:
            self.test_directory.set(directories[0])
        elif not directories:
            self.test_directory.set("")

    def add_directory(self) -> None:
        directory = filedialog.askdirectory(title="Choose a folder containing videos")
        if not directory:
            return
        existing = {
            self.directory_tree.item(row, "values")[0]
            for row in self.directory_tree.get_children()
        }
        resolved = str(Path(directory).resolve())
        if resolved in existing:
            messagebox.showinfo("Already added", "That folder is already in the watch list.")
            return

        row = self.directory_tree.insert("", "end", values=(resolved,))

        # Prune non-existent paths from previous machines
        for item_row in list(self.directory_tree.get_children()):
            item_path = self.directory_tree.item(item_row, "values")[0]
            if item_row != row and not Path(item_path).is_dir():
                self.directory_tree.delete(item_row)

        directories = [
            self.directory_tree.item(item, "values")[0]
            for item in self.directory_tree.get_children()
        ]
        try:
            write_watch_directories(directories)
        except (OSError, ValueError) as error:
            self.directory_tree.delete(row)
            self._update_test_directory_options()
            messagebox.showerror("Could not add watched folder", str(error))
            return
        self.settings["directories"] = directories
        self._update_test_directory_options()
        if hasattr(self, "_update_remove_directory_button"):
            self._update_remove_directory_button()
        self._log("Added watched folder to saved settings. Restart ChickenSee services to apply the change to the folder watcher.")
        messagebox.showinfo(
            "Watched folder added",
            "The folder was added to saved settings. Its videos will be analyzed after "
            "ChickenSee services restart and the files are stable.",
        )

    def remove_directories(self) -> None:
        selected = self.directory_tree.selection()
        if not selected:
            messagebox.showinfo("Select a folder", "Choose one or more folders to remove.")
            return
        current_directories = [
            self.directory_tree.item(row, "values")[0]
            for row in self.directory_tree.get_children()
        ]
        selected_dirs = {
            self.directory_tree.item(row, "values")[0]
            for row in selected
        }
        remaining = [
            directory
            for directory in current_directories
            if directory not in selected_dirs and Path(directory).is_dir()
        ]
        if not remaining:
            default_dir = (PROJECT_ROOT / "agent" / "data").resolve()
            default_dir.mkdir(parents=True, exist_ok=True)
            remaining = [str(default_dir)]

        for row in list(self.directory_tree.get_children()):
            self.directory_tree.delete(row)
        for directory in remaining:
            self.directory_tree.insert("", "end", values=(directory,))

        try:
            write_watch_directories(remaining)
        except (OSError, ValueError) as error:
            for row in self.directory_tree.get_children():
                self.directory_tree.delete(row)
            for directory in current_directories:
                self.directory_tree.insert("", "end", values=(directory,))
            self._update_remove_directory_button()
            messagebox.showerror("Could not remove watched folder", str(error))
            return
        self.settings["directories"] = remaining
        self._update_test_directory_options()
        self._update_remove_directory_button()
        self._log("Removed watched folder from saved settings. Restart ChickenSee services to apply the change to the folder watcher.")
        messagebox.showinfo(
            "Watched folder removed",
            "The folder was removed from saved settings. Its files were not deleted.\n\n"
            "Restart ChickenSee services to apply the change to the folder watcher.",
        )

    def clean_invalid_directories(self) -> None:
        current_directories = [
            self.directory_tree.item(row, "values")[0]
            for row in self.directory_tree.get_children()
        ]
        valid_directories = [d for d in current_directories if Path(d).is_dir()]
        if not valid_directories:
            default_dir = (PROJECT_ROOT / "agent" / "data").resolve()
            default_dir.mkdir(parents=True, exist_ok=True)
            valid_directories = [str(default_dir)]

        for row in list(self.directory_tree.get_children()):
            self.directory_tree.delete(row)
        for directory in valid_directories:
            self.directory_tree.insert("", "end", values=(directory,))

        try:
            write_watch_directories(valid_directories)
        except (OSError, ValueError) as error:
            messagebox.showerror("Could not clean folders", str(error))
            return

        self.settings["directories"] = valid_directories
        self._update_test_directory_options()
        self._update_remove_directory_button()
        self._log("Cleaned folders from settings that do not exist on this device.")
        messagebox.showinfo(
            "Cleaned invalid folders",
            "Folders from other devices that do not exist on this computer were removed.",
        )

    def _update_remove_directory_button(self, _event=None) -> None:
        if hasattr(self, "remove_directory_button"):
            state = "normal" if self.directory_tree.selection() else "disabled"
            self.remove_directory_button.configure(state=state)

    def choose_storage(self) -> None:
        directory = filedialog.askdirectory(
            title="Choose where ChickenSee saves results and logs",
            initialdir=self.storage_path.get() or str(DEFAULT_STORAGE_ROOT),
        )
        if directory:
            self.storage_path.set(directory)

    def save_settings(self) -> None:
        settings = self._get_form_settings()
        error = validate_agent_settings(settings)
        if error:
            messagebox.showerror("Check your setup", error)
            return
        try:
            write_agent_settings(settings)
        except (OSError, ValueError) as error:
            messagebox.showerror("Could not save settings", str(error))
            return
        self.settings = read_agent_settings()
        self._load_settings_into_form()
        self._log("Settings saved. Restart services to apply folder or sync changes.")
        messagebox.showinfo(
            "Settings saved",
            "Your settings are saved. Restart ChickenSee services to apply changes.",
        )
        self._refresh_status()

    def start_services(self) -> None:
        if self.starting_services or self.stopping_services:
            return
        processes = find_service_processes()
        if any(bool(pids) for pids in processes.values()):
            self._update_power_buttons(processes)
            self._refresh_status()
            return
        self.starting_services = True
        self._update_power_buttons(True)
        self.header_status.configure(
            text="●  Starting services…",
            bg=COLORS["amber_soft"],
            fg=COLORS["amber_text"],
        )
        self._log("Starting ChickenSee services…")
        try:
            threading.Thread(target=self._start_services_worker, daemon=True).start()
        except Exception as error:
            self.starting_services = False
            self._log(f"Start services error: {error}")
            self._refresh_status()
            messagebox.showerror("Could not start ChickenSee", str(error))

    def _start_services_worker(self) -> None:
        try:
            # Clean up old stop requests or stale state before launching
            for stop_f in [AGENT_DIR / ".stop-request", PROJECT_ROOT / "local-storage" / "logs" / "stop-request"]:
                try:
                    if stop_f.is_file():
                        stop_f.unlink()
                except OSError:
                    pass

            launch_log = (
                Path(str(self.settings["storage_root"])).expanduser()
                / "logs"
                / "startup-launch.log"
            )
            process = start_supervisor(
                PROJECT_ROOT, Path(str(self.settings["storage_root"]))
            )
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline:
                procs = find_service_processes()
                if procs["supervisor"] or procs["analytics-api"] or procs["sync-agent"]:
                    self.events.put(
                        ("start_done", True, "ChickenSee services started successfully.")
                    )
                    return
                exit_code = process.poll()
                if exit_code is not None and exit_code != 0:
                    break
                time.sleep(0.25)

            detail = ""
            if launch_log.is_file():
                detail = launch_log.read_text(encoding="utf-8", errors="replace")[-3000:]
            if process.poll() is None:
                detail = detail or "The supervisor did not become visible within 15 seconds."
            elif not detail:
                detail = f"The supervisor exited with code {process.returncode}."
            raise RuntimeError(
                f"ChickenSee did not start. Review {launch_log}.\n{detail}"
            )
        except (OSError, RuntimeError) as error:
            self.events.put(("start_done", False, str(error)))

    def stop_services(self) -> None:
        if self.starting_services or self.stopping_services:
            return
        processes = find_service_processes()
        has_running = any(bool(pids) for pids in processes.values())
        if not has_running:
            self._update_power_buttons(False)
            self._refresh_status()
            return
        self.stopping_services = True
        self._update_power_buttons(True)
        self.header_status.configure(
            text="●  Stopping services…",
            bg=COLORS["red_soft"],
            fg=COLORS["red_text"],
        )
        try:
            targets = capture_service_processes()
            try:
                request_stop(
                    Path(str(self.settings["storage_root"])).expanduser(),
                    processes.get("supervisor", []),
                )
            except Exception as error:
                self._log(f"Stop request file note: {error}")
            self._log("Stopping ChickenSee services…")
            threading.Thread(
                target=self._stop_services_worker,
                args=(targets,),
                daemon=True,
            ).start()
        except Exception as error:
            self.stopping_services = False
            self._log(f"Stop services error: {error}")
            self._refresh_status()
            messagebox.showerror("Could not stop ChickenSee", str(error))

    def _stop_services_worker(
        self, targets: Dict[str, List[Tuple[psutil.Process, float]]]
    ) -> None:
        try:
            stop_processes_after_signal(targets, graceful_timeout_s=1.0)
            self.events.put(("stop_done", True, "ChickenSee stopped."))
        except Exception as error:  # never let the worker hang silently
            self.events.put(("stop_done", False, str(error)))

    def _save_queue_status_for_sync(self, queue_data: Any) -> None:
        """Compatibility helper: safely ignore empty snapshots to preserve saved history."""
        if not queue_data:
            return

    def run_video_test(self) -> None:
        if not find_service_processes()["analytics-worker"]:
            messagebox.showerror(
                "Video analyzer is not running",
                "The analyzer starts automatically at Windows sign-in. Wait for it to appear as Running before testing a video.",
            )
            return
        target = self.test_directory.get()
        if not target or not Path(target).is_dir():
            messagebox.showerror("Choose a watch folder", "Add and select an existing watched folder first.")
            return
        source = filedialog.askopenfilename(
            title="Choose a short sample video",
            filetypes=[("MP4 videos", "*.mp4"), ("All files", "*.*")],
        )
        if not source:
            return
        try:
            destination_dir = Path(target).resolve()
            source_path = Path(source).resolve()
            if source_path.parent == destination_dir:
                messagebox.showinfo(
                    "Already in watch folder",
                    "This video is already in the selected watch folder. The worker will pick it up automatically.",
                )
                return
            destination = destination_dir / (
                f"chickensee-test-{datetime.now():%Y%m%d-%H%M%S-%f}{source_path.suffix.lower()}"
            )
            shutil.copy2(source_path, destination)
        except OSError as error:
            messagebox.showerror("Could not copy the test video", str(error))
            return
        self._log(f"Test video copied to {destination}. Analysis starts when the file is stable.")
        messagebox.showinfo(
            "Test video queued",
            "A copy of the video was placed in the watch folder.\n\n"
            "The worker will analyze it after the file stops changing. "
            "Check the current job and results folders on the Dashboard.",
        )

    def initialize_system(self) -> None:
        if not messagebox.askyesno(
            "Initialize ChickenSee",
            "This checks Python and Node.js dependencies and installs missing packages. "
            "An internet connection may be required.",
        ):
            return
        self._set_busy(True)
        self.events.put(("log", "Checking model and runtime dependencies…"))
        threading.Thread(target=self._initialize_worker, daemon=True).start()

    def _initialize_worker(self) -> None:
        try:
            python = sys.executable
            if not Path(python).exists():
                raise RuntimeError(f"Python executable not found: {python}")
            model = PROJECT_ROOT / "custom_poultry.pt"
            if not model.is_file():
                raise RuntimeError(f"Custom model weights are missing: {model}")

            import_check = [
                python,
                "-c",
                "import cv2, fastapi, psutil, sqlalchemy, ultralytics, uvicorn",
            ]
            if self._run_logged_command(import_check, PROJECT_ROOT) != 0:
                requirements = PROJECT_ROOT / "analytics" / "requirements.txt"
                self.events.put(("log", "Installing Python analytics dependencies…"))
                if self._run_logged_command(
                    [python, "-m", "pip", "install", "-r", str(requirements)],
                    PROJECT_ROOT,
                ) != 0:
                    raise RuntimeError("Python dependency installation failed. See the activity log.")

            npm = shutil.which("npm")
            if not npm:
                raise RuntimeError("Node.js / npm was not found. Install Node.js 18 or newer, then retry.")
            node_modules = AGENT_DIR / "node_modules"
            node = shutil.which("node")
            if not node:
                raise RuntimeError("Node.js was not found. Install Node.js 18 or newer, then retry.")
            node_check = subprocess.run(
                [
                    node,
                    "--input-type=module",
                    "-e",
                    "import('chokidar'); import('dotenv')",
                ],
                cwd=AGENT_DIR,
                capture_output=True,
                text=True,
                timeout=30,
            )
            if not node_modules.is_dir() or node_check.returncode != 0:
                self.events.put(("log", "Installing sync-agent dependencies…"))
                if self._run_logged_command([npm, "ci"], AGENT_DIR) != 0:
                    raise RuntimeError("Sync-agent dependency installation failed. See the activity log.")

            self.events.put(("log", "ChickenSee initialization completed successfully."))
            self.events.put(("initialize_done", True, "Setup is ready. Save your settings, then start services."))
        except (OSError, RuntimeError) as error:
            self.events.put(("log", f"Initialization failed: {error}"))
            self.events.put(("initialize_done", False, str(error)))

    def _run_logged_command(self, command: List[str], working_dir: Path) -> int:
        self.events.put(("log", f"Running: {Path(command[0]).name} {' '.join(command[1:])}"))
        process = subprocess.Popen(
            command,
            cwd=working_dir,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        if process.stdout:
            for line in process.stdout:
                clean = line.rstrip()
                if clean:
                    self.events.put(("log", clean))
        return process.wait()

    def install_startup(self) -> None:
        settings = self._get_form_settings()
        error = validate_agent_settings(settings)
        if error:
            messagebox.showerror("Finish setup first", error)
            return
        try:
            write_agent_settings(settings)
        except (OSError, ValueError) as error:
            messagebox.showerror("Could not save settings", str(error))
            return
        self._run_installer("install-startup.ps1", "Startup and desktop shortcuts installed.")

    def uninstall_startup(self) -> None:
        self._run_installer("uninstall-startup.ps1", "Automatic startup removed.")

    def _run_installer(self, script: str, success_message: str) -> None:
        script_path = PROJECT_ROOT / "startup" / script
        try:
            process = subprocess.Popen(
                [
                    POWERSHELL,
                    "-NoProfile",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-File",
                    str(script_path),
                ],
                cwd=PROJECT_ROOT,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                encoding="utf-8",
                errors="replace",
            )
        except OSError as error:
            messagebox.showerror("Could not update startup", str(error))
            return
        self._set_busy(True)
        threading.Thread(
            target=self._read_process_output,
            args=(process, success_message),
            daemon=True,
        ).start()

    def _read_process_output(self, process: subprocess.Popen, success_message: str) -> None:
        if process.stdout:
            for line in process.stdout:
                clean = line.strip()
                if clean:
                    self.events.put(("log", clean))
        return_code = process.wait()
        self.events.put(("startup_done", return_code == 0, success_message))

    def open_logs(self) -> None:
        root = Path(str(self._get_form_settings()["storage_root"])).expanduser() / "logs"
        try:
            root.mkdir(parents=True, exist_ok=True)
            os.startfile(str(root))
        except OSError as error:
            messagebox.showerror("Could not open logs", str(error))

    def open_videos_folder(self) -> None:
        try:
            from local_store import get_dated_videos_dir
            date_dir = get_dated_videos_dir()
            date_dir.mkdir(parents=True, exist_ok=True)
            os.startfile(str(date_dir))
        except Exception as error:
            messagebox.showerror("Could not open videos folder", str(error))

    def open_sensor_db_folder(self) -> None:
        p = getattr(self, "_current_sensor_db_path", None)
        if p and Path(p).is_file():
            target_folder = Path(p).parent
        else:
            target_folder = PROJECT_ROOT / "agent" / "data"
        try:
            target_folder.mkdir(parents=True, exist_ok=True)
            os.startfile(str(target_folder))
        except Exception as error:
            messagebox.showerror("Could not open folder", str(error))

    def open_api_docs(self) -> None:
        webbrowser.open("http://127.0.0.1:8000/docs")

    def _refresh_status(self) -> None:
        if self.refresh_in_progress:
            self.refresh_pending = True
            self.queue_summary.configure(text="Refresh requested; updating after the current check…")
            return
        self.refresh_in_progress = True
        threading.Thread(target=self._status_worker, daemon=True).start()

    def _cancel_active_analysis(self) -> None:
        job_id = self.active_job_id
        if job_id is None or self.cancel_in_progress:
            return
        if not messagebox.askyesno(
            "Cancel analysis?",
            "Stop analyzing the current video? The original video will remain in its watch folder, "
            "but the incomplete detected video will be discarded.",
        ):
            return
        self.cancel_in_progress = True
        self.cancel_analysis_button.configure(state="disabled", text="Cancelling…")
        threading.Thread(
            target=self._cancel_analysis_worker,
            args=(job_id,),
            daemon=True,
        ).start()

    def _cancel_analysis_worker(self, job_id: int) -> None:
        request = urllib.request.Request(
            f"http://127.0.0.1:8000/jobs/{job_id}/cancel",
            data=b"",
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                payload = json.loads(response.read().decode("utf-8"))
            self.events.put(("cancel_done", True, payload.get("message", "Cancellation requested.")))
        except urllib.error.HTTPError as error:
            try:
                detail = json.loads(error.read().decode("utf-8")).get("detail", str(error))
            except (json.JSONDecodeError, OSError):
                detail = str(error)
            self.events.put(("cancel_done", False, detail))
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, OSError) as error:
            self.events.put(("cancel_done", False, f"Could not request cancellation: {error}"))

    def _get_selected_reprocessable_item(self) -> Optional[Dict[str, Any]]:
        if not hasattr(self, "queue_tree"):
            return None
        selection = self.queue_tree.selection()
        if not selection:
            return None
        item = self._queue_items_by_iid.get(selection[0])
        if not item:
            return None
        status_val = str(item.get("status", "")).upper()
        if status_val in ("CANCELLED", "FAILED") and item.get("job_id") is not None:
            return item
        return None

    def _sync_reprocess_button_state(self) -> None:
        if not hasattr(self, "reprocess_cancelled_button"):
            return
        if self.reprocess_in_progress:
            self.reprocess_cancelled_button.configure(state="disabled", text="Re-queuing…")
            return
        selected = self._get_selected_reprocessable_item()
        cancelled_count = 0
        if self._cached_queue_data:
            cancelled_count = int(self._cached_queue_data.get("summary", {}).get("cancelled", 0) or 0)
        if selected is not None:
            self.reprocess_cancelled_button.configure(state="normal", text="Reprocess selected")
        elif cancelled_count > 0:
            self.reprocess_cancelled_button.configure(
                state="normal",
                text=f"Reprocess cancelled ({cancelled_count})",
            )
        else:
            self.reprocess_cancelled_button.configure(state="disabled", text="Reprocess cancelled")

    def _on_queue_row_double_click(self, _event=None) -> None:
        selected = self._get_selected_reprocessable_item()
        if selected is not None:
            self._reprocess_cancelled_videos()

    def _reprocess_cancelled_videos(self) -> None:
        if self.reprocess_in_progress:
            return
        selected = self._get_selected_reprocessable_item()
        if selected is not None:
            job_id = int(selected["job_id"])
            vid_name = selected.get("video_filename", f"job #{job_id}")
            if not messagebox.askyesno(
                "Reprocess video?",
                f"Re-queue '{vid_name}' for analysis?\n\nCompleted videos in your watched folders will not be affected.",
            ):
                return
            url = f"http://127.0.0.1:8000/jobs/{job_id}/reprocess"
        else:
            cancelled_count = int((self._cached_queue_data or {}).get("summary", {}).get("cancelled", 0) or 0)
            if cancelled_count <= 0:
                return
            if not messagebox.askyesno(
                "Reprocess cancelled videos?",
                f"Re-queue {cancelled_count} cancelled video(s) for analysis?\n\nCompleted videos will be skipped and left untouched.",
            ):
                return
            url = "http://127.0.0.1:8000/jobs/reprocess-cancelled"

        self.reprocess_in_progress = True
        self._sync_reprocess_button_state()
        threading.Thread(target=self._reprocess_worker, args=(url,), daemon=True).start()

    def _reprocess_worker(self, url: str) -> None:
        request = urllib.request.Request(url, data=b"", method="POST")
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                payload = json.loads(response.read().decode("utf-8"))
            self.events.put(("reprocess_done", True, payload.get("message", "Video re-queued for processing.")))
        except urllib.error.HTTPError as error:
            try:
                detail = json.loads(error.read().decode("utf-8")).get("detail", str(error))
            except (json.JSONDecodeError, OSError):
                detail = str(error)
            self.events.put(("reprocess_done", False, detail))
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, OSError) as error:
            self.events.put(("reprocess_done", False, f"Could not re-queue video: {error}"))

    def _toggle_pause_queue(self) -> None:
        if self.pause_in_progress:
            return
        target_pause = not self.queue_paused
        self.pause_in_progress = True
        self.pause_queue_button.configure(
            state="disabled",
            text="Pausing…" if target_pause else "Resuming…",
        )
        threading.Thread(
            target=self._toggle_pause_worker,
            args=(target_pause,),
            daemon=True,
        ).start()

    def _toggle_pause_worker(self, target_pause: bool) -> None:
        endpoint = "pause" if target_pause else "resume"
        request = urllib.request.Request(
            f"http://127.0.0.1:8000/queue/{endpoint}",
            data=b"",
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                payload = json.loads(response.read().decode("utf-8"))
            self.events.put((
                "pause_done",
                True,
                bool(payload.get("paused", target_pause)),
                payload.get("message", "Queue paused." if target_pause else "Queue resumed."),
            ))
        except urllib.error.HTTPError as error:
            if error.code == 404:
                try:
                    from local_store import set_queue_paused
                    set_queue_paused(target_pause)
                    self.events.put((
                        "pause_done",
                        True,
                        target_pause,
                        "Queue pause flag updated locally. Restart services (Stop -> Start on Dashboard) if the running worker was started before this update.",
                    ))
                    return
                except Exception:
                    pass
            try:
                detail = json.loads(error.read().decode("utf-8")).get("detail", str(error))
            except (json.JSONDecodeError, OSError):
                detail = str(error)
            self.events.put(("pause_done", False, self.queue_paused, detail))
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, OSError) as error:
            self.events.put(("pause_done", False, self.queue_paused, f"Could not update pause state: {error}"))

    def _status_worker(self) -> None:
        try:
            statuses = find_service_processes()
            health = None
            health_error = None
            queue_data = None
            queue_error = None
            sensor_data = None
            api_running = bool(statuses.get("analytics-api"))
            if api_running:
                try:
                    with urllib.request.urlopen(HEALTH_URL, timeout=1.5) as response:
                        health = json.loads(response.read().decode("utf-8"))
                except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, OSError) as error:
                    health_error = str(error)

                try:
                    with urllib.request.urlopen(QUEUE_URL, timeout=2.0) as response:
                        queue_data = json.loads(response.read().decode("utf-8"))
                except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, OSError) as error:
                    queue_error = str(error)

                try:
                    with urllib.request.urlopen("http://127.0.0.1:8000/sensors/status", timeout=5.0) as response:
                        sensor_data = json.loads(response.read().decode("utf-8"))
                except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, OSError):
                    sensor_data = None
            else:
                health_error = "Services stopped."
                queue_error = "Services stopped."

            # Keep the queue visible if the API is briefly restarting.
            if queue_data is None:
                try:
                    from local_store import RESULTS_DIR
                    snapshot_path = RESULTS_DIR / "queue_status.json"
                    if snapshot_path.is_file():
                        snapshot = json.loads(snapshot_path.read_text(encoding="utf-8"))
                        if isinstance(snapshot, dict):
                            queue_data = snapshot
                            if api_running:
                                queue_error = None
                except (OSError, json.JSONDecodeError):
                    pass

            if queue_data is None and api_running:
                queue_error = queue_error or health_error or "Analytics API is unavailable."
            self.events.put(("queue", queue_data, queue_error))

            # Fast local SQLite sensor discovery
            if not sensor_data or not sensor_data.get("available"):
                try:
                    from analytics.sensor_utils import read_sensor_db_status
                    from local_store import read_detection_status_json
                    d_stat = read_detection_status_json() or {}
                    active_vid = d_stat.get("video_filename")
                    p_db = None
                    active_path = None
                    if queue_data:
                        q_items = queue_data.get("items", [])
                        active_item = next(
                            (
                                item for item in q_items
                                if item.get("video_filename") == active_vid
                                and item.get("status") == "PROCESSING"
                            ),
                            None,
                        )
                        if active_item is None:
                            # Handle unique hash-suffixed job filenames (e.g. video2_c9ced2ca.mp4 vs video2.mp4)
                            active_item = next(
                                (item for item in q_items if item.get("status") == "PROCESSING"),
                                None,
                            )
                        if active_item is None:
                            active_item = next(
                                (
                                    item for item in q_items
                                    if item.get("status") == "COMPLETED" and item.get("video_path")
                                ),
                                None,
                            )
                        if active_item:
                            active_path = Path(active_item.get("video_path", ""))
                            active_vid = active_item.get("video_filename") or active_vid
                    if active_path and active_path.is_file():
                        from analytics.sensor_utils import find_paired_sensor_db
                        p_db = find_paired_sensor_db(str(active_path))

                    if not p_db:
                        for cand_name in ["sensors.sqlite", "chicken_telemetry.db"]:
                            cand = PROJECT_ROOT / "agent" / "data" / cand_name
                            if cand.is_file():
                                p_db = cand
                                break

                    if not p_db:
                        for d in self.settings.get("directories", []):
                            dp = Path(d)
                            if dp.is_dir():
                                for p in dp.glob("*.sqlite"):
                                    p_db = p
                                    break
                                if p_db:
                                    break
                                for p in dp.glob("*.db"):
                                    if "zampen" not in p.name:
                                        p_db = p
                                        break
                                if p_db:
                                    break

                    if p_db:
                        fallback_data = read_sensor_db_status(p_db, active_vid, limit_recent=30)
                        if fallback_data.get("available"):
                            sensor_data = fallback_data
                except Exception:
                    pass

            self.events.put(("status", statuses, health, health_error, queue_data, queue_error, sensor_data))
        except Exception as error:
            self.events.put(("status_error", str(error)))

    def _schedule_refresh(self) -> None:
        self._refresh_status()
        self.root.after(REFRESH_INTERVAL_MS, self._schedule_refresh)

    def _drain_events(self) -> None:
        try:
            while True:
                try:
                    event = self.events.get_nowait()
                except queue.Empty:
                    break
                if event[0] == "log":
                    self._log(event[1])
                elif event[0] == "status":
                    self.refresh_in_progress = False
                    try:
                        self._display_status(event[1], event[2], event[3])
                    except Exception as err:
                        self._log(f"Status display error: {err}")
                    try:
                        self._display_queue(event[4], event[5])
                    except Exception as err:
                        self._log(f"Queue display error: {err}")
                    if len(event) > 6:
                        try:
                            sensor_data = event[6] or getattr(self, "_cached_sensor_data", None)
                            self._display_sensors(sensor_data)
                        except Exception as err:
                            self._log(f"Sensor display error: {err}")
                    if self.refresh_pending:
                        self.refresh_pending = False
                        self.root.after(0, self._refresh_status)
                elif event[0] == "queue":
                    self._display_queue(event[1], event[2])
                elif event[0] == "status_error":
                    self.refresh_in_progress = False
                    error_message = str(event[1])
                    self._log(f"Status refresh failed: {error_message}")
                    queue_snapshot = None
                    try:
                        from local_store import RESULTS_DIR

                        snapshot_path = RESULTS_DIR / "queue_status.json"
                        if snapshot_path.is_file():
                            snapshot = json.loads(snapshot_path.read_text(encoding="utf-8"))
                            if isinstance(snapshot, dict):
                                queue_snapshot = snapshot
                    except (OSError, json.JSONDecodeError):
                        pass
                    self._display_queue(queue_snapshot, error_message)
                    if self.refresh_pending:
                        self.refresh_pending = False
                        self.root.after(1000, self._refresh_status)
                elif event[0] == "cancel_done":
                    self.cancel_in_progress = False
                    self.cancel_analysis_button.configure(text="Cancel analysis")
                    if event[1]:
                        self._log(event[2])
                    else:
                        messagebox.showerror("Could not cancel analysis", event[2])
                    self._refresh_status()
                elif event[0] == "reprocess_done":
                    self.reprocess_in_progress = False
                    self._sync_reprocess_button_state()
                    if event[1]:
                        self._log(event[2])
                    else:
                        messagebox.showerror("Could not reprocess video", event[2])
                    self._refresh_status()
                elif event[0] == "pause_done":
                    self.pause_in_progress = False
                    if event[1]:
                        self.queue_paused = bool(event[2])
                        self._log(event[3])
                    else:
                        messagebox.showerror("Could not update queue pause state", event[3])
                    self._refresh_status()
                elif event[0] == "initialize_done":
                    self._set_busy(False)
                    if event[1]:
                        messagebox.showinfo("Initialization complete", event[2])
                    else:
                        messagebox.showerror("Initialization failed", event[2])
                elif event[0] == "stop_done":
                    self.stopping_services = False
                    if event[1]:
                        self._log(event[2])
                    else:
                        self._log(f"Stop failed: {event[2]}")
                        messagebox.showerror("Could not stop ChickenSee", event[2])
                    self._refresh_status()
                elif event[0] == "start_done":
                    self.starting_services = False
                    if event[1]:
                        self._log(event[2])
                    else:
                        self._log(f"Start failed: {event[2]}")
                        messagebox.showerror("Could not start ChickenSee", event[2])
                    self._refresh_status()
                elif event[0] == "startup_done":
                    self._set_busy(False)
                    if event[1]:
                        messagebox.showinfo("Startup settings updated", event[2])
                    else:
                        messagebox.showerror(
                            "Startup setup failed",
                            "The startup installer failed. See the activity log for details.",
                        )
        except Exception as drain_err:
            self._log(f"UI drain event error: {drain_err}")
        finally:
            self.root.after(250, self._drain_events)

    def _display_status(self, statuses: Dict[str, List[int]], health, health_error) -> None:
        active = []
        for key, label in (
            ("sync-agent", "Folder watcher"),
            ("analytics-api", "Analytics API"),
            ("analytics-worker", "Video analyzer"),
        ):
            pids = statuses[key]
            label_text = f"Running · PID {pids[0]}" if pids else "Stopped"
            color = COLORS["green"] if pids else COLORS["red"]
            self.service_labels[key].configure(text=label_text, fg=color)
            if pids:
                active.append(label)

        if len(active) == 3:
            self.header_status.configure(
                text="●  All services running",
                bg=COLORS["green_soft"],
                fg=COLORS["green_text"],
            )
        elif active:
            self.header_status.configure(
                text=f"●  {len(active)} of 3 services running",
                bg=COLORS["amber_soft"],
                fg=COLORS["amber_text"],
            )
        else:
            self.header_status.configure(
                text="●  Services stopped",
                bg=COLORS["red_soft"],
                fg=COLORS["red_text"],
            )

        if health:
            job = health.get("system", {}).get("active_processing_job")
            self.job_label.configure(
                text=job or "Startup services are running; no video is being analyzed right now"
            )
            from local_store import get_dated_videos_dir
            today_dir = get_dated_videos_dir().name
            self.storage_label.configure(
                text=(
                    f"Completed: {health.get('storage', {}).get('completed_jobs', 0)}"
                    f"    Failed: {health.get('storage', {}).get('failed_jobs', 0)}"
                    f"    Dated Videos: videos/{today_dir}"
                    f"    Results: {self.settings['storage_root']}"
                    f"    Cloud sync: {'On' if self.settings['cloud_sync'] else 'Off'}"
                )
            )
        else:
            self.job_label.configure(
                text="Analytics API is not responding" if health_error else "Waiting for API…"
            )
            self.storage_label.configure(
                text="Services start automatically after Windows sign-in."
            )

        self._update_power_buttons(statuses)

    def _update_power_buttons(self, processes_or_running: Any = None) -> None:
        """Keep Start/Stop in one consistent visual language: filled when usable, muted otherwise."""
        if isinstance(processes_or_running, dict):
            is_running = any(bool(pids) for pids in processes_or_running.values())
        elif isinstance(processes_or_running, (list, tuple, set)):
            is_running = bool(processes_or_running)
        elif isinstance(processes_or_running, bool):
            is_running = processes_or_running
        elif processes_or_running is None:
            procs = find_service_processes()
            is_running = any(bool(pids) for pids in procs.values())
        else:
            is_running = bool(processes_or_running)

        busy = self.starting_services or self.stopping_services
        if self.starting_services:
            self.start_button.configure(
                state="disabled",
                style="StartDisabled.TButton",
                text="⏳ Starting ChickenSee…",
            )
            self.stop_button.configure(
                state="disabled",
                style="StopDisabled.TButton",
                text="■  Stop ChickenSee",
            )
        elif self.stopping_services:
            self.start_button.configure(
                state="disabled",
                style="StartDisabled.TButton",
                text="▶  Start ChickenSee",
            )
            self.stop_button.configure(
                state="disabled",
                style="StopDisabled.TButton",
                text="⏳ Stopping ChickenSee…",
            )
        elif is_running:
            self.start_button.configure(
                state="disabled",
                style="StartDisabled.TButton",
                text="▶  Start ChickenSee",
            )
            self.stop_button.configure(
                state="normal",
                style="Stop.TButton",
                text="■  Stop ChickenSee",
            )
        else:
            self.start_button.configure(
                state="normal",
                style="Start.TButton",
                text="▶  Start ChickenSee",
            )
            self.stop_button.configure(
                state="disabled",
                style="StopDisabled.TButton",
                text="■  Stop ChickenSee",
            )

    def _display_queue(self, queue_data, queue_error) -> None:
        if queue_data is None:
            queue_data = getattr(self, "_cached_queue_data", None)

        for item_id in self.queue_tree.get_children():
            self.queue_tree.delete(item_id)
        if "queue" in getattr(self, "tab_buttons", {}):
            items_list = queue_data.get("items", []) if queue_data else []
            badge_str = f" ({len(items_list)})" if items_list else ""
            self.tab_buttons["queue"].configure(text=f"⚡  Queue{badge_str}")

        if not queue_data:
            self.queue_active_label.configure(text="Queue Offline — Services Stopped or Starting")
            if hasattr(self, "queue_status_badge"):
                self.queue_status_badge.configure(
                    text="●  OFFLINE", bg=COLORS["red_soft"], fg=COLORS["red_text"]
                )
            self.queue_progress.configure(value=0)
            self.queue_summary.configure(
                text=(
                    "Queue data is temporarily unavailable. "
                    f"{queue_error or 'The next automatic refresh will retry.'}"
                )
            )
            return

        if "paused" in queue_data:
            self.queue_paused = bool(queue_data.get("paused", False))
        else:
            try:
                from local_store import is_queue_paused
                self.queue_paused = is_queue_paused()
            except Exception:
                self.queue_paused = False
        if hasattr(self, "pause_queue_button"):
            self.pause_queue_button.configure(
                state="disabled" if self.pause_in_progress else "normal",
                text=(
                    ("Pausing…" if not self.queue_paused else "Resuming…")
                    if self.pause_in_progress
                    else ("Resume queue" if self.queue_paused else "Pause queue")
                ),
            )

        items = queue_data.get("items", [])
        active = next(
            (item for item in items if item.get("status") == "PROCESSING"), None
        )
        if active:
            self.active_job_id = active.get("job_id")
            percentage = active.get("progress_percent")
            progress_text = format_queue_progress("PROCESSING", percentage)
            paused_suffix = "  ·  PAUSED" if self.queue_paused else ""
            self.queue_active_label.configure(
                text=f"{active.get('video_filename', 'Video')}  ·  {progress_text}{paused_suffix}"
            )
            if hasattr(self, "queue_status_badge"):
                if self.queue_paused:
                    self.queue_status_badge.configure(
                        text="●  PAUSED", bg=COLORS["amber_soft"], fg=COLORS["amber_text"]
                    )
                else:
                    self.queue_status_badge.configure(
                        text="●  PROCESSING", bg=COLORS["amber_soft"], fg=COLORS["amber_text"]
                    )
            self.queue_progress.configure(value=percentage or 0)
            self.cancel_analysis_button.configure(
                state="disabled" if self.cancel_in_progress else "normal",
                text="Cancelling…" if self.cancel_in_progress else "Cancel analysis",
            )
        else:
            self.active_job_id = None
            self.queue_active_label.configure(
                text="Queue paused — Click Resume queue to continue"
                if self.queue_paused
                else "No active analysis — Standby"
            )
            if hasattr(self, "queue_status_badge"):
                if self.queue_paused:
                    self.queue_status_badge.configure(
                        text="●  PAUSED", bg=COLORS["amber_soft"], fg=COLORS["amber_text"]
                    )
                else:
                    self.queue_status_badge.configure(
                        text="●  IDLE", bg=COLORS["green_soft"], fg=COLORS["green_text"]
                    )
            self.queue_progress.configure(value=0)
            self.cancel_analysis_button.configure(state="disabled", text="Cancel analysis")

        summary = queue_data.get("summary", {})
        directory_count = len(queue_data.get("watch_directories", []))
        refresh_time = datetime.now().strftime("%H:%M:%S")
        self.queue_summary.configure(
            text=(
                f"{summary.get('processing', 0)} processing  ·  "
                f"{summary.get('queued', 0)} queued  ·  "
                f"{summary.get('waiting', 0)} waiting for stable files  ·  "
                f"{summary.get('completed', 0)} completed  ·  "
                f"{summary.get('failed', 0)} failed  ·  "
                f"{summary.get('cancelled', 0)} cancelled  ·  "
                f"Watching {directory_count} folders  ·  Updated {refresh_time}"
            )
        )
        missing_directories = queue_data.get("missing_watch_directories", [])
        if missing_directories:
            self.queue_summary.configure(
                text=(
                    f"{self.queue_summary.cget('text')}  ·  Missing folders: "
                    + ", ".join(missing_directories)
                )
            )
        for warning in queue_data.get("warnings", []):
            self.queue_summary.configure(text=f"{self.queue_summary.cget('text')}  ·  {warning}")

        self._cached_queue_data = queue_data
        self._render_queue_tree()
        self._sync_reprocess_button_state()

    # ── Filter helpers ─────────────────────────────────────────────────────

    def _set_status_filter(self, status: str) -> None:
        """Update selected status and re-filter treeview."""
        self._queue_status_var.set(status)
        self._update_status_pills()
        self._apply_queue_filter()

    def _update_status_pills(self) -> None:
        """Sync pill button styling with current active status."""
        current = self._queue_status_var.get()
        pills = getattr(self, "_status_pills", {})
        for name, lbl in pills.items():
            if name == current:
                lbl.configure(bg=COLORS["primary"], fg="#ffffff")
            else:
                lbl.configure(bg=COLORS["surface_raised"], fg=COLORS["ink_dim"])

    def _on_status_pill_hover(self, status: str, is_hover: bool) -> None:
        if status == self._queue_status_var.get():
            return
        lbl = getattr(self, "_status_pills", {}).get(status)
        if lbl:
            if is_hover:
                lbl.configure(bg=COLORS["border"], fg=COLORS["ink"])
            else:
                lbl.configure(bg=COLORS["surface_raised"], fg=COLORS["ink_dim"])

    def _apply_queue_filter(self) -> None:
        """Re-render the treeview from the cached data with the current filter."""
        self._update_status_pills()
        if self._cached_queue_data is not None:
            self._render_queue_tree()
        self._sync_reprocess_button_state()

    def _render_queue_tree(self) -> None:
        """Clear and repopulate the queue treeview respecting current date/status filters."""
        queue_data = self._cached_queue_data
        if not queue_data:
            return

        prev_selection = list(self.queue_tree.selection())
        for item_id in self.queue_tree.get_children():
            self.queue_tree.delete(item_id)
        self._queue_items_by_iid = {}

        items = list(queue_data.get("items", []))
        HISTORY_STATUSES = {"COMPLETED", "CANCELLED", "FAILED"}
        active_items = [i for i in items if i.get("status", "") not in HISTORY_STATUSES]
        history_items = [i for i in items if i.get("status", "") in HISTORY_STATUSES]

        selected_date = getattr(self, "_queue_date_var", None)
        selected_date = selected_date.get() if selected_date else "All dates"
        selected_status = getattr(self, "_queue_status_var", None)
        selected_status = selected_status.get() if selected_status else "All"

        def _item_date_label(item: dict) -> str:
            for field in ("completed_at", "queued_at", "created_at"):
                raw = item.get(field)
                if raw:
                    try:
                        dt = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
                        local_date = dt.astimezone().date()
                        today = datetime.now().date()
                        delta = (today - local_date).days
                        if delta == 0:
                            return "Today  —  " + local_date.strftime("%B %d, %Y")
                        elif delta == 1:
                            return "Yesterday  —  " + local_date.strftime("%B %d, %Y")
                        else:
                            return local_date.strftime("%A, %B %d, %Y")
                    except Exception:
                        pass
            return "Date Unknown"

        # Apply status filter to history items
        if selected_status != "All":
            history_items = [
                i for i in history_items
                if i.get("status", "").upper() == selected_status.upper()
            ]

        # Build all date groups so we can populate the dropdown
        from collections import OrderedDict
        all_date_groups: OrderedDict = OrderedDict()
        for item in [i for i in items if i.get("status", "") in HISTORY_STATUSES]:
            lbl = _item_date_label(item)
            all_date_groups.setdefault(lbl, [])

        combo_values = ["All dates"] + list(all_date_groups.keys())
        if hasattr(self, "queue_date_combo"):
            current_val = self._queue_date_var.get()
            self.queue_date_combo["values"] = combo_values
            # If the previously selected date no longer exists, reset to All
            if current_val not in combo_values:
                self._queue_date_var.set("All dates")
                selected_date = "All dates"

        # Apply date filter to history items
        if selected_date != "All dates":
            history_items = [
                i for i in history_items
                if _item_date_label(i) == selected_date
            ]

        # Re-group filtered history by date
        date_groups: OrderedDict = OrderedDict()
        for item in history_items:
            lbl = _item_date_label(item)
            date_groups.setdefault(lbl, []).append(item)

        # ── Render active items (no grouping) ──────────────────────────
        for item in active_items:
            status = item.get("status", "UNKNOWN")
            progress = format_queue_progress(status, item.get("progress_percent"))
            frames = "—"
            if item.get("progress_frames") is not None and item.get("total_frames"):
                frames = f"{item['progress_frames']} / {item['total_frames']}"
            details = item.get("details") or item.get("video_path") or ""
            iid = f"item_{item['item_id']}"
            self._queue_items_by_iid[iid] = item
            self.queue_tree.insert(
                "",
                "end",
                iid=iid,
                values=(
                    item.get("video_filename", ""),
                    status.replace("_", " ").title(),
                    progress,
                    frames,
                    details,
                ),
                tags=(status.lower(),),
            )

        # ── Render history under collapsible date-group headers ────────
        for date_label, group in date_groups.items():
            group_iid = f"dg_{date_label.replace(' ', '_').replace(',', '').replace('—', '-')}"
            self.queue_tree.insert(
                "",
                "end",
                iid=group_iid,
                open=True,
                values=(
                    f"📅  {date_label}",
                    f"{len(group)} item{'s' if len(group) != 1 else ''}",
                    "", "", "",
                ),
                tags=("date_header",),
            )
            for item in group:
                status = item.get("status", "UNKNOWN")
                progress = format_queue_progress(status, item.get("progress_percent"))
                frames = "—"
                if item.get("progress_frames") is not None and item.get("total_frames"):
                    frames = f"{item['progress_frames']} / {item['total_frames']}"
                details = item.get("details") or item.get("video_path") or ""
                iid = f"item_{item['item_id']}"
                self._queue_items_by_iid[iid] = item
                self.queue_tree.insert(
                    group_iid,
                    "end",
                    iid=iid,
                    values=(
                        item.get("video_filename", ""),
                        status.replace("_", " ").title(),
                        progress,
                        frames,
                        details,
                    ),
                    tags=(status.lower(),),
                )

        # Preserve row selection across periodic queue auto-refreshes so the user can
        # reliably click "Reprocess selected" on a cancelled or failed video.
        restored = [iid for iid in prev_selection if iid in self._queue_items_by_iid]
        if restored:
            self.queue_tree.selection_set(restored)
        self._sync_reprocess_button_state()


    def _set_busy(self, busy: bool) -> None:
        state = "disabled" if busy else "normal"
        for widget in self.setup.winfo_children():
            self._set_widget_state(widget, state)

    def _set_widget_state(self, widget, state: str) -> None:
        try:
            if isinstance(widget, (ttk.Button, ttk.Entry, ttk.Checkbutton, ttk.Combobox)):
                widget.configure(state=state)
        except tk.TclError:
            pass
        for child in widget.winfo_children():
            self._set_widget_state(child, state)

    def _display_sensors(self, sensor_data: Optional[Dict[str, Any]]) -> None:
        if not hasattr(self, "sensor_cards"):
            return

        if sensor_data and sensor_data.get("available"):
            self._cached_sensor_data = sensor_data
        else:
            sensor_data = getattr(self, "_cached_sensor_data", None)

        if not sensor_data or not sensor_data.get("available"):
            if hasattr(self, "dash_sensor_badge"):
                self.dash_sensor_badge.configure(
                    text="●  STANDBY (NO DB)", bg=COLORS["surface_raised"], fg=COLORS["muted"]
                )
                self.dash_temp_label.configure(text="-- °C")
                self.dash_humidity_label.configure(text="-- %")
                self.dash_ammonia_label.configure(text="-- ppm")
                self.dash_thi_label.configure(text="--")
                self.dash_sensor_detail.configure(
                    text="No sensor database currently paired. Save .sqlite/.db sensor files in your video folders."
                )

            self.sensors_video_title.configure(text="🎬  No video actively paired")
            self.sensors_db_title.configure(text="💾  Database: No paired SQLite database detected")
            self.sensors_db_path_label.configure(text="Place sensors.sqlite alongside video files in your watch folders")
            self.sensors_sync_badge.configure(
                text="●  STANDBY", bg=COLORS["surface_raised"], fg=COLORS["muted"]
            )
            for cid in self.sensor_cards:
                self.sensor_cards[cid]["val"].configure(text="--")
                self.sensor_cards[cid]["badge"].configure(text="No data")
                self.sensor_cards[cid]["sub"].configure(text="Waiting for sensor SQLite file")
            self.sensor_records_summary.configure(text="0 records loaded")
            for item_id in self.sensor_tree.get_children():
                self.sensor_tree.delete(item_id)
            return

        self._current_sensor_db_path = sensor_data.get("database_path")
        db_name = sensor_data.get("database_name", "sensors.sqlite")
        video_name = sensor_data.get("paired_video") or "Session Telemetry"
        total_records = sensor_data.get("total_records", 0)
        current = sensor_data.get("current") or {}
        summary = sensor_data.get("summary") or {}
        is_active = sensor_data.get("is_actively_processing", False)

        # Update Dashboard overview card
        if hasattr(self, "dash_sensor_badge"):
            badge_text = f"●  PAIRED: {db_name}" if not is_active else f"●  LIVE: {db_name}"
            badge_bg = COLORS["green_soft"] if is_active else COLORS["primary_soft"]
            badge_fg = COLORS["green_text"] if is_active else COLORS["primary_hover"]
            self.dash_sensor_badge.configure(text=badge_text, bg=badge_bg, fg=badge_fg)

            t_val = f"{current.get('temperature_c', '--')} °C" if current.get('temperature_c') is not None else "-- °C"
            h_val = f"{current.get('humidity_pct', '--')} %" if current.get('humidity_pct') is not None else "-- %"
            nh3 = current.get('ammonia_ppm')
            nh3_val = f"{nh3:.4f} ppm" if nh3 is not None else "-- ppm"
            thi_val = f"{current.get('heat_stress_level', 'Normal')} ({current.get('thi', '--')})"

            self.dash_temp_label.configure(text=t_val)
            self.dash_humidity_label.configure(text=h_val)
            self.dash_ammonia_label.configure(text=nh3_val)
            self.dash_thi_label.configure(text=thi_val)
            self.dash_sensor_detail.configure(
                text=f"Paired video: {video_name}  ·  Database: {db_name} ({total_records:,} sensor readings recorded)"
            )

        # Update Sensors page
        self.sensors_video_title.configure(text=f"🎬  Paired Video: {video_name}")
        self.sensors_db_title.configure(text=f"💾  Database: {db_name} ({total_records:,} sensor readings)")
        self.sensors_db_path_label.configure(text=sensor_data.get("database_path", ""))
        sync_text = "●  SYNCHRONIZED (ACTIVE)" if is_active else "●  PAIRED & READY"
        sync_bg = COLORS["green_soft"] if is_active else COLORS["primary_soft"]
        sync_fg = COLORS["green_text"] if is_active else COLORS["primary_hover"]
        self.sensors_sync_badge.configure(text=sync_text, bg=sync_bg, fg=sync_fg)

        # Temp card
        t = current.get("temperature_c")
        if t is not None:
            self.sensor_cards["temp"]["val"].configure(text=f"{t:.1f} °C")
            t_status = "Optimal (18–24°C)" if 18 <= t <= 24 else ("Warm" if t <= 30 else "Hot (>30°C)")
            t_color = COLORS["green_text"] if 18 <= t <= 24 else (COLORS["amber_text"] if t <= 30 else COLORS["red_text"])
            t_bg = COLORS["green_soft"] if 18 <= t <= 24 else (COLORS["amber_soft"] if t <= 30 else COLORS["red_soft"])
            self.sensor_cards["temp"]["badge"].configure(text=t_status, fg=t_color, bg=t_bg)
            t_sub = f"Min: {summary.get('temp_min_c', '--')}° | Max: {summary.get('temp_max_c', '--')}° | Avg: {summary.get('temp_avg_c', '--')}°"
            self.sensor_cards["temp"]["sub"].configure(text=t_sub)

        # Humidity card
        h = current.get("humidity_pct")
        if h is not None:
            self.sensor_cards["humidity"]["val"].configure(text=f"{h:.1f} %")
            h_status = "Comfort (50–70%)" if 50 <= h <= 70 else ("Dry (<50%)" if h < 50 else "Humid (>70%)")
            h_color = COLORS["green_text"] if 50 <= h <= 70 else COLORS["amber_text"]
            h_bg = COLORS["green_soft"] if 50 <= h <= 70 else COLORS["amber_soft"]
            self.sensor_cards["humidity"]["badge"].configure(text=h_status, fg=h_color, bg=h_bg)
            h_sub = f"Min: {summary.get('humidity_min_pct', '--')}% | Max: {summary.get('humidity_max_pct', '--')}% | Avg: {summary.get('humidity_avg_pct', '--')}%"
            self.sensor_cards["humidity"]["sub"].configure(text=h_sub)

        # Ammonia card
        nh3 = current.get("ammonia_ppm")
        if nh3 is not None:
            self.sensor_cards["ammonia"]["val"].configure(text=f"{nh3:.4f} ppm")
            a_status = "Safe (<20 ppm)" if nh3 < 20 else ("Warning (20–25)" if nh3 <= 25 else "Hazard (>25 ppm)")
            a_color = COLORS["green_text"] if nh3 < 20 else (COLORS["amber_text"] if nh3 <= 25 else COLORS["red_text"])
            a_bg = COLORS["green_soft"] if nh3 < 20 else (COLORS["amber_soft"] if nh3 <= 25 else COLORS["red_soft"])
            self.sensor_cards["ammonia"]["badge"].configure(text=a_status, fg=a_color, bg=a_bg)
            a_sub = f"Avg: {summary.get('ammonia_ppm_avg', '--')} ppm | Max: {summary.get('ammonia_ppm_max', '--')} ppm"
            self.sensor_cards["ammonia"]["sub"].configure(text=a_sub)

        # THI card
        thi = current.get("thi")
        stress = current.get("heat_stress_level", "Normal")
        if thi is not None:
            self.sensor_cards["thi"]["val"].configure(text=f"{thi:.1f}")
            s_color = COLORS["green_text"] if stress == "Normal" else (COLORS["amber_text"] if stress == "Moderate" else COLORS["red_text"])
            s_bg = COLORS["green_soft"] if stress == "Normal" else (COLORS["amber_soft"] if stress == "Moderate" else COLORS["red_soft"])
            self.sensor_cards["thi"]["badge"].configure(text=stress, fg=s_color, bg=s_bg)
            self.sensor_cards["thi"]["sub"].configure(text="THI Index (74 Mod, 79 Sev, 84 Emg)")

        # Populate table
        recent = sensor_data.get("recent_readings", [])
        self.sensor_records_summary.configure(text=f"Showing latest {len(recent)} of {total_records:,} sensor readings")
        for item_id in self.sensor_tree.get_children():
            self.sensor_tree.delete(item_id)

        for row in recent:
            st = (row.get("heat_stress_level") or "normal").lower()
            tag = "normal"
            if "emergency" in st or "severe" in st:
                tag = "severe"
            elif "mod" in st or "mild" in st:
                tag = "moderate"

            sound_lux_val = "—"
            if row.get("sound_db") is not None:
                sound_lux_val = f"{row['sound_db']:.1f} dB"
            elif row.get("lux") is not None:
                sound_lux_val = f"{row['lux']:.1f} lux"

            t_str = f"{row['temperature_c']:.1f}°" if row.get('temperature_c') is not None else "—"
            h_str = f"{row['humidity_pct']:.1f}%" if row.get('humidity_pct') is not None else "—"
            a_str = f"{row['ammonia_ppm']:.5f}" if row.get('ammonia_ppm') is not None else "—"
            thi_str = f"{row['thi']:.1f}" if row.get('thi') is not None else "—"

            self.sensor_tree.insert(
                "",
                "end",
                values=(
                    row.get("video_time", "—"),
                    str(row.get("captured_at", "—"))[:19].replace("T", " "),
                    t_str,
                    h_str,
                    a_str,
                    sound_lux_val,
                    thi_str,
                    row.get("heat_stress_level", "Normal"),
                ),
                tags=(tag,),
            )

    def _log(self, message: str) -> None:
        timestamp = datetime.now().strftime("%H:%M:%S")
        self.activity.configure(state="normal")
        self.activity.insert("end", f"[{timestamp}] {message}\n")
        self.activity.see("end")
        self.activity.configure(state="disabled")


def main() -> None:
    root = tk.Tk()
    try:
        ChickenSeeDesktop(root)
    except Exception as error:
        root.withdraw()
        messagebox.showerror("ChickenSee Error", f"ChickenSee encountered an error while starting:\n\n{error}")
        root.destroy()
        return
    root.mainloop()


if __name__ == "__main__":
    main()
