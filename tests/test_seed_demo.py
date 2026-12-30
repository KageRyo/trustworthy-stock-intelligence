"""The demo must stay out of real databases and must run the real pipeline."""

from datetime import date

import pandas as pd
import pytest

from scripts import predict_latest_baseline, seed_demo
from tsi.data.quality import audit_market_bars


class _Connection:
    def __init__(self, has_real_data):
        self.has_real_data = has_real_data

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def execute(self, *args):
        return self

    def fetchone(self):
        return (self.has_real_data,)


def test_demo_never_writes_next_to_real_data(monkeypatch):
    writes = []
    monkeypatch.setattr(seed_demo, "connect_database", lambda url: _Connection(True))
    monkeypatch.setattr(seed_demo, "write_download_to_postgres", lambda *a, **kw: writes.append(a))

    with pytest.raises(SystemExit, match="real data"):
        seed_demo.seed_demo("postgresql://unused")

    assert writes == []


def test_demo_ignores_the_usual_database_variable(monkeypatch):
    monkeypatch.setenv("TSI_DATABASE_URL", "postgresql://live")
    monkeypatch.delenv("TSI_DEMO_DATABASE_URL", raising=False)
    monkeypatch.setattr(seed_demo, "seed_demo", lambda url: pytest.fail("used the live database"))

    with pytest.raises(SystemExit):
        seed_demo.main([])


def test_synthetic_bars_pass_the_quality_audit_and_the_model_separates_them(monkeypatch, tmp_path):
    tickers = seed_demo.UNIVERSES["us"]
    bars = pd.concat(
        [seed_demo.synthetic_ohlcv(ticker, last_day=date(2026, 1, 31)) for ticker in tickers]
    )
    audit = audit_market_bars(
        bars, interval="1d", provider="synthetic", expected_tickers=tickers,
        market_by_ticker={ticker: "us" for ticker in tickers},
    )
    assert not audit.fail_closed

    batches = []
    monkeypatch.setattr(
        predict_latest_baseline, "write_prediction_batch_to_postgres",
        lambda url, batch, **kw: batches.append(batch),
    )
    seed_demo.predict("postgresql://unused", bars, "synthetic_demo_us_20260131", tmp_path)

    records = batches[0].records
    assert [record.ticker for record in records] == tickers
    assert records[0].model.startswith("logistic")
    # A demo where every ticker has the same level would not show what the dashboard is for.
    assert len({record.warning_level for record in records}) > 1
