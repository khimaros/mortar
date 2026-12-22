#!/usr/bin/env python3
"""end-to-end validation for release workflow, bump script, hygiene, and vsix artifacts."""

import hashlib
import json
import os
import pathlib
import re
import struct
import subprocess
import sys
import tempfile
import tomllib
import unittest
import xml.etree.ElementTree as ET
import zipfile
import zlib

ROOT = pathlib.Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github/workflows/release.yml"
RELEASE_NOTES = ROOT / ".github/release-notes.md"
MISE_TOML = ROOT / "mise.toml"
MAKEFILE = ROOT / "Makefile"
BUMP_SCRIPT = ROOT / "scripts/bump.py"
PACKAGE_JSON = ROOT / "package.json"
PACKAGE_LOCK = ROOT / "package-lock.json"
ICON_SVG = ROOT / "docs/media/icon.svg"
ICON_MONO_SVG = ROOT / "docs/media/icon-mono.svg"
HERO_PNG = ROOT / "docs/media/hero.png"
CAPTURE_DRIVER = ROOT / "scripts/media/capture_driver.js"
RENDER_MEDIA = ROOT / "scripts/render_media.py"
README_MD = ROOT / "README.md"

SHA_USES = re.compile(r"^\s*-?\s*uses:\s*([^\s#]+)")
FULL_SHA = re.compile(r"^[^@]+@[0-9a-f]{40}$")
BAD_TAG_GLOB = re.compile(r"v\[0-9\]\+")
MAKE_TARGET_RE = re.compile(r"^([A-Za-z0-9_.-]+)\s*:(?!=)")
LOCAL_PATH_RE = re.compile(r"(?:/home/[A-Za-z0-9._-]+/|/Users/[A-Za-z0-9._-]+/)")
EXACT_VER_RE = re.compile(r"^[0-9]+\.[0-9]+\.[0-9]+$")
REQUIRED_MAKE_TARGETS = (
    "build",
    "lint",
    "test",
    "test-e2e",
    "precommit",
    "bump",
    "release",
    "media",
    "clean",
    "clean-intermediates",
)
SKIP_DIRS = {".git", "node_modules", "out", "dist", ".vscode-test", "__pycache__"}
BINARY_SUFFIXES = {".png", ".vsix", ".ico", ".jpg", ".jpeg", ".gif", ".webp"}
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
EMBER_HEX = "#ff772f"


class ReleaseWorkflowTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.text = WORKFLOW.read_text(encoding="utf-8") if WORKFLOW.is_file() else ""

    def test_exists_and_ascii(self):
        self.assertTrue(WORKFLOW.is_file(), "missing .github/workflows/release.yml")
        self.assertTrue(self.text.isascii(), "workflow must be ASCII only")

    def test_tag_glob_has_no_regex_plus(self):
        self.assertTrue(self.text, "missing workflow content")
        top = self.text.split("\njobs:", 1)[0]
        self.assertIsNone(
            BAD_TAG_GLOB.search(top),
            "github actions tag filters use glob syntax, not regex '+'",
        )
        self.assertIn("v[0-9]*.[0-9]*.[0-9]*", top)

    def test_actions_pinned_to_full_sha(self):
        uses = [
            m.group(1)
            for line in self.text.splitlines()
            if (m := SHA_USES.match(line))
        ]
        self.assertTrue(uses, "expected at least one uses: step")
        for ref in uses:
            self.assertRegex(ref, FULL_SHA, f"action not pinned to 40-char sha: {ref}")

    def test_concurrency_and_least_privilege(self):
        self.assertIn("cancel-in-progress: false", self.text)
        top = self.text.split("\njobs:", 1)[0]
        self.assertIn("contents: read", top)
        self.assertNotIn("contents: write", top)

    def test_no_workflow_level_secrets(self):
        self.assertTrue(self.text, "missing workflow content")
        top = self.text.split("\njobs:", 1)[0]
        self.assertNotIn("secrets.", top, "scope secrets to individual steps, not workflow env")

    def test_mise_deterministic(self):
        self.assertIn('MISE_AUTO_INSTALL: "0"', self.text)
        self.assertIn("install_args:", self.text)

    def test_manifest_version_matches_tag(self):
        self.assertIn("GITHUB_REF_NAME#v", self.text)
        self.assertIn("package.json", self.text)

    def test_uses_gh_release_notes_and_checksums(self):
        self.assertNotIn("softprops/action-gh-release", self.text)
        self.assertIn("gh release create", self.text)
        self.assertIn("SHA256SUMS", self.text)
        self.assertIn(".github/release-notes.md", self.text)
        self.assertIn('--notes "$(cat .github/release-notes.md)" --generate-notes', self.text)

    def test_marketplace_publish_steps_step_scoped(self):
        jobs_part = self.text.split("\njobs:", 1)[1] if "\njobs:" in self.text else ""
        self.assertIn("secrets.VSCE_PAT", jobs_part)
        self.assertIn("secrets.OVSX_PAT", jobs_part)
        self.assertIn("vsce publish", jobs_part)
        self.assertIn("ovsx publish", jobs_part)


