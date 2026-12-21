"""#2005 — survival bound: given an incident still open after `elapsed` minutes, the total duration by
which 80% of such incidents end. Gradient-boosted Cox model on the service fields, refitted once per
UTC day of the walk-forward.

Reads the rows `backtest-recovery-estimate.ts --export-inputs` wrote and writes
`[{svc, id, elapsed, bound}]` (minutes) for the rows it predicts, which `--survival <name>=<file>` scores
against the service p80 over its past incidents longer than `elapsed`.

  uv run --python 3.12 --with scikit-survival,pandas scripts/recovery-models/survival_gbm.py \
    --inputs <inputs>.json --out <bounds>.json [--elapsed 0,60,120,240]

A scored row is predicted by a model trained on the rows that started before its `trainBefore`: a row
resolved by then is an event at its duration, one still open is censored at the time it had been open.
"""
import argparse
import json

import numpy as np
import pandas as pd
from sksurv.ensemble import GradientBoostingSurvivalAnalysis
from sksurv.util import Surv

from gbm_quantile import SERVICE, frame

TARGET = 0.2
PARAMS = dict(loss="coxph", n_estimators=100, learning_rate=0.1, max_depth=3, random_state=2005)


def conditional_bound(sf, elapsed):
    """Smallest event time t >= elapsed with S(t) <= TARGET * S(elapsed), or None when the curve never gets there."""
    base = 1.0 if elapsed < sf.x[0] else sf(min(elapsed, sf.domain[1]))
    if base <= 0:
        return None
    for t, s in zip(sf.x, sf.y):
        if t >= elapsed and s <= TARGET * base:
            return float(t)
    return None


def bounds(df, elapsed):
    df["start"] = pd.to_datetime(df["startedAt"], utc=True, format="ISO8601")
    x_all = pd.get_dummies(df[SERVICE], dtype=float)
    out = []
    scored = df[df["cut"].notna()]
    for cut, todays in scored.groupby("cut"):
        train = df[df["start"] < cut]
        event = (train["end"] < cut).to_numpy()
        open_min = ((cut - train["start"]).dt.total_seconds() / 60).to_numpy()
        time = np.where(event, train["durationMin"].to_numpy(), open_min)
        keep = time > 0
        model = GradientBoostingSurvivalAnalysis(**PARAMS).fit(
            x_all.loc[train.index[keep]], Surv.from_arrays(event[keep], time[keep]))
        for (_, r), sf in zip(todays.iterrows(), model.predict_survival_function(x_all.loc[todays.index])):
            for e in elapsed:
                b = conditional_bound(sf, e)
                if b is not None:
                    out.append({"svc": r["svc"], "id": r["id"], "elapsed": e, "bound": b})
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--inputs", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--elapsed", default="0,60,120,240")
    a = ap.parse_args()
    elapsed = [int(e) for e in a.elapsed.split(",")]
    with open(a.inputs) as f:
        df = frame(json.load(f))
    out = bounds(df, elapsed)
    with open(a.out, "w") as f:
        json.dump(out, f)
    print(f"{len(out)} bounds from {df['cut'].notna().sum()} scored rows, elapsed={elapsed}")


if __name__ == "__main__":
    main()
