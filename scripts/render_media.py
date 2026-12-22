#!/usr/bin/env python3
"""deterministic media renderer: builds resources/logo.png and real VS Code docs/media/hero.png."""

import http.server
import json
import os
import pathlib
import shutil
import socketserver
import struct
import subprocess
import sys
import tempfile
import threading
import time

ROOT = pathlib.Path(__file__).resolve().parents[1]
ICON_SVG = ROOT / "docs/media/icon.svg"
LOGO_SVG = ROOT / "resources/logo.svg"
LOGO_PNG = ROOT / "resources/logo.png"
CAPTURE_DRIVER = ROOT / "scripts/media/capture_driver.js"
HERO_PNG = ROOT / "docs/media/hero.png"
HERO_WIDTH = 1280
HERO_HEIGHT = 800
LOGO_SIZE = 256
MAX_HERO_BYTES = 500 * 1024

# deterministic FIM completion returned by the local mock /infill server.
MOCK_MODEL = "qwen3-coder-30b-a3b-instruct:Q8_0"
MOCK_COMPLETION = (
    "\n"
    "            if (!cached || !cached.length) continue;\n"
    "            const delta = prompt.slice(len);\n"
    "            if (cached[0].startsWith(delta)) {\n"
    "                return [cached[0].slice(delta.length), ...cached.slice(1)];\n"
    "            }"
)

# synthetic workspace fixture for cache.ts with zero external imports and an explicit FIM gap.
CACHE_FIXTURE = """// lru cache for completions, keyed by prefix, suffix, and prompt.
// supports forward-typing reuse by trimming the matching head off cached text.
export class LruCache {
    private map = new Map<string, string[]>();

    constructor(private maxKeys: number) {}

    static hash(prefix: string, suffix: string, prompt: string): string {
        const raw = `${prefix}\\0${suffix}\\0${prompt}`;
        let h = 0x811c9dc5;
        for (let i = 0; i < raw.length; i++) {
            h ^= raw.charCodeAt(i);
            h = Math.imul(h, 0x01000193);
        }
        return (h >>> 0).toString(16);
    }

    get(key: string): string[] | undefined {
        const value = this.map.get(key);
        if (value === undefined) return undefined;
        this.map.delete(key);
        this.map.set(key, value);
        return value;
    }

    put(key: string, value: string[]): void {
        if (this.maxKeys <= 0) return;
        this.map.delete(key);
        this.map.set(key, value);
        while (this.map.size > this.maxKeys) {
            const oldest = this.map.keys().next().value;
            if (oldest !== undefined) this.map.delete(oldest);
        }
    }

    // reuse a cached completion as the user types forward across a suggestion.
    lookupWithPromptPrefix(
        prefix: string,
        suffix: string,
        prompt: string,
    ): string[] | undefined {
        const direct = this.get(LruCache.hash(prefix, suffix, prompt));
        if (direct) return direct;

        for (let len = prompt.length - 1; len >= 0; len--) {
            const key = LruCache.hash(prefix, suffix, prompt.slice(0, len));
            const cached = this.get(key);
        }
        return undefined;
    }
}
"""
CURSOR_MARKER = "const cached = this.get(key);"


def render_logo_png() -> None:
    """render 256x256 transparent PNG from docs/media/icon.svg for the vsix listing."""
    if not ICON_SVG.is_file():
        raise FileNotFoundError(f"missing source icon: {ICON_SVG}")
    LOGO_SVG.write_text(ICON_SVG.read_text(encoding="utf-8"), encoding="utf-8")

    inkscape = shutil.which("inkscape")
    if inkscape:
        subprocess.run(
            [
                inkscape,
                str(ICON_SVG),
                "--export-type=png",
                f"--export-filename={LOGO_PNG}",
                "-w",
                str(LOGO_SIZE),
                "-h",
                str(LOGO_SIZE),
            ],
            check=True,
        )
        return

    magick = shutil.which("magick") or shutil.which("convert")
    if magick:
        subprocess.run(
            [
                magick,
                "-background",
                "none",
                "-density",
                "384",
                str(ICON_SVG),
                "-resize",
                f"{LOGO_SIZE}x{LOGO_SIZE}",
                str(LOGO_PNG),
            ],
            check=True,
        )
        return

    raise RuntimeError("need inkscape or imagemagick to render resources/logo.png")