class ReleaseMetadataAndHygieneTest(unittest.TestCase):
    def test_release_notes_exists_and_ascii(self):
        self.assertTrue(RELEASE_NOTES.is_file(), "missing .github/release-notes.md")
        text = RELEASE_NOTES.read_text(encoding="utf-8")
        self.assertTrue(text.isascii(), "release notes must be ASCII only")
        self.assertIn("## install", text)
        self.assertIn("## quick start", text)
        self.assertIn("SHA256SUMS", text)
        self.assertIn("code --install-extension", text)
        self.assertIn("Open VSX", text)

    def test_mise_toml_pins_toolchains(self):
        self.assertTrue(MISE_TOML.is_file(), "missing mise.toml")
        raw = MISE_TOML.read_text(encoding="utf-8")
        self.assertTrue(raw.isascii(), "mise.toml must be ASCII only")
        tools = tomllib.loads(raw).get("tools", {})
        for tool in ("node", "python"):
            self.assertIn(tool, tools, f"mise.toml missing pinned {tool}")
            self.assertRegex(str(tools[tool]), EXACT_VER_RE, f"{tool} must be pinned to X.Y.Z")

    def test_makefile_canonical_targets(self):
        text = MAKEFILE.read_text(encoding="utf-8")
        self.assertTrue(text.isascii(), "Makefile must be ASCII only")
        targets = {
            m.group(1)
            for line in text.splitlines()
            if (m := MAKE_TARGET_RE.match(line))
        }
        missing = [t for t in REQUIRED_MAKE_TARGETS if t not in targets]
        self.assertEqual(missing, [], f"Makefile missing canonical targets: {missing}")

    def test_package_and_lockfile_versions_match(self):
        pkg = json.loads(PACKAGE_JSON.read_text(encoding="utf-8"))
        lock = json.loads(PACKAGE_LOCK.read_text(encoding="utf-8"))
        self.assertEqual(pkg["version"], lock.get("version"))
        self.assertEqual(pkg["version"], lock.get("packages", {}).get("", {}).get("version"))

    def test_repo_files_ascii_and_no_local_paths(self):
        issues = []
        for path in sorted(ROOT.rglob("*")):
            if not path.is_file():
                continue
            if any(part in SKIP_DIRS for part in path.relative_to(ROOT).parts):
                continue
            if path.suffix.lower() in BINARY_SUFFIXES:
                continue
            rel = path.relative_to(ROOT)
            text = path.read_text(encoding="utf-8")
            if not text.isascii():
                issues.append(f"{rel}: contains non-ASCII characters")
            if LOCAL_PATH_RE.search(text):
                issues.append(f"{rel}: contains local home path")
        self.assertEqual(issues, [], "\n".join(issues))


