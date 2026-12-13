#!/usr/bin/env python3
"""Archive local replays into a durable store.

The WoWS client keeps only the LAST ~30 replays of the current version in the
replays root (older-version replays survive in version subfolders) — anything
not archived is silently deleted by the game. This script mirrors every
*.wowsreplay under the game's replays folder into a durable archive
(default `%LOCALAPPDATA%/WoWSP/replay-archive/`), skipping files already
archived (same relative path + same size). Safe to run repeatedly.

Usage:
  python scripts/experiments/archive_replays.py [--src DIR] [--dst DIR] [--dry-run]

Source resolution, first hit wins: ``--src``, then ``WOWSP_REPLAY_DIR``
(environment or the git-ignored repo-root ``.env``), then the detected
install's ``replays/`` folder.
"""

from __future__ import annotations

import argparse
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "utils"))
import env_paths  # noqa: E402  (scripts/utils is not a package)


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--src", type=Path, help="game replays folder (or WOWSP_REPLAY_DIR)")
    p.add_argument(
        "--dst",
        type=Path,
        default=Path.home() / "AppData/Local/WoWSP/replay-archive",
        help="durable archive folder",
    )
    p.add_argument("--dry-run", action="store_true")
    args = p.parse_args()

    try:
        src = env_paths.resolve_dir(
            args.src,
            what="the replays folder",
            flag="--src",
            env_key=env_paths.REPLAY_DIR_ENV,
            detect=env_paths.replay_dir_detector(),
        )
    except env_paths.MissingPath as exc:
        env_paths.die(str(exc))

    replays = sorted(src.rglob("*.wowsreplay"))
    new, kept = [], 0
    for replay in replays:
        rel = replay.relative_to(src)
        dst = args.dst / rel
        if dst.is_file() and dst.stat().st_size == replay.stat().st_size:
            kept += 1
            continue
        new.append((replay, dst))

    print(f"archive {args.dst}")
    print(f"  source replays: {len(replays)} (already archived {kept}, new {len(new)})")
    for replay, dst in new:
        print(f"  + {replay.relative_to(src)}")
        if not args.dry_run:
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(replay, dst)
    if args.dry_run:
        print("(dry run — nothing copied)")
    else:
        total = sum(1 for _ in args.dst.rglob("*.wowsreplay"))
        print(f"  archive now holds {total} replays")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
