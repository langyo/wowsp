#!/usr/bin/env python3
"""Train the live win-probability model.

Design constraints that decided the shape:

  * **Causal only.** An earlier draft used frac = t / battle_duration; the
    duration is only known once the battle ends, so a live readout cannot
    use it (and it leaked: a 200 s battle is almost always a stomp). The
    time gate here is g(t) = 1 - exp(-t / TAU) — a global, fixed pace of
    'how much the battle state has had time to mean anything'.
  * **Antisymmetric.** Every feature is a differential, so swapping the two
    sides flips p to 1-p exactly; the intercept is zero by construction.
  * **Mirrored training.** replayswows.com uploads are ~90/10 wins, so the
    raw labels are the SITE's base rate, not the battle's. Feeding each row
    back with the sides swapped turns the set into an even 50/50 without
    inventing information, and that is the right prior for a live readout.
  * **Ridge, CV-selected.** Eight correlated features on ~200 battles needs
    real regularisation, and the features are standardised BEFORE the
    penalty (otherwise the penalised direction depends on unit choice).
"""
import json
import math
import sys
from argparse import ArgumentParser
from pathlib import Path

import numpy as np

DEFAULT_ROOT = Path(__file__).resolve().parent / 'out' / 'winprob'
TAU = 420.0

FEATURES = ['d_alive', 'd_hp', 'd_caps', 'paper_wr',
            'd_alive_g', 'd_hp_g', 'd_caps_g', 'paper_wr_fade']


def gate(t: float) -> float:
    """How much a state differential has had time to mean anything."""
    return 1.0 - math.exp(-max(t, 0.0) / TAU)


def feat(r):
    u, t, pu, pt = r['us'], r['them'], r['paperUs'], r['paperThem']
    g = gate(r['t'])
    fade = 1.0 - g
    a = u['alive'] / max(u['roster'], 1) - t['alive'] / max(t['roster'], 1)
    h = u['hp'] / max(u['hpMax'], 1) - t['hp'] / max(t['hpMax'], 1)
    zones = max(u['caps'] + t['caps'], 1)
    c = (u['caps'] - t['caps']) / zones
    wr = (pu['wr'] if pu['wr'] is not None else 0.5) - (pt['wr'] if pt['wr'] is not None else 0.5)
    return [a, h, c, wr, a * g, h * g, c * g, wr * fade]


def load(joined):
    X, y, g, ts = [], [], [], []
    for line in joined.open():
        if not line.strip().startswith('{'):
            continue
        try:
            r = json.loads(line)
        except json.JSONDecodeError:
            continue
        X.append(feat(r))
        y.append(r['label'])
        g.append(r['replayId'])
        ts.append(r['t'])
        m = dict(r)
        m['us'], m['them'] = r['them'], r['us']
        m['paperUs'], m['paperThem'] = r['paperThem'], r['paperUs']
        X.append(feat(m))
        y.append(1 - r['label'])
        g.append(r['replayId'])
        ts.append(r['t'])
    return np.array(X, float), np.array(y, float), np.array(g), np.array(ts, float)


def auc(y, p):
    y = np.asarray(y); p = np.asarray(p)
    o = np.argsort(p); y = y[o]; p = p[o]
    n1 = y.sum(); n0 = len(y) - n1
    if n1 == 0 or n0 == 0:
        return float('nan')
    ranks = np.empty(len(p), float); i = 0
    while i < len(p):
        j = i
        while j + 1 < len(p) and p[j + 1] == p[i]:
            j += 1
        ranks[i:j + 1] = (i + j) / 2.0 + 1
        i = j + 1
    return float((ranks[y == 1].sum() - n1 * (n1 + 1) / 2.0) / (n1 * n0))


def fit(X, y, l2):
    """Newton/IRLS for the ridge logistic model (no intercept: symmetry)."""
    n, d = X.shape
    w = np.zeros(d)
    for _ in range(80):
        p = 1.0 / (1.0 + np.exp(-(X @ w)))
        grad = X.T @ (p - y) / n + l2 * w
        H = (X * (p * (1 - p))[:, None]).T @ X / n + l2 * np.eye(d)
        step = np.linalg.solve(H, grad)
        w -= step
        if np.max(np.abs(step)) < 1e-9:
            break
    return w