class BumpScriptTest(unittest.TestCase):
    def _run_bump(self, initial_ver: str, *extra_args: str) -> tuple[dict, dict, str]:
        self.assertTrue(BUMP_SCRIPT.is_file(), "missing scripts/bump.py")
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / "package.json").write_text(
                json.dumps({"name": "mortar", "version": initial_ver}, indent=2) + "\n",
                encoding="utf-8",
            )
            (root / "package-lock.json").write_text(
                json.dumps(
                    {
                        "name": "mortar",
                        "version": initial_ver,
                        "lockfileVersion": 3,
                        "packages": {
                            "": {"name": "mortar", "version": initial_ver},
                            "node_modules/foo": {"version": "1.0.0"},
                        },
                    },
                    indent=2,
                )
                + "\n",
                encoding="utf-8",
            )
            proc = subprocess.run(
                [sys.executable, str(BUMP_SCRIPT), "--root", str(root), *extra_args],
                capture_output=True,
                text=True,
                check=True,
            )
            pkg = json.loads((root / "package.json").read_text(encoding="utf-8"))
            lock = json.loads((root / "package-lock.json").read_text(encoding="utf-8"))
            return pkg, lock, proc.stdout

    def test_default_minor_bump_resets_patch(self):
        pkg, lock, out = self._run_bump("0.9.6")
        self.assertEqual(pkg["version"], "0.10.0")
        self.assertEqual(lock["version"], "0.10.0")
        self.assertEqual(lock["packages"][""]["version"], "0.10.0")
        self.assertEqual(lock["packages"]["node_modules/foo"]["version"], "1.0.0")
        self.assertIn("v0.10.0", out)

    def test_patch_major_and_explicit_version(self):
        pkg, lock, _ = self._run_bump("0.1.0", "--level", "patch")
        self.assertEqual((pkg["version"], lock["version"]), ("0.1.1", "0.1.1"))
        pkg, lock, _ = self._run_bump("0.9.6", "--level", "major")
        self.assertEqual((pkg["version"], lock["version"]), ("1.0.0", "1.0.0"))
        pkg, lock, _ = self._run_bump("0.1.0", "--version", "2.3.4")
        self.assertEqual((pkg["version"], lock["version"]), ("2.3.4", "2.3.4"))


class VsixArtifactTest(unittest.TestCase):
    def test_dist_vsix_and_checksums(self):
        version = json.loads(PACKAGE_JSON.read_text(encoding="utf-8"))["version"]
        vsix = ROOT / "dist" / f"mortar-{version}.vsix"
        sums = ROOT / "dist" / "SHA256SUMS"
        require_e2e = os.environ.get("MORTAR_TEST_E2E") == "1"
        if not require_e2e and not (vsix.is_file() and sums.is_file()):
            self.skipTest("run via make test-e2e (or after make release) to verify dist artifact")

        self.assertTrue(vsix.is_file(), f"missing built artifact: {vsix}")
        self.assertTrue(sums.is_file(), f"missing checksum file: {sums}")

        expected_sha = hashlib.sha256(vsix.read_bytes()).hexdigest()
        sums_lines = [line.strip() for line in sums.read_text(encoding="utf-8").splitlines() if line.strip()]
        self.assertIn(f"{expected_sha}  {vsix.name}", sums_lines)

        with zipfile.ZipFile(vsix, "r") as zf:
            names = set(zf.namelist())
            for req in (
                "extension/package.json",
                "extension/out/extension.js",
                "extension/resources/logo.png",
                "extension/readme.md",
                "extension/LICENSE.txt",
            ):
                self.assertIn(req, names, f"missing {req} inside {vsix.name}")

            packaged_pkg = json.loads(zf.read("extension/package.json").decode("utf-8"))
            self.assertEqual(packaged_pkg["version"], version)

            forbidden = [
                n
                for n in names
                if n.endswith((".ts", ".map"))
                or n.startswith(("extension/src/", "extension/test/", "extension/scripts/", "extension/dist/", "extension/.github/", "extension/docs/"))
            ]
            self.assertEqual(forbidden, [], f"unexpected files in vsix: {forbidden}")


def _svg_geometry(path: pathlib.Path) -> list[tuple[str, tuple[tuple[str, str], ...]]]:
    """extract ordered primitive geometry tuples from an SVG for 1:1 parity checks."""
    tree = ET.fromstring(path.read_text(encoding="utf-8"))
    geom = []
    for elem in tree:
        tag = elem.tag.split("}", 1)[-1]
        keys = ("x", "y", "width", "height", "rx", "x1", "y1", "x2", "y2")
        attrs = tuple((k, elem.attrib[k]) for k in keys if k in elem.attrib)
        geom.append((tag, attrs))
    return geom