def find_vscode_binary() -> str:
    """locate real VS Code / VSCodium binary."""
    for candidate in ("code", "codium", "code-insiders"):
        path = shutil.which(candidate)
        if path:
            return path
    raise RuntimeError("need code or codium installed to capture real VS Code hero screenshot")


def pick_xvfb_display() -> str:
    """find a free X11 display number for Xvfb."""
    for num in range(105, 190):
        if not pathlib.Path(f"/tmp/.X{num}-lock").exists():
            return f":{num}"
    raise RuntimeError("no free Xvfb display number available")


def build_settings(endpoint: str) -> dict:
    """build dark OLED #09090b VS Code settings wired to the local mock /infill server."""
    return {
        "workbench.colorTheme": "Default Dark Modern",
        "workbench.startupEditor": "none",
        "workbench.tips.enabled": False,
        "workbench.welcomePage.walkthroughs.openOnInstall": False,
        "workbench.layoutControl.enabled": False,
        "workbench.editor.showTabs": "multiple",
        "workbench.statusBar.visible": True,
        "workbench.activityBar.location": "default",
        "workbench.secondarySideBar.defaultVisibility": "hidden",
        "window.titleBarStyle": "custom",
        "window.menuBarVisibility": "hidden",
        "window.commandCenter": False,
        "window.newWindowDimensions": "default",
        "telemetry.telemetryLevel": "off",
        "update.mode": "none",
        "extensions.autoUpdate": False,
        "extensions.ignoreRecommendations": True,
        "security.workspace.trust.enabled": False,
        "git.enabled": False,
        "editor.fontSize": 14,
        "editor.lineHeight": 23,
        "editor.minimap.enabled": False,
        "editor.stickyScroll.enabled": False,
        "editor.renderWhitespace": "none",
        "editor.inlineSuggest.enabled": True,
        "editor.inlineSuggest.showToolbar": "never",
        "editor.cursorBlinking": "solid",
        "mortar.endpoint": endpoint,
        "mortar.model": MOCK_MODEL,
        "mortar.mode": "infill",
        "mortar.auto": True,
        "mortar.debounceMs": 50,
        "mortar.statusBar": True,
        "mortar.statusBarTimings": True,
        "mortar.ringNChunks": 0,
        "workbench.colorCustomizations": {
            "editor.background": "#09090b",
            "editor.foreground": "#ececee",
            "editor.lineHighlightBackground": "#121215",
            "editorLineNumber.foreground": "#52525b",
            "editorLineNumber.activeForeground": "#ff772f",
            "editorCursor.foreground": "#fff7ed",
            "editorGhostText.foreground": "#8b8b92",
            "editorGroupHeader.tabsBackground": "#09090b",
            "editorGroupHeader.tabsBorder": "#232329",
            "tab.activeBackground": "#121215",
            "tab.inactiveBackground": "#09090b",
            "tab.activeForeground": "#ececee",
            "tab.inactiveForeground": "#8b8b92",
            "tab.activeBorderTop": "#ff772f",
            "tab.border": "#232329",
            "sideBar.background": "#09090b",
            "sideBar.foreground": "#8b8b92",
            "sideBar.border": "#232329",
            "sideBarSectionHeader.background": "#09090b",
            "list.activeSelectionBackground": "#121215",
            "list.inactiveSelectionBackground": "#121215",
            "list.activeSelectionForeground": "#ececee",
            "list.inactiveSelectionForeground": "#ececee",
            "activityBar.background": "#09090b",
            "activityBar.foreground": "#ececee",
            "activityBar.inactiveForeground": "#52525b",
            "activityBar.border": "#232329",
            "activityBar.activeBorder": "#ff772f",
            "titleBar.activeBackground": "#09090b",
            "titleBar.activeForeground": "#8b8b92",
            "titleBar.border": "#232329",
            "statusBar.background": "#09090b",
            "statusBar.foreground": "#ececee",
            "statusBar.border": "#232329",
            "statusBar.debuggingBackground": "#09090b",
            "statusBar.noFolderBackground": "#09090b",
            "breadcrumb.background": "#09090b",
            "breadcrumb.foreground": "#8b8b92",
            "focusBorder": "#ff772f",
        },
    }


