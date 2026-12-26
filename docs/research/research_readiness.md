# Research Readiness and Data Boundaries

This document sets the evidence boundary for research Issues #21, #23, and #29, including deferred work. It prevents an incomplete pilot, a current constituent list, or a different vendor snapshot from being presented as a like-for-like benchmark. These are this project's own rules. For a legal question, ask a lawyer.

## Issue #21: Deep Model Benchmark

An Issue #21 quality comparison requires all of the following:

- an identical OHLCV input file, proven by `input_sha256` in both summaries;
- identical point-in-time membership manifests (or an identical explicit `not_supplied` state);
- the `252 / 5 / 63 / 5 / 63` purged schedule and the same label/feature protocol;
- contiguous fold IDs `0` through `38`, all 39 fold outputs, and identical `fold_id, ticker, date, risk_label` keys;
- raw, calibrated, and threshold-tuned metrics recomputed from the private prediction artifacts; and
- GPU execution for the deep model. A CPU fallback is only appropriate for tests or local debugging, not the reported deep-model result.

`scripts.train` and `scripts.train_deep` now emit both the input fingerprint and the membership manifest. `scripts.audit_deep_alignment` rejects mismatched snapshots, membership, rows, noncontiguous folds, missing probabilities, and mixed threshold values within a fold. Its JSON output records aggregate and per-fold ROC-AUC, PR-AUC, Brier, ECE, precision, recall, F1, false-positive rate, false-discovery rate, and alert coverage.

The prior one-fold deep GPU smoke result has been superseded by the full 39-fold current-universe pilot in [`experiments/011_deep_alignment`](../../experiments/011_deep_alignment/). That result remains bounded by its current-universe and provider limitations; it does not resolve point-in-time membership or establish investment usefulness. The four-model result, including the two tree baselines, is recorded in [`experiments/013_aligned_model_family_benchmark`](../../experiments/013_aligned_model_family_benchmark/).

## Issue #23: Taiwan Universe Capture

Use the typed capture command to establish a dated current catalogue before requesting historical OHLCV. Keep the CSV and any provider responses in a private, untracked location; only the JSON manifest is suitable for a review record after its contents and rights have been checked.

```bash
export TSI_PRIVATE_DATA_DIR=/path/to/private/tsi-data

PYTHONPATH=src python -m scripts.capture_taiwan_universe \
  --members-output "$TSI_PRIVATE_DATA_DIR/taiwan-current-members.csv" \
  --manifest-output "$TSI_PRIVATE_DATA_DIR/taiwan-current-manifest.json"
```

It uses the official [TWSE OpenAPI](https://openapi.twse.com.tw/) listed-company endpoint plus the [TPEx OpenAPI](https://www.tpex.org.tw/openapi/) mainboard and emerging-company endpoints. The member catalogue preserves a separate `market` and market-qualified provider symbol (`.TW`, `.TWO`, or `.EMERGING`), so a code is never silently reclassified between listed, TPEx, and emerging markets.

This catalogue covers *current* companies only. It has no history of membership, delistings, or suspensions, and it cannot show whether a security was known on an earlier date. A formal Taiwan evaluation must pair a dated membership/history source with OHLCV rights adequate for the intended use. Before downloading or redistributing provider data, recheck the project's [data and model licence boundary](../concepts/data_and_model_licenses.md), including the [TWSE terms](https://www.twse.com.tw/en/terms/use.html) and [TPEx terms](https://www.tpex.org.tw/en-us/gtsm_disclaimer.html).

The first multi-market evidence is the 39-fold current-company pilot in [`experiments/014_taiwan_listed_tpex_pilot`](../../experiments/014_taiwan_listed_tpex_pilot/). It covers an explicit three-TWSE / three-TPEx-listed sample, uses only calibration-window fitting, and records both the input and shared-row fingerprints. It is partial: the TPEx emerging long-horizon fallback did not complete reliably in the recorded pilot run, so the emerging market is not covered.

## Issue #29: Point-in-Time S&P Membership — deferred

[ADR 0010](../decisions/0010-accept-universe-data-limitations.md) accepts the current universe-data limitation and defers this formal benchmark. Issue #29 is retired as not planned for the current scope; its original data/benchmark acceptance criteria are not complete. [Experiment 021](../../experiments/021_public_snapshot_proxy/README.md) is partial sensitivity evidence only. The requirements below apply if the formal benchmark is resumed; they are not a current delivery gate.

The current S&P 100 list cannot solve survivorship bias, even if its rows have listing dates. The required source must provide historical effective dates, additions/removals, security-identifier changes, and its usage constraints. A source with verified coverage and permitted use is therefore a prerequisite, whether public, institutional or vendor-supplied; use the current index webpage only for an operational current catalogue, never historical membership.

After receiving a legally usable archive, validate it without committing its raw rows:

```bash
PYTHONPATH=src python -m scripts.validate_universe_membership \
  --input "$TSI_PRIVATE_DATA_DIR/sp100-membership.csv" \
  --output "$TSI_PRIVATE_DATA_DIR/sp100-membership-manifest.json" \
  --name sp100_point_in_time \
  --source "licensed constituent archive" \
  --source-license "research-only; redistribution prohibited"
```

Run baseline and deep training with the same `--universe-membership`, metadata, and OHLCV input. Then compare the point-in-time run with the documented current-universe pilot. Until that comparison exists, all historical S&P 100 metrics retain a survivorship-bias limitation.
