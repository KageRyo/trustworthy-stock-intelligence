# Trustworthy Stock Intelligence

`trustworthy-stock-intelligence` provides Python tools for stock drawdown-risk research. You can build features and labels, fit baseline models, evaluate predictions, and calculate uncertainty and trust scores. The package also includes leakage-aware temporal splits and Pydantic prediction schemas.

This is the Python/ML part of the [Trustworthy Stock Intelligence repository](https://github.com/KageRyo/trustworthy-stock-intelligence). The Go API, PostgreSQL workers, TypeScript dashboard, Docker Compose stack, and market-data artifacts are not included in the wheel.

## Install

```bash
python -m pip install trustworthy-stock-intelligence
```

Install provider and universe-ingestion support only when needed:

```bash
python -m pip install "trustworthy-stock-intelligence[data]"
```

Optional model/runtime groups are explicit:

```bash
python -m pip install "trustworthy-stock-intelligence[models]"
python -m pip install "trustworthy-stock-intelligence[deep]"
python -m pip install "trustworthy-stock-intelligence[db]"
```

The `deep` extra records the PyTorch dependency. For CUDA installations, follow the [GPU environment guide](https://github.com/KageRyo/trustworthy-stock-intelligence/blob/main/docs/environment.md) and install the wheel index matching the target host.

## Python API

```python
from tsi import (
    add_future_drawdown_label,
    build_technical_features,
    classification_metrics,
    read_ohlcv_csv,
)
import numpy as np

ohlcv = read_ohlcv_csv("ohlcv.csv")
featured = build_technical_features(ohlcv)
labeled = add_future_drawdown_label(featured, horizon=5, threshold=-0.05)

# Future labels must be separated with a leakage-aware temporal split before
# training or evaluating a model. A metrics call receives model probabilities:
metrics = classification_metrics(
    np.array([0, 1]),
    np.array([0.10, 0.90]),
)
```

Top-level exports include `LogisticRiskModel`, `TreeRiskModel`, technical features, future drawdown labels, warning-level selection, calibration-aware metrics, uncertainty functions, trust scores, and Pydantic serving schemas. Ticker symbols remain strings, so values such as `0050` and `00981A` retain their leading zeroes and suffixes.

## CLI

The package exposes a deterministic local CLI. It reads local artifacts and does not silently call a provider or start the full application:

```bash
tsi --version
tsi inspect-csv path/to/ohlcv.csv --json
tsi evaluate predictions.csv \
  --label-column risk_label \
  --probability-column calibrated_risk_probability \
  --threshold 0.25 \
  --json
```

## Scope and limitations

Use this package to build trustworthy-ML pipelines and rerun pilot studies. It scores risk but doesn't predict prices or place trades, and the pilot results haven't been validated on outside data. Results are for reference only. Investing always carries risk, and you can make money or lose it. Labels use future observations on purpose, so each experiment has to handle its own time splits, calibration, data sources, provider terms, and survivorship bias.

See the [package guide](https://github.com/KageRyo/trustworthy-stock-intelligence/blob/main/docs/python-package.md) for the full API boundary, extras, local checks, and release process. See the [main README](https://github.com/KageRyo/trustworthy-stock-intelligence#readme) for the complete operational prototype.
