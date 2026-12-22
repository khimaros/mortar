#!/usr/bin/env python3
"""file-only version bumper for package.json and package-lock.json (no git mutations)."""

import argparse
import json
import pathlib
import re
import sys

SEMVER_RE = re.compile(r"^([0-9]+)\.([0-9]+)\.([0-9]+)$")


def compute_next_version(current: str, level: str, explicit: str | None) -> str:
    """compute target X.Y.Z version from current version, level (minor default), or explicit."""
    if explicit:
        clean = explicit.lstrip("v")
        if not SEMVER_RE.match(clean):
            raise ValueError(f"invalid version {explicit!r}; expected X.Y.Z")
        return clean
    match = SEMVER_RE.match(current)
    if not match:
        raise ValueError(f"cannot parse current version {current!r}")
    major, minor, patch = int(match.group(1)), int(match.group(2)), int(match.group(3))
    if level == "major":
        return f"{major + 1}.0.0"
    if level == "minor":
        return f"{major}.{minor + 1}.0"
    if level == "patch":
        return f"{major}.{minor}.{patch + 1}"
    raise ValueError(f"unknown level {level!r}; expected patch, minor, or major")


def bump_package_files(root: pathlib.Path, level: str, explicit: str | None) -> tuple[str, str]:
    """update version in package.json and root entries of package-lock.json."""
    pkg_path = root / "package.json"
    pkg_text = pkg_path.read_text(encoding="utf-8")
    pkg = json.loads(pkg_text)
    old_ver = str(pkg["version"])
    new_ver = compute_next_version(old_ver, level, explicit)

    pkg["version"] = new_ver
    pkg_path.write_text(json.dumps(pkg, indent=2) + "\n", encoding="utf-8")

    lock_path = root / "package-lock.json"
    if lock_path.is_file():
        lock = json.loads(lock_path.read_text(encoding="utf-8"))
        if "version" in lock:
            lock["version"] = new_ver
        root_pkg = lock.get("packages", {}).get("")
        if isinstance(root_pkg, dict) and "version" in root_pkg:
            root_pkg["version"] = new_ver
        lock_path.write_text(json.dumps(lock, indent=2) + "\n", encoding="utf-8")

    return old_ver, new_ver


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="bump project version (file-only, no git mutations).")
    parser.add_argument("--root", type=pathlib.Path, default=pathlib.Path.cwd())
    parser.add_argument("--level", choices=("patch", "minor", "major"), default="minor")
    parser.add_argument("--version", default=None, help="explicit target version X.Y.Z")
    args = parser.parse_args(argv)

    old_ver, new_ver = bump_package_files(args.root.resolve(), args.level, args.version)
    print(f"bumped version: {old_ver} -> {new_ver}")
    print("next steps (after reviewing git diff and running make precommit):")
    print(f'  git commit -am "release v{new_ver}" && git tag v{new_ver} && git push && git push origin v{new_ver}')
    return 0


if __name__ == "__main__":
    sys.exit(main())
