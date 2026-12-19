#!/usr/bin/env python3
"""Fetch PvP replays from replayswows.com for the win-probability dataset.

Why this source: the KOTS/own replays the decision models were trained on were
already exported to JSONL, and the raw files are gone from every node (verified
2026-12-18). replayswows.com has a stable download endpoint and its replays
carry the full packet stream, including the BattleResults (0x22) frame our
scan_battle_results decodes into the win/loss label the model needs.
"""
from __future__ import annotations

import argparse
import json
import socket
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

UA = "wowsp-corpus-bot/1.0 (+https://github.com/langyo/wowsp; research)"
BASE = "https://replayswows.com"


def fetch_json(url: str, tries: int = 3) -> dict:
    for attempt in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
            with urllib.request.urlopen(req, timeout=45) as r:
                return json.loads(r.read().decode("utf-8"))
        except (urllib.error.URLError, socket.timeout, json.JSONDecodeError):
            if attempt + 1 == tries:
                raise
            time.sleep(2 + attempt * 3)
    raise RuntimeError("unreachable")


def list_page(page: int) -> list:
    doc = fetch_json(BASE + "/api/search/index?page=" + str(page))
    return doc.get("replays") or []


def download(replay_id: int, out_dir: Path):
    dst = out_dir / (str(replay_id) + ".wowsreplay")
    if dst.exists() and dst.stat().st_size > 0:
        return dst
    url = BASE + "/replay/download/" + str(replay_id)
    tmp = dst.with_suffix(".part")
    for attempt in range(3):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=180) as r, open(tmp, "wb") as f:
                while True:
                    chunk = r.read(1 << 20)
                    if not chunk:
                        break
                    f.write(chunk)
            if tmp.stat().st_size < 4096:
                tmp.unlink(missing_ok=True)
                return None
            tmp.rename(dst)
            return dst
        except (urllib.error.URLError, socket.timeout, OSError) as exc:
            if attempt + 1 == 3:
                tmp.unlink(missing_ok=True)
                print("[skip] " + str(replay_id) + ": " + str(exc), file=sys.stderr)
                return None
            time.sleep(3 + attempt * 5)
    return None


def version_key(v: str):
    try:
        return tuple(int(x) for x in v.split("."))
    except ValueError:
        return (0,)


def main() -> int:
    p = argparse.ArgumentParser(description="crawl replayswows.com")
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--pages", type=int, default=200)
    p.add_argument("--start-page", type=int, default=1)
    p.add_argument("--min-version", default="15.8.0")
    p.add_argument("--max", type=int, default=0)
    p.add_argument("--manifest", type=Path)
    args = p.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    kept = 0
    seen = set()
    man = args.manifest.open("a", encoding="utf-8") if args.manifest else None
    try:
        for page in range(args.start_page, args.start_page + args.pages):
            try:
                rows = list_page(page)
            except Exception as exc:
                print("[page " + str(page) + "] " + str(exc), file=sys.stderr)
                continue
            if not rows:
                print("[page " + str(page) + "] empty - end of list")
                break
            new = 0
            for row in rows:
                rid = row.get("id")
                ver = row.get("version") or ""
                mode = (row.get("scenario") or {}).get("modeName") or ""
                if rid is None or rid in seen:
                    continue
                seen.add(rid)
                if ver and version_key(ver) < version_key(args.min_version):
                    continue
                mu = mode.upper()
                if "PVE" in mu or "OPERATION" in mu or "COOPERATIVE" in mu:
                    continue
                if download(rid, args.out) is None:
                    continue
                kept += 1
                new += 1
                if man:
                    man.write(json.dumps({"id": rid, "version": ver, "mode": mode, "title": row.get("title")}, ensure_ascii=False) + "\n")
                    man.flush()
                if args.max and kept >= args.max:
                    print("[done] reached max " + str(args.max))
                    return 0
            print("[page " + str(page) + "] kept " + str(new) + " (total " + str(kept) + ")")
            time.sleep(1.0)
    finally:
        if man:
            man.close()
    print("[done] " + str(kept) + " replays into " + str(args.out))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
