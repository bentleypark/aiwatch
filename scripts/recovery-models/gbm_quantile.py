"""#2005 — gradient-boosted quantile bound (p80 of log duration), refitted once per UTC day of the walk-forward.

Reads the rows `backtest-recovery-estimate.ts --export-inputs` wrote and writes `[{svc, id, bound}]`
(minutes) for the rows it predicts, which `--candidate <name>=<file>` scores against pastP80.

  uv run --python 3.12 --with scikit-learn,pandas scripts/recovery-models/gbm_quantile.py \
    --inputs <inputs>.json --out <bounds>.json [--first-update]

A scored row is predicted by a model trained on the rows resolved before its `trainBefore`. The base
model reads the service fields only. `--first-update` adds the first update's stage, delay and text,
and trains on and predicts only the rows that had one before resolving: whether a notice comes at
all is not known when the incident starts.
"""
import argparse
import json

import numpy as np
import pandas as pd
from sklearn.decomposition import TruncatedSVD
from sklearn.ensemble import HistGradientBoostingRegressor
from sklearn.feature_extraction.text import TfidfVectorizer

SERVICE = ["svc", "provider", "group", "category"]
TEXT_DIMS = 16
PARAMS = dict(loss="quantile", quantile=0.8, max_iter=300, learning_rate=0.03, max_leaf_nodes=15,
              min_samples_leaf=20, categorical_features="from_dtype", early_stopping=False, random_state=2005)


def frame(rows):
    df = pd.DataFrame(rows)
    df["end"] = pd.to_datetime(df["resolvedAt"], utc=True, format="ISO8601")
    df["cut"] = pd.to_datetime(df["trainBefore"], utc=True, format="ISO8601")
    for c in SERVICE + ["stage"]:
        df[c] = pd.Categorical(df[c].fillna("∅"))
    return df


def text_features(train_body, pred_body):
    has_train, has_pred = train_body.notna(), pred_body.notna()
    out_train = np.full((len(train_body), TEXT_DIMS), np.nan)
    out_pred = np.full((len(pred_body), TEXT_DIMS), np.nan)
    if has_train.sum() > TEXT_DIMS * 2:
        tfidf = TfidfVectorizer(min_df=3, ngram_range=(1, 2), max_features=2000, sublinear_tf=True)
        svd = TruncatedSVD(n_components=TEXT_DIMS, random_state=2005)
        out_train[has_train.to_numpy()] = svd.fit_transform(tfidf.fit_transform(train_body[has_train]))
        if has_pred.any():
            out_pred[has_pred.to_numpy()] = svd.transform(tfidf.transform(pred_body[has_pred]))
    cols = [f"t{i}" for i in range(TEXT_DIMS)]
    return pd.DataFrame(out_train, columns=cols, index=train_body.index), pd.DataFrame(out_pred, columns=cols, index=pred_body.index)


def bounds(df, first_update):
    features = SERVICE + ["stage", "delayMin"] if first_update else SERVICE
    out = []
    scored = df[df["cut"].notna() & (df["body"].notna() if first_update else True)]
    for cut, todays in scored.groupby("cut"):
        train = df[(df["end"] < cut) & (df["body"].notna() if first_update else True)]
        x_train, x_pred = train[features], todays[features]
        if first_update:
            t_train, t_pred = text_features(train["body"], todays["body"])
            x_train, x_pred = pd.concat([x_train, t_train], axis=1), pd.concat([x_pred, t_pred], axis=1)
        model = HistGradientBoostingRegressor(**PARAMS).fit(x_train, np.log(train["durationMin"]))
        for (_, r), p in zip(todays.iterrows(), model.predict(x_pred)):
            out.append({"svc": r["svc"], "id": r["id"], "bound": float(np.exp(p))})
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--inputs", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--first-update", action="store_true")
    a = ap.parse_args()
    with open(a.inputs) as f:
        df = frame(json.load(f))
    out = bounds(df, a.first_update)
    with open(a.out, "w") as f:
        json.dump(out, f)
    print(f"{len(out)} bounds from {df['cut'].notna().sum()} scored rows, first_update={a.first_update}")


if __name__ == "__main__":
    main()