def _png_info(path: pathlib.Path) -> tuple[int, int, int, int, bytes]:
    """parse PNG IHDR and concatenated IDAT bytes using stdlib only."""
    raw = path.read_bytes()
    if not raw.startswith(PNG_SIGNATURE):
        raise ValueError(f"{path} is not a valid PNG")
    pos, idat = 8, bytearray()
    width = height = bit_depth = color_type = 0
    while pos < len(raw):
        length = int.from_bytes(raw[pos : pos + 4], "big")
        ctype = raw[pos + 4 : pos + 8]
        chunk = raw[pos + 8 : pos + 8 + length]
        pos += 12 + length
        if ctype == b"IHDR":
            width, height, bit_depth, color_type = struct.unpack(">IIBB", chunk[:10])
        elif ctype == b"IDAT":
            idat.extend(chunk)
        elif ctype == b"IEND":
            break
    return width, height, bit_depth, color_type, bytes(idat)


def _png_pixel(path: pathlib.Path, x: int, y: int) -> tuple[int, int, int, int]:
    """read an RGBA pixel from an 8-bit RGB or RGBA PNG using stdlib only."""
    width, height, bit_depth, color_type, idat = _png_info(path)
    if bit_depth != 8 or color_type not in (2, 6):
        raise ValueError(f"unsupported PNG format in {path}: depth={bit_depth} type={color_type}")
    bpp = 3 if color_type == 2 else 4
    stride = width * bpp
    data = zlib.decompress(idat)
    prev = bytearray(stride)
    for row in range(y + 1):
        base = row * (stride + 1)
        ftype = data[base]
        cur = bytearray(data[base + 1 : base + 1 + stride])
        for i in range(stride):
            a = cur[i - bpp] if i >= bpp else 0
            b = prev[i]
            c = prev[i - bpp] if i >= bpp else 0
            if ftype == 1:
                cur[i] = (cur[i] + a) & 0xFF
            elif ftype == 2:
                cur[i] = (cur[i] + b) & 0xFF
            elif ftype == 3:
                cur[i] = (cur[i] + ((a + b) >> 1)) & 0xFF
            elif ftype == 4:
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pr = a if pa <= pb and pa <= pc else (b if pb <= pc else c)
                cur[i] = (cur[i] + pr) & 0xFF
        prev = cur
    px = prev[x * bpp : (x + 1) * bpp]
    return (px[0], px[1], px[2], px[3] if bpp == 4 else 255)


