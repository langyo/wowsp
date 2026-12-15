#!/usr/bin/env python3
"""Mirror the webui production build into the HarmonyOS shell's rawfile directory.

UNTESTED SKELETON — generated 2026-12-15; no HarmonyOS device or DevEco
Studio run has validated it (see packages/harmony/README.md).

Usage (from anywhere; paths resolve from this file's location):

    python packages/harmony/sync_webui.py             # dist/webui -> rawfile/webui
    python packages/harmony/sync_webui.py --dry-run   # only list what would be copied

Source: <repo>/dist/webui — the output of `pnpm build`, the SAME production
build the Tauri shells embed through frontendDist.
Destination: entry/src/main/resources/rawfile/webui (gitignored except the
.gitkeep and README.md placeholders); DevEco packs it into the HAP as rawfile
assets, and Index.ets serves it through onInterceptRequest.

The mirror is exact: files that no longer exist in the source (stale hashed
chunks from an earlier build) are deleted so the HAP never accumulates dead
chunks; the two tracked placeholders are preserved.
"""

from __future__ import annotations

import argparse
import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parent.parent
SOURCE = REPO_ROOT / "dist" / "webui"
DEST = HERE / "entry" / "src" / "main" / "resources" / "rawfile" / "webui"
# Tracked placeholders that keep the gitignored directory alive and explain it.
PRESERVED = {".gitkeep", "README.md"}


def is_placeholder(path: Path) -> bool:
    """Only the two placeholders at the DEST root are preserved. dist/webui itself
    carries README.md/.gitkeep files in some sub-directories (the webui public
    dir's placeholders); those are ordinary build output and are mirrored or
    removed like everything else, or a stale one would never go away."""
    return path.parent == DEST and path.name in PRESERVED


def main() -> int:
    parser = argparse.ArgumentParser(description="Mirror dist/webui into the HarmonyOS shell rawfile dir.")
    parser.add_argument("--dry-run", action="store_true", help="only list the files that would be copied")
    args = parser.parse_args()

    if not (SOURCE / "index.html").is_file():
        print(f"error: {SOURCE / 'index.html'} not found - run `pnpm build` first", file=sys.stderr)
        return 2
    files = sorted(p for p in SOURCE.rglob("*") if p.is_file())
    if args.dry_run:
        for src in files:
            print(f"would copy {src.relative_to(SOURCE)}")
        print(f"{len(files)} files -> {DEST}")
        return 0

    DEST.mkdir(parents=True, exist_ok=True)
    # Delete stale files first (any depth), then prune the directories they
    # emptied — deepest first, so nested empties go before their parents.
    stale = [p for p in DEST.rglob("*") if p.is_file() and not is_placeholder(p)]
    for old in stale:
        old.unlink()
    for directory in sorted((p for p in DEST.rglob("*") if p.is_dir()), key=lambda p: len(p.parts), reverse=True):
        if not any(directory.iterdir()):
            directory.rmdir()
    for src in files:
        dst = DEST / src.relative_to(SOURCE)
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)  # copy2 keeps mtimes -> DevEco can package incrementally
    print(f"mirrored {len(files)} files: {SOURCE} -> {DEST}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
