#!/usr/bin/env python3
"""Join the extracted match state with the vortex paper strength.

Emits one row per (replay, t) with both the state differential (alive / hp /
caps) and the PAPER differential (team average win rate and damage, from the
vortex rows the enrichment pass cached). The paper terms are what the model
can use at t=0, when the state carries no information yet.
"""
import json
from argparse import ArgumentParser
from pathlib import Path

DEFAULT_ROOT = Path(__file__).resolve().parent / 'out' / 'winprob'
KEEP_MODES = {'pvp', 'ranked'}


def load_rosters(path):
    out = {}
    for line in path.open():
        r = json.loads(line)
        out[r['replayId']] = r['players']
    return out


def side_of(p):
    """Recorder-relative side: relation 0/1 = ally, >=2 = enemy (None = skip)."""
    rel = p.get('relation')
    if rel is None:
        return None
    return 'us' if rel in (0, 1) else 'them'


def summary(players, side):
    rows = [p.get('stats') for p in players if side_of(p) == side and not p.get('bot')]
    rows = [r for r in rows if r and r.get('battles')]
    if not rows:
        return None
    def mean(key):
        vals = [r[key] for r in rows if r.get(key) is not None]
        return sum(vals) / len(vals) if vals else None
    def wr_mean():
        pairs = [(r['wins'], r['battles']) for r in rows
                 if r.get('wins') is not None and r.get('battles')]
        if not pairs:
            return None
        return sum(w for w, _ in pairs) / sum(b for _, b in pairs)
    def dmg_mean():
        vals = [r['damage'] / r['battles'] for r in rows
                if r.get('damage') is not None and r.get('battles')]
        return sum(vals) / len(vals) if vals else None
    return {
        'known': len(rows),
        'wr': wr_mean(),
        'dmg': dmg_mean(),
        'battles': mean('battles'),
    }


def main():
    ap = ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument('--root', type=Path, default=DEFAULT_ROOT,
                    help='working folder holding rows.jsonl / rosters.jsonl / joined.jsonl')
    ap.add_argument('--rows', type=Path, default=None, help='extracted state rows (default <root>/rows.jsonl)')
    ap.add_argument('--rosters', type=Path, default=None, help='enriched rosters (default <root>/rosters.jsonl)')
    ap.add_argument('--out', type=Path, default=None, help='joined output (default <root>/joined.jsonl)')
    args = ap.parse_args()
    rows_path = args.rows or args.root / 'rows.jsonl'
    rosters_path = args.rosters or args.root / 'rosters.jsonl'
    out_path = args.out or args.root / 'joined.jsonl'
    rosters = load_rosters(rosters_path)
    print(f'{len(rosters)} rosters loaded')
    kept = 0
    with out_path.open('w') as f:
        for line in rows_path.open():
            if not line.strip().startswith('{'):
                continue
            try:
                r = json.loads(line)
            except json.JSONDecodeError:
                continue
            if r.get('mode') not in KEEP_MODES:
                continue
            if r.get('finish') in (10, 11, None):
                continue
            players = rosters.get(r['replayId'])
            if not players:
                continue
            us, them = summary(players, 'us'), summary(players, 'them')
            if not us or not them:
                continue
            r['paperUs'] = us
            r['paperThem'] = them
            f.write(json.dumps(r) + '\n')
            kept += 1
    print(f'{kept} rows -> {out_path}')


if __name__ == '__main__':
    main()
