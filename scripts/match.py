"""Recompute climate twins in twins.json with temperature and rainfall both counted fairly.

Each land cell's 2081-2100 climate is compared with every land cell's 1995-2014 climate, month by month.
Temperature is compared in degC; rainfall is compared as a ratio (log of 1 + mm/day), so going from
0.5 to 3 mm/day in a dry place counts as a big change, not a tiny one. A 10% rainfall difference counts
the same as a 1 degC temperature difference. The distance is the root-mean-square mismatch over the 24
monthly values, in "degC-equivalent". A future climate is 'novel' (no good match) when its best match is
worse than the 95th percentile of today's best matches found at least 500 km away.

Usage: python3 match.py twins.json out.json
"""
import json, sys
import numpy as np

RAIN_PER_DEGC = 0.1   
EXCLUDE_KM = 500      
PCT = 95              
R_EARTH = 6371.0


def features(T, P):
    # RMS over 24 values: sq-distance / 24 = mean squared monthly mismatch in degC-equivalent
    return np.hstack([np.asarray(T), np.log1p(P) / RAIN_PER_DEGC]) / np.sqrt(24)


def sqdist(a, b):
    return np.maximum((a * a).sum(1)[:, None] + (b * b).sum(1)[None, :] - 2 * a @ b.T, 0)


def great_circle_km(lat, lon):
    la, lo = np.radians(lat), np.radians(lon)
    c = np.sin(la)[:, None] * np.sin(la) + np.cos(la)[:, None] * np.cos(la) * np.cos(lo[:, None] - lo)
    return R_EARTH * np.arccos(np.clip(c, -1, 1))


def main(src, dst):
    d = json.load(open(src))
    cells = np.array(d['cells'])
    km = great_circle_km(cells[:, 0], cells[:, 1])
    f0 = features(d['present_clim']['T'], np.array(d['present_clim']['P']))

    today = sqdist(f0, f0)
    today[km < EXCLUDE_KM] = np.inf
    thr = float(np.percentile(np.sqrt(today.min(1)), PCT))

    rows = np.arange(len(cells))
    for S in d['scenarios'].values():
        dd = sqdist(features(S['T'], np.array(S['P'])), f0)
        tw = dd.argmin(1)
        S['twin'] = tw.tolist()
        S['km'] = np.rint(km[rows, tw]).astype(int).tolist()
        S['dist'] = np.round(np.sqrt(dd[rows, tw]), 3).tolist()
    d['novel_threshold'] = round(thr, 3)
    d['match_method'] = ' '.join(__doc__.split('\n\n')[1].split())
    json.dump(d, open(dst, 'w'), separators=(',', ':'))

    # self-check: the stored twin is really the closest present-day cell for a few cells
    S = d['scenarios']['ssp585']
    for i in (0, len(cells) // 2, len(cells) - 1):
        fi = features(np.array(S['T'][i])[None], np.array(S['P'][i])[None])
        assert int(sqdist(fi, f0).argmin()) == S['twin'][i]
    print(f'threshold {thr:.3f}; wrote {dst}')


if __name__ == '__main__':
    main(*sys.argv[1:3])