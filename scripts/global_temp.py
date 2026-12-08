"""Build data/global_temp.json: yearly global-mean temperature change, 1850-2100, for several CMIP6 models.

Reads monthly near-surface air temperature (tas) from the public CMIP6 archive on Google Cloud (the same
bucket the project already uses), takes an area-weighted global mean for each year, and expresses it as
the change from that model's own 1850-1900 average (the IPCC's pre-industrial baseline).

Needs: pip install xarray zarr gcsfs pandas numpy cftime
Reading takes a while (about 40 datasets of a few hundred MB each); models that fail are skipped.

Usage: python3 scripts/global_temp.py data/global_temp.json
       python3 scripts/global_temp.py --selftest
"""
import json
import sys

import numpy as np
import pandas as pd

CATALOG = 'https://storage.googleapis.com/cmip6/pangeo-cmip6.csv'
EXPERIMENTS = ['historical', 'ssp126', 'ssp245', 'ssp585']
# GFDL-ESM4 (our map model) plus a spread of low-, middle- and high-warming models.
MODELS = ['GFDL-ESM4', 'MPI-ESM1-2-LR', 'MRI-ESM2-0', 'NorESM2-LM', 'MIROC6',
          'IPSL-CM6A-LR', 'ACCESS-CM2', 'UKESM1-0-LL', 'CanESM5', 'CESM2-WACCM']
BASE = (1850, 1900)
YEARS = {'historical': range(1850, 2015), **{e: range(2015, 2101) for e in EXPERIMENTS[1:]}}


def global_annual(da):
    """Area-weighted global mean of a (time, lat, lon) field, averaged per calendar year."""
    w = np.cos(np.deg2rad(da['lat']))
    return da.weighted(w).mean(('lat', 'lon')).groupby('time.year').mean()


def pick_stores(cat):
    """For each model, one ensemble member that has all four experiments, and the newest store for each."""
    cat = cat[(cat.table_id == 'Amon') & (cat.variable_id == 'tas')
              & cat.experiment_id.isin(EXPERIMENTS) & cat.source_id.isin(MODELS)]
    out = {}
    for model, g in cat.groupby('source_id'):
        members = [m for m, gm in g.groupby('member_id') if set(gm.experiment_id) >= set(EXPERIMENTS)]
        if not members:
            continue
        member = min(members, key=lambda m: (len(m), m))  # r1i1p1f1 before r10i1p1f1
        rows = g[g.member_id == member].sort_values('version').groupby('experiment_id').last()
        out[model] = (member, rows['zstore'].to_dict())
    return out


def main(dst):
    import xarray as xr
    stores = pick_stores(pd.read_csv(CATALOG))
    out = {'baseline': list(BASE), 'models': [], 'members': {},
           **{e: {'start': YEARS[e].start, 'values': {}} for e in EXPERIMENTS}}
    for model in MODELS:
        if model not in stores:
            print(f'skip {model}: not all experiments in the catalog')
            continue
        member, zs = stores[model]
        try:
            series = {e: global_annual(xr.open_zarr(zs[e], consolidated=True,
                                                    storage_options={'token': 'anon'})['tas']).compute()
                      for e in EXPERIMENTS}
        except Exception as err:  # odd grids or unreadable stores: leave that model out
            print(f'skip {model}: {err}')
            continue
        base = float(series['historical'].sel(year=slice(*BASE)).mean())
        for e, s in series.items():
            vals = s.reindex(year=list(YEARS[e])).values - base  # NaN where a year is missing
            out[e]['values'][model] = [None if np.isnan(v) else round(float(v), 3) for v in vals]
        out['models'].append(model)
        out['members'][model] = member
        print(f'{model} ({member}): 2081-2100 under SSP5-8.5 = '
              f'{np.nanmean(np.array(out["ssp585"]["values"][model][-20:], dtype=float)):+.2f} C')
    if not out['models']:
        sys.exit('no models read; nothing written')
    json.dump(out, open(dst, 'w'), separators=(',', ':'))
    print(f'wrote {dst} with {len(out["models"])} models')


def selftest():
    import xarray as xr
    t = pd.date_range('1850-01-01', periods=24, freq='MS')
    lat = np.array([-60.0, 0.0, 60.0])
    data = np.zeros((24, 3, 2))
    data[:, 1, :] = 10   # equator 10, poles-ish 0
    data[12:] += 1       # second year is 1 degree warmer everywhere
    da = xr.DataArray(data, coords={'time': t, 'lat': lat, 'lon': [0.0, 180.0]}, dims=('time', 'lat', 'lon'))
    w = np.cos(np.deg2rad(lat))
    expect = 10 * w[1] / w.sum()
    got = global_annual(da).values
    assert np.allclose(got, [expect, expect + 1]), got
    cat = pd.DataFrame([dict(table_id='Amon', variable_id='tas', experiment_id=e, source_id='GFDL-ESM4',
                             member_id=m, version=v, zstore=f'{e}-{m}-{v}')
                        for e in EXPERIMENTS for m in ('r10i1p1f1', 'r1i1p1f1') for v in (1, 2)])
    member, zs = pick_stores(cat)['GFDL-ESM4']
    assert member == 'r1i1p1f1' and zs['ssp585'] == 'ssp585-r1i1p1f1-2', (member, zs)
    print('selftest ok')


if __name__ == '__main__':
    selftest() if sys.argv[1:] == ['--selftest'] else main(sys.argv[1])