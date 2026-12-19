#!/usr/bin/env python3
"""Enrich the win-probability dataset with paper strength from vortex.

Every replay carries its 24-player roster. The replay site's uploads skew
heavily to wins, so the match-state features alone cannot teach an early
prediction. What the state CANNOT know at t=0 is how good the two teams are;
the vortex endpoints answer that (wins, damage, frags), and the model learns
to trust them less as the battle state accumulates.

Realms: the replay descriptor carries no realm, so names are probed against
each cluster in parallel. Results are cached per name, so a re-run is free.

Usage:
  python scripts/experiments/enrich_vortex.py [--root DIR]

`--root` is the working folder holding `replays/` (the crawled corpus), the
`vortex_cache.json` scratch cache and the emitted `rosters.jsonl` — default
`scripts/experiments/out/winprob`. Nothing here writes outside that folder,
and the cache makes a re-run free.
"""
import json
import struct
import sys
import urllib.error
import urllib.parse
import urllib.request
from argparse import ArgumentParser
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

DEFAULT_ROOT = Path(__file__).resolve().parent / 'out' / 'winprob'
UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'
REALMS = [
    ('eu', 'vortex.worldofwarships.eu'),
    ('na', 'vortex.worldofwarships.com'),
    ('asia', 'vortex.worldofwarships.asia'),
    ('ru', 'vortex.korabli.su'),
    ('cn', 'vortex.wowsgame.cn'),
]
WORKERS = 96


def cache_read(cache_path):
    if cache_path.exists():
        try:
            return json.loads(cache_path.read_text())
        except json.JSONDecodeError:
            pass
    return {}


def cache_write(cache_path, c):
    tmp = cache_path.with_suffix('.tmp')
    tmp.write_text(json.dumps(c))
    tmp.replace(cache_path)


def fetch(url, timeout=12):
    req = urllib.request.Request(url, headers={'User-Agent': UA, 'Accept': 'application/json'})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode('utf-8'))


def probe(realm_host, name):
    realm, host = realm_host
    q = urllib.parse.quote(name, safe='')
    try:
        doc = fetch(f'https://{host}/api/accounts/search/{q}/?limit=3')
    except Exception:
        return None
    rows = doc.get('data') or []
    hit = next((r for r in rows if r.get('name', '').lower() == name.lower()), None)
    if not hit:
        return None
    stats = hit.get('statistics') or {}
    pvp = stats.get('pvp') or {}
    return {
        'realm': realm,
        'account_id': hit.get('spa_id'),
        'hidden': bool(hit.get('hidden')),
        'battles': pvp.get('battles_count'),
        'wins': pvp.get('wins'),
        'damage': pvp.get('damage_dealt'),
        'frags': pvp.get('frags'),
    }


def lookup(name):
    with ThreadPoolExecutor(max_workers=len(REALMS)) as pool:
        for res in pool.map(lambda rh: probe(rh, name), REALMS):
            if res:
                return res
    return None


def replay_roster(path):
    d = path.read_bytes()
    if len(d) < 16 or d[:4] != bytes([0x12, 0x32, 0x34, 0x11]):
        return []
    n = struct.unpack_from('<I', d, 8)[0]
    j = json.loads(d[12:12 + n].decode('utf-8'))
    out = []
    for v in j.get('vehicles') or []:
        nm = (v.get('name') or '').strip()
        if not nm:
            continue
        out.append({
            'name': nm,
            'relation': v.get('relation'),
            'ship_id': v.get('shipId'),
            'bot': nm.startswith(':') or 'IDS_' in nm or nm.startswith('#'),
        })
    return out


def main():
    ap = ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument(
        '--root',
        type=Path,
        default=DEFAULT_ROOT,
        help='working folder (replays/, vortex_cache.json, rosters.jsonl)',
    )
    args = ap.parse_args()
    root = args.root
    replays = root / 'replays'
    if not replays.is_dir():
        sys.exit(f'no replays folder under {root} — pass --root')
    cache_path = root / 'vortex_cache.json'
    out = root / 'rosters.jsonl'
    cache = cache_read(cache_path)
    paths = sorted(replays.glob('*.wowsreplay'))
    todo = []
    for path in paths:
        try:
            roster = replay_roster(path)
        except Exception as e:
            print(f'[skip] {path.name}: {e}', file=sys.stderr)
            continue
        if roster:
            todo.append((path, roster))
    names = sorted({p['name'] for _, rs in todo for p in rs
                    if not p['bot'] and p['name'] not in cache})
    print(f'{len(todo)} replays, {len(names)} names to resolve, {len(cache)} cached', flush=True)
    if names:
        with ThreadPoolExecutor(max_workers=WORKERS) as pool:
            futs = {pool.submit(lookup, n): n for n in names}
            done = 0
            for fut in as_completed(futs):
                n = futs[fut]
                try:
                    cache[n] = fut.result()
                except Exception:
                    cache[n] = None
                done += 1
                if done % 200 == 0:
                    cache_write(cache_path, cache)
                    hits = sum(1 for v in cache.values() if v)
                    print(f'  {done}/{len(names)} names, {hits} hits', flush=True)
        cache_write(cache_path, cache)
    with out.open('w') as f:
        for path, roster in todo:
            for p in roster:
                p['stats'] = None if p['bot'] else cache.get(p['name'])
            f.write(json.dumps({'replayId': path.name, 'players': roster}) + '\n')
    hits = sum(1 for v in cache.values() if v)
    print(f'{len(todo)} replays -> {out}  |  {hits}/{len(cache)} names resolved')


if __name__ == '__main__':
    main()