STRIPPED_ENV_KEYS = (
    "WAYLAND_DISPLAY",
    "WAYLAND_SOCKET",
    "ELECTRON_OZONE_PLATFORM_HINT",
    "XAUTHORITY",
    "VSCODE_IPC_HOOK_CLI",
    "ELECTRON_RUN_AS_NODE",
)


def build_capture_env(
    base_env: dict[str, str],
    *,
    display: str,
    target_file: pathlib.Path,
    secondary_file: pathlib.Path,
    cursor_line: int,
    cursor_col: int,
    endpoint: str,
) -> dict[str, str]:
    """force Electron/GTK strictly onto the headless Xvfb X11 display."""
    env = {k: v for k, v in base_env.items() if k not in STRIPPED_ENV_KEYS}
    env.update(
        {
            "DISPLAY": display,
            "XDG_SESSION_TYPE": "x11",
            "GDK_BACKEND": "x11",
            "MORTAR_CAPTURE_FILE": str(target_file),
            "MORTAR_CAPTURE_SECONDARY": str(secondary_file),
            "MORTAR_CAPTURE_LINE": str(cursor_line),
            "MORTAR_CAPTURE_COL": str(cursor_col),
            "MORTAR_CAPTURE_SERVER": endpoint,
        }
    )
    return env


def start_mock_server(display: str, out_png: pathlib.Path) -> tuple[socketserver.TCPServer, dict]:
    """start local 127.0.0.1 mock llama.cpp /infill + screenshot trigger server."""
    state = {"infillCount": 0, "captured": False}
    import_bin = shutil.which("import")
    if not import_bin:
        raise RuntimeError("need ImageMagick 'import' to capture Xvfb root window")

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, fmt: str, *args) -> None:
            return

        def _send_json(self, code: int, payload: dict) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:
            if self.path == "/v1/models":
                self._send_json(200, {"data": [{"id": MOCK_MODEL}]})
            elif self.path == "/status":
                self._send_json(200, state)
            else:
                self._send_json(404, {"error": "not found"})

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            if self.path == "/infill":
                req = json.loads(raw.decode("utf-8"))
                if req.get("n_predict", 1) == 0:
                    self._send_json(200, {"content": ""})
                    return
                state["infillCount"] += 1
                self._send_json(
                    200,
                    {
                        "content": MOCK_COMPLETION,
                        "timings": {"predicted_n": 28, "predicted_ms": 42.0},
                        "model": MOCK_MODEL,
                    },
                )
            elif self.path == "/capture":
                env = {k: v for k, v in os.environ.items() if k not in STRIPPED_ENV_KEYS}
                env["DISPLAY"] = display
                subprocess.run(
                    [import_bin, "-window", "root", "-silent", str(out_png)],
                    env=env,
                    check=True,
                )
                state["captured"] = True
                self._send_json(200, {"ok": True})
            else:
                self._send_json(404, {"error": "not found"})

    class ReusableServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
        allow_reuse_address = True
        daemon_threads = True

    server = ReusableServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, state


def prepare_workspace(workspace: pathlib.Path) -> tuple[pathlib.Path, int, int]:
    """populate a clean temp workspace from repo src/ with the FIM gap fixture."""
    src_dir = workspace / "src"
    src_dir.mkdir(parents=True, exist_ok=True)
    for src_file in sorted((ROOT / "src").glob("*.ts")):
        shutil.copy2(src_file, src_dir / src_file.name)
    target = src_dir / "cache.ts"
    target.write_text(CACHE_FIXTURE, encoding="utf-8")

    for idx, line in enumerate(CACHE_FIXTURE.splitlines()):
        if CURSOR_MARKER in line:
            return target, idx, len(line)
    raise RuntimeError("cursor marker not found in cache fixture")


