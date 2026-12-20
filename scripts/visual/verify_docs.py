#!/usr/bin/env python3
"""Validate the committed docs screenshot gallery.

`shoot_docs.py` now refuses to capture a frame whose data gate fails, but a
whole-gallery check still catches the classes of damage that are visible only
from the files themselves: a stale tile left by an earlier run, a theme flip,
window chrome leaking back in, or a README/guide link pointing at a missing
file. Run this after `shoot_docs.py` (and in review) before committing.

Usage:
    python scripts/visual/verify_docs.py
"""
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from shoot_docs import (  # noqa: E402
    LOCALES, THEMES, VIEWS, edge_band, titlebar_toast_present, webp_name, wrong_theme,
)

EXPECT_SIZE = (2560, 1600)
MIN_BYTES = 20 * 1024


def verify_docs_set(repo_root: Path, expected_size: tuple[int, int] = EXPECT_SIZE) -> list[str]:
    """Return every problem found in docs/<lang>/screenshots (empty = clean)."""
    from PIL import Image

    problems: list[str] = []
    locales = list(LOCALES.values()) + ["ar"]
    for docs_lang in locales:
        out_dir = repo_root / "docs" / docs_lang / "screenshots"
        for mode, suffix, _ in THEMES:
            for view in VIEWS:
                p = out_dir / webp_name(view["stem"], suffix)
                if not p.is_file():
                    problems.append(f"missing {p.relative_to(repo_root)}")
                    continue
                if p.stat().st_size < MIN_BYTES:
                    problems.append(f"too small {p.relative_to(repo_root)} ({p.stat().st_size} B)")
                with Image.open(p) as im:
                    if im.size != expected_size:
                        problems.append(
                            f"wrong size {p.relative_to(repo_root)}: {im.size} != {expected_size}"
                        )
                theme = wrong_theme(p, mode == "dark")
                if theme:
                    problems.append(f"theme {p.relative_to(repo_root)}: {theme}")
                edge = edge_band(p)
                if edge:
                    problems.append(f"edge {p.relative_to(repo_root)}: {edge}")
                if titlebar_toast_present(p):
                    problems.append(f"titlebar toast in {p.relative_to(repo_root)}")

    # ar is the English UI (no Arabic app locale): every file must stay a
    # byte-identical copy of its en counterpart.
    for mode, suffix, _ in THEMES:
        for view in VIEWS:
            name = webp_name(view["stem"], suffix)
            en = repo_root / "docs" / "en" / "screenshots" / name
            ar = repo_root / "docs" / "ar" / "screenshots" / name
            if en.is_file() and ar.is_file() and en.read_bytes() != ar.read_bytes():
                problems.append(f"ar != en for {name}")

    # Every markdown image reference under README/docs must resolve.
    image_ref = re.compile(r"!\[[^\]]*\]\(([^)\s#]+)")
    markdown = [repo_root / "README.md"]
    markdown += sorted((repo_root / "docs").rglob("*.md"))
    for md in markdown:
        if not md.is_file():
            continue
        text = md.read_text(encoding="utf-8")
        for m in image_ref.finditer(text):
            target = m.group(1)
            if "://" in target:
                continue
            if not (md.parent / target).resolve().is_file():
                problems.append(f"broken image link {md.relative_to(repo_root)} -> {target}")

    return problems


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--repo-root", default=None)
    ap.add_argument("--viewport", default="1280x800",
                    help="CSS viewport the gallery was captured at (default: 1280x800)")
    ap.add_argument("--dpr", type=float, default=2.0,
                    help="device-pixel ratio the gallery was captured at (default: 2.0)")
    args = ap.parse_args()
    try:
        vw, vh = (int(n) for n in args.viewport.lower().split("x"))
    except ValueError:
        ap.error(f"--viewport must look like 1280x800, got {args.viewport!r}")
    root = Path(args.repo_root).resolve() if args.repo_root else Path(__file__).resolve().parents[2]
    problems = verify_docs_set(root, (int(vw * args.dpr), int(vh * args.dpr)))
    total = len(list((root / "docs").glob("*/screenshots/*.webp")))
    if problems:
        print(f"docs screenshots: {len(problems)} problem(s) across {total} file(s)", file=sys.stderr)
        for p in problems:
            print(f"  - {p}", file=sys.stderr)
        return 1
    print(f"docs screenshots: OK ({total} webp files, all locales/themes/views, links resolve)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
