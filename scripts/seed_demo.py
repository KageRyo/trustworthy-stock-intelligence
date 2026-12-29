"""Fill an empty PostgreSQL database with a synthetic demo.

The prices are made up by a seeded random generator. Everything after that is the real path:
bars are written through the ingestion code and the serving baseline is fitted on them, so the
dashboard shows genuine model output for tickers that do not exist.
"""

from __future__ import annotations

import argparse
import os
from collections.abc import Sequence
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Literal

import numpy as np
import pandas as pd

from scripts.analyze_ticker_on_demand import write_insufficient_history_prediction
from scripts.predict_latest_baseline import parse_args as parse_prediction_args
from scripts.predict_latest_baseline import run_prediction
from tsi.data.daily_refresh import completed_daily_end
from tsi.data.download import DownloadFrameResult, DownloadTicker
from tsi.data.postgres import connect_database, write_download_to_postgres
from tsi.data.provider_health import ProviderHealthSnapshot

Market = Literal["us", "taiwan"]
# The dashboard shows its synthetic-data notice for run ids with this prefix.
RUN_PREFIX = "synthetic_demo"
PROVIDER = "synthetic"
UNIVERSES: dict[Market, list[str]] = {
    "us": [f"DEMO{number:02d}" for number in range(1, 11)],
    "taiwan": ["0001", "0002", "0003", "0004", "0005A", "0006A"],
}
STALE_TICKER = "DEMOOLD"
SHORT_HISTORY_TICKER = "DEMONEW"
HISTORY_DAYS = 500
TIMELINE_DAYS = 8


def synthetic_ohlcv(ticker: str, *, last_day: date, days: int = HISTORY_DAYS) -> pd.DataFrame:
    """A seeded random walk whose volatility comes in calm and nervous spells.

    Synthetic sessions ignore weekends, so the demo looks the same on any day of the week.
    """

    rng = np.random.default_rng([ord(character) for character in ticker])
    spells = np.zeros(days)
    for index in range(1, days):
        spells[index] = 0.94 * spells[index - 1] + rng.normal(0, 0.28)
    volatility = 0.013 * np.exp(spells)
    close = 100.0 * np.exp(np.cumsum(rng.normal(0.0004, 1.0, days) * volatility))
    open_ = close * np.exp(rng.normal(0, 0.3, days) * volatility)
    spread = np.abs(rng.normal(0, 0.6, days)) * volatility
    frame = pd.DataFrame(
        {
            "date": pd.date_range(end=pd.Timestamp(last_day), periods=days, freq="D"),
            "ticker": ticker,
            "open": open_,
            "high": np.maximum(open_, close) * (1 + spread),
            "low": np.minimum(open_, close) * (1 - spread),
            "close": close,
            "adj_close": close,
            "volume": np.round(1_000_000 * np.exp(rng.normal(0, 0.2, days)) * (1 + 20 * volatility)),
        }
    )
    frame["date"] = frame["date"].dt.strftime("%Y-%m-%d")
    return frame


def refuse_real_data(database_url: str) -> None:
    """Stop unless the database is empty or holds only an earlier synthetic demo."""

    with connect_database(database_url) as connection:
        row = connection.execute(
            """
            SELECT EXISTS (SELECT 1 FROM market_bars WHERE provider <> %s)
                OR EXISTS (SELECT 1 FROM prediction_batches WHERE left(run_id, %s) <> %s)
            """,
            (PROVIDER, len(RUN_PREFIX), RUN_PREFIX),
        ).fetchone()
    if row[0]:
        raise SystemExit("This database already holds real data; the demo will not write to it.")


def write_bars(database_url: str, market: Market, frame: pd.DataFrame, now: datetime) -> None:
    exchange = "twse" if market == "taiwan" else "us"
    tickers = [
        DownloadTicker(ticker, f"{ticker}.TW" if market == "taiwan" else ticker, exchange)
        for ticker in frame["ticker"].unique()
    ]
    write_download_to_postgres(
        database_url,
        DownloadFrameResult(
            dataset_name=RUN_PREFIX,
            tickers=tickers,
            ohlcv=frame,
            start=str(frame["date"].min()),
            end=None,
            interval="1d",
            failed_batches=[],
            provider_health=[
                ProviderHealthSnapshot(
                    provider=PROVIDER,
                    market=ticker.market,
                    ticker=ticker.ticker,
                    query_symbol=ticker.query_symbol,
                    status="healthy",
                    coverage="available",
                    attempt_count=1,
                    success_count=1,
                    failure_count=0,
                    consecutive_failures=0,
                    last_success_at=now,
                    observed_at=now,
                )
                for ticker in tickers
            ],
        ),
        provider=PROVIDER,
        universe_name=RUN_PREFIX,
    )


def predict(database_url: str, frame: pd.DataFrame, run_id: str, folder: Path) -> None:
    """Fit the serving baseline on the synthetic bars and store its warnings."""

    input_path = folder / f"{run_id}.csv"
    frame.to_csv(input_path, index=False)
    run_prediction(
        parse_prediction_args(
            [
                "--input", str(input_path),
                "--output", str(folder / "predictions.csv"),
                "--json-output", str(folder / "warnings.json"),
                "--run-id", run_id,
                "--write-db",
                "--database-url", database_url,
            ]
        )
    )


def seed_demo(database_url: str, *, now: datetime | None = None) -> None:
    refuse_real_data(database_url)
    now = now or datetime.now(UTC)
    with TemporaryDirectory(prefix="tsi-demo-") as temporary:
        folder = Path(temporary)
        last_us_day = completed_daily_end("us", now) - timedelta(days=1)

        old = synthetic_ohlcv(STALE_TICKER, last_day=last_us_day - timedelta(days=20))
        write_bars(database_url, "us", old, now)
        predict(database_url, old, f"{RUN_PREFIX}_old", folder)

        new = synthetic_ohlcv(SHORT_HISTORY_TICKER, last_day=last_us_day, days=30)
        write_bars(database_url, "us", new, now)
        write_insufficient_history_prediction(
            new,
            ticker=SHORT_HISTORY_TICKER,
            run_id=f"{RUN_PREFIX}_new",
            input_path=folder / f"{RUN_PREFIX}_new.csv",
            predictions_path=folder / "predictions.csv",
            warnings_path=folder / "warnings.json",
            database_url=database_url,
            feature_interval="1d",
        )

        for market in ("taiwan", "us"):
            last_day = completed_daily_end(market, now) - timedelta(days=1)
            bars = pd.concat(
                [synthetic_ohlcv(ticker, last_day=last_day) for ticker in UNIVERSES[market]],
                ignore_index=True,
            )
            write_bars(database_url, market, bars, now)
            for age in reversed(range(TIMELINE_DAYS)):
                cutoff = last_day - timedelta(days=age)
                predict(
                    database_url,
                    bars[bars["date"] <= cutoff.isoformat()],
                    f"{RUN_PREFIX}_{market}_{cutoff:%Y%m%d}",
                    folder,
                )


def main(argv: Sequence[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    # TSI_DATABASE_URL usually names a database with real data, so it is not a default here.
    parser.add_argument("--database-url", default=os.getenv("TSI_DEMO_DATABASE_URL", ""))
    args = parser.parse_args(argv)
    if not args.database_url:
        parser.error("--database-url or TSI_DEMO_DATABASE_URL is required")
    seed_demo(args.database_url)
    print("Synthetic demo data is ready.")


if __name__ == "__main__":
    main()