def render_hero_png() -> None:
    """launch real VS Code under Xvfb with mortar + mock /infill and capture docs/media/hero.png."""
    if not (ROOT / "out/extension.js").is_file():
        raise FileNotFoundError("missing compiled out/extension.js; run make compile first")
    if not CAPTURE_DRIVER.is_file():
        raise FileNotFoundError(f"missing capture driver: {CAPTURE_DRIVER}")

    vscode_bin = find_vscode_binary()
    xvfb_bin = shutil.which("Xvfb")
    if not xvfb_bin:
        raise RuntimeError("need Xvfb installed to capture real VS Code headlessly")

    HERO_PNG.parent.mkdir(parents=True, exist_ok=True)
    display = pick_xvfb_display()
    xvfb = subprocess.Popen(
        [xvfb_bin, display, "-screen", "0", f"{HERO_WIDTH}x{HERO_HEIGHT}x24", "-ac", "-nolisten", "tcp"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    server = None
    try:
        time.sleep(0.5)
        server, state = start_mock_server(display, HERO_PNG)
        port = server.server_address[1]
        endpoint = f"http://127.0.0.1:{port}"

        with tempfile.TemporaryDirectory(prefix="mortar-media-", ignore_cleanup_errors=True) as tmp:
            tmp_path = pathlib.Path(tmp)
            workspace = tmp_path / "mortar"
            user_data = tmp_path / "user-data"
            ext_dir = tmp_path / "extensions"
            (user_data / "User").mkdir(parents=True, exist_ok=True)
            ext_dir.mkdir(parents=True, exist_ok=True)

            target_file, cursor_line, cursor_col = prepare_workspace(workspace)
            secondary_file = workspace / "src/templates.ts"
            (user_data / "User/settings.json").write_text(
                json.dumps(build_settings(endpoint), indent=2) + "\n",
                encoding="utf-8",
            )
            # seed window bounds to fill the 1280x800 Xvfb screen cleanly without a window manager.
            (user_data / "User/globalStorage").mkdir(parents=True, exist_ok=True)
            (user_data / "User/globalStorage/storage.json").write_text(
                json.dumps(
                    {
                        "windowsState": {
                            "lastActiveWindow": {
                                "uiState": {
                                    "mode": 0,
                                    "x": 0,
                                    "y": 0,
                                    "width": HERO_WIDTH,
                                    "height": HERO_HEIGHT,
                                }
                            }
                        }
                    },
                    indent=2,
                )
                + "\n",
                encoding="utf-8",
            )

            env = build_capture_env(
                os.environ,
                display=display,
                target_file=target_file,
                secondary_file=secondary_file,
                cursor_line=cursor_line,
                cursor_col=cursor_col,
                endpoint=endpoint,
            )
            proc = subprocess.run(
                [
                    vscode_bin,
                    "--wait",
                    "--no-sandbox",
                    "--ozone-platform=x11",
                    "--ozone-platform-hint=x11",
                    "--disable-gpu-sandbox",
                    "--disable-updates",
                    "--skip-welcome",
                    "--skip-release-notes",
                    "--disable-workspace-trust",
                    f"--user-data-dir={user_data}",
                    f"--extensions-dir={ext_dir}",
                    f"--extensionDevelopmentPath={ROOT}",
                    f"--extensionTestsPath={CAPTURE_DRIVER}",
                    str(workspace),
                ],
                env=env,
                capture_output=True,
                text=True,
                timeout=60,
            )
            if proc.returncode != 0 or not state["captured"]:
                raise RuntimeError(
                    f"real VS Code capture failed (rc={proc.returncode}, state={state})\n"
                    f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}"
                )
    finally:
        if server is not None:
            server.shutdown()
            server.server_close()
        xvfb.terminate()
        try:
            xvfb.wait(timeout=5)
        except subprocess.TimeoutExpired:
            xvfb.kill()


def verify_png(path: pathlib.Path, expected_w: int, expected_h: int, max_bytes: int | None = None) -> None:
    """verify PNG dimensions and size budget using stdlib only."""
    raw = path.read_bytes()
    if not raw.startswith(b"\x89PNG\r\n\x1a\n") or len(raw) < 24:
        raise ValueError(f"{path} is not a valid PNG")
    width, height = struct.unpack(">II", raw[16:24])
    if (width, height) != (expected_w, expected_h):
        raise ValueError(f"{path}: expected {expected_w}x{expected_h}, got {width}x{height}")
    if max_bytes is not None and len(raw) > max_bytes:
        raise ValueError(f"{path}: size {len(raw)} exceeds budget {max_bytes}")


def main() -> int:
    render_logo_png()
    verify_png(LOGO_PNG, LOGO_SIZE, LOGO_SIZE)
    render_hero_png()
    verify_png(HERO_PNG, HERO_WIDTH, HERO_HEIGHT, MAX_HERO_BYTES)
    print(f"ok: {LOGO_PNG.relative_to(ROOT)} ({LOGO_PNG.stat().st_size} bytes)")
    print(f"ok: {HERO_PNG.relative_to(ROOT)} ({HERO_PNG.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