def standardise(Xtr, Xva):
    mu, sd = Xtr.mean(0), Xtr.std(0)
    sd[sd == 0] = 1.0
    return (Xtr - mu) / sd, (Xva - mu) / sd, mu, sd


def folds(reps, k, seed=20261218):
    rng = np.random.default_rng(seed)
    perm = rng.permutation(len(reps))
    for i in range(k):
        yield {reps[j] for j in perm[i::k]}


def main():
    ap = ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument('--joined', type=Path, default=None,
                    help='joined state+paper rows (default <root>/joined.jsonl)')
    ap.add_argument('--out', type=Path, default=None,
                    help='model artifact (default <root>/model.npz)')
    ap.add_argument('--root', type=Path, default=DEFAULT_ROOT,
                    help='working folder holding joined.jsonl / model.npz')
    args = ap.parse_args()
    joined = args.joined or args.root / 'joined.jsonl'
    out = args.out or args.root / 'model.npz'
    X, y, g, ts = load(joined)
    reps = np.array(sorted(set(g)))
    print(f'{len(y)} mirrored rows, {len(reps)} battles')
    print('ridge sweep (5-fold grouped CV, AUC on mirrored val):')
    best, best_l2 = -1, None
    for l2 in (0.1, 0.3, 1.0, 3.0, 10.0, 30.0):
        scores = []
        for val in folds(reps, 5):
            tr = np.array([x not in val for x in g])
            va = ~tr
            Ztr, Zva, _, _ = standardise(X[tr], X[va])
            w = fit(Ztr, y[tr], l2)
            scores.append(auc(y[va], Zva @ w))
        m = float(np.mean(scores))
        print(f'  l2={l2:<5} mean AUC {m:.4f}  (folds ' + ' '.join(f'{s:.3f}' for s in scores) + ')')
        if m > best:
            best, best_l2 = m, l2
    print(f'chose l2={best_l2}')
    # final model on ALL battles; the readout below uses a separate split
    rng = np.random.default_rng(7)
    perm = rng.permutation(len(reps))
    val = {reps[i] for i in perm[:max(1, len(reps) // 5)]}
    tr = np.array([x not in val for x in g])
    va = ~tr
    Ztr, Zva, mu, sd = standardise(X[tr], X[va])
    wv = fit(Ztr, y[tr], best_l2)
    pv = 1.0 / (1.0 + np.exp(-(Zva @ wv)))
    print(f'\nheld-out (20% battles): mirrored AUC {auc(y[va], pv):.4f}')
    yv, tv = y[va], ts[va]
    orig = np.array([i % 2 == 0 for i in range(len(yv))])
    ry, rp, rt = yv[orig], pv[orig], tv[orig]
    print(f'real labels only: AUC {auc(ry, rp):.4f} (n={len(ry)}, wins {int(ry.sum())})')
    ll = -np.mean(ry * np.log(rp + 1e-9) + (1 - ry) * np.log(1 - rp + 1e-9))
    print(f'  logloss {ll:.4f}   (constant-0.5 says {math.log(2):.4f})')
    print('per battle clock (real labels):')
    for lo, hi in [(0, 180), (180, 360), (360, 600), (600, 900), (900, 1400)]:
        s = (rt >= lo) & (rt < hi)
        if s.sum() > 15 and 0 < ry[s].sum() < s.sum():
            print(f'  [{lo:4d},{hi:4d}) n={int(s.sum()):4d} AUC {auc(ry[s], rp[s]):.4f}')
    print('\nfeatures / weights (standardised space):')
    for name, c in zip(FEATURES, wv):
        print(f'  {name:<14} {c:+9.4f}')
    # refit on everything for the artifact
    Zall, _, mu_all, sd_all = standardise(X, X)
    w = fit(Zall, y, best_l2)
    np.savez(out, w=w, mu=mu_all, sd=sd_all, tau=TAU, features=np.array(FEATURES))
    print('\nsaved', out)
    return 0


if __name__ == '__main__':
    sys.exit(main())