class BrandAndMediaTest(unittest.TestCase):
    def test_icons_exist_valid_and_geometry_parity(self):
        for path in (ICON_SVG, ICON_MONO_SVG):
            self.assertTrue(path.is_file(), f"missing {path}")
            text = path.read_text(encoding="utf-8")
            self.assertTrue(text.isascii(), f"{path} must be ASCII only")
            self.assertLessEqual(path.stat().st_size, 10 * 1024, f"{path} exceeds 10 KB")
            self.assertIn('viewBox="0 0 48 48"', text)
            self.assertNotIn("<text", text)
            self.assertNotIn("<filter", text)
            self.assertNotIn("<image", text)

        color_text = ICON_SVG.read_text(encoding="utf-8")
        mono_text = ICON_MONO_SVG.read_text(encoding="utf-8")
        self.assertIn(EMBER_HEX, color_text)
        self.assertIn('fill="none"', mono_text)
        self.assertIn('stroke="currentColor"', mono_text)
        self.assertEqual(
            _svg_geometry(ICON_SVG),
            _svg_geometry(ICON_MONO_SVG),
            "icon.svg and icon-mono.svg must have strict 1:1 geometry parity",
        )

    def test_package_icon_parity(self):
        pkg = json.loads(PACKAGE_JSON.read_text(encoding="utf-8"))
        icon_rel = pkg.get("icon", "")
        self.assertTrue(icon_rel, "package.json missing icon field")
        icon_png = ROOT / icon_rel
        self.assertTrue(icon_png.is_file(), f"missing packaged icon: {icon_png}")
        width, height, *_ = _png_info(icon_png)
        self.assertEqual(width, height, "packaged extension icon must be square")
        self.assertGreaterEqual(width, 128, "packaged extension icon must be >= 128px")

        logo_svg = ROOT / "resources/logo.svg"
        if logo_svg.is_file():
            self.assertEqual(
                logo_svg.read_text(encoding="utf-8"),
                ICON_SVG.read_text(encoding="utf-8"),
                "resources/logo.svg must match docs/media/icon.svg",
            )

        # confirm regenerated PNG has transparent corners and #ff772f ember infill pixels.
        self.assertEqual(_png_pixel(icon_png, 0, 0)[3], 0, "icon PNG corners must be transparent")
        sample = _png_pixel(icon_png, int(width * 0.54), int(height * 0.57))
        self.assertGreater(sample[3], 200, "expected opaque ember infill block")
        self.assertLessEqual(abs(sample[0] - 0xFF), 8)
        self.assertLessEqual(abs(sample[1] - 0x77), 8)
        self.assertLessEqual(abs(sample[2] - 0x2F), 8)

    def test_hero_media_spec_and_readme_link(self):
        self.assertTrue(HERO_PNG.is_file(), f"missing {HERO_PNG}")
        self.assertLessEqual(HERO_PNG.stat().st_size, 500 * 1024, "hero.png exceeds 500 KB")
        width, height, *_ = _png_info(HERO_PNG)
        self.assertEqual((width, height), (1280, 800), "hero.png must be 1280x800")

        corner = _png_pixel(HERO_PNG, 4, 4)[:3]
        self.assertEqual(corner, (0x09, 0x09, 0x0B), f"expected #09090b OLED canvas, got {corner}")

        self.assertTrue(CAPTURE_DRIVER.is_file(), f"missing {CAPTURE_DRIVER}")
        driver = CAPTURE_DRIVER.read_text(encoding="utf-8")
        self.assertTrue(driver.isascii(), "capture_driver.js must be ASCII only")
        self.assertIn("mortar.triggerCompletion", driver)

        self.assertTrue(RENDER_MEDIA.is_file(), f"missing {RENDER_MEDIA}")
        renderer = RENDER_MEDIA.read_text(encoding="utf-8")
        self.assertTrue(renderer.isascii(), "render_media.py must be ASCII only")
        for token in (
            "#09090b",
            "#121215",
            EMBER_HEX,
            "--ozone-platform=x11",
            "WAYLAND_DISPLAY",
            "WAYLAND_SOCKET",
            "ELECTRON_OZONE_PLATFORM_HINT",
            "XDG_SESSION_TYPE",
            "GDK_BACKEND",
        ):
            self.assertIn(token, renderer)

        readme = README_MD.read_text(encoding="utf-8")
        self.assertIn("docs/media/hero.png", readme)

    def test_render_media_env_isolates_x11_xvfb(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        try:
            import render_media
        finally:
            sys.path.pop(0)

        base_env = {
            "PATH": "/usr/bin",
            "DISPLAY": ":0",
            "WAYLAND_DISPLAY": "wayland-0",
            "WAYLAND_SOCKET": "3",
            "ELECTRON_OZONE_PLATFORM_HINT": "auto",
            "XDG_SESSION_TYPE": "wayland",
            "GDK_BACKEND": "wayland",
            "XAUTHORITY": "/run/user/1000/.mutter-Xwaylandauth",
            "VSCODE_IPC_HOOK_CLI": "/tmp/ipc.sock",
        }
        env = render_media.build_capture_env(
            base_env,
            display=":123",
            target_file=pathlib.Path("/tmp/cache.ts"),
            secondary_file=pathlib.Path("/tmp/templates.ts"),
            cursor_line=10,
            cursor_col=20,
            endpoint="http://127.0.0.1:9999",
        )
        for stripped in (
            "WAYLAND_DISPLAY",
            "WAYLAND_SOCKET",
            "ELECTRON_OZONE_PLATFORM_HINT",
            "XAUTHORITY",
            "VSCODE_IPC_HOOK_CLI",
        ):
            self.assertNotIn(stripped, env, f"{stripped} must be stripped from capture env")
        self.assertEqual(env["DISPLAY"], ":123")
        self.assertEqual(env["XDG_SESSION_TYPE"], "x11")
        self.assertEqual(env["GDK_BACKEND"], "x11")


if __name__ == "__main__":
    unittest.main()
