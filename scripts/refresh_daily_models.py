"""Refresh one market's pooled daily model and PostgreSQL warnings."""
from __future__ import annotations

import argparse
import os
from pathlib import Path

from tsi.data.daily_refresh import (
    DailyRefreshConfig,
    DailyRefreshError,
    RefreshBusyError,
    latest_report_path,
    refresh_daily,
)
from tsi.data.postgres import DatabaseUnavailableError


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--market", required=True, choices=["us", "taiwan"])
    parser.add_argument("--seed-input", type=Path)
    parser.add_argument("--runs-root", type=Path, default=Path("data/artifacts/daily_refresh"))
    parser.add_argument("--bundle-root", type=Path, default=Path(
        os.getenv("TSI_MODEL_BUNDLE_DIR", "data/artifacts/model_bundles")))
    parser.add_argument(
        "--keep-runs", type=int,
        default=DailyRefreshConfig.model_fields["keep_runs"].default,
        help="Run directories kept per market; the active and pending runs are always kept.",
    )
    args = parser.parse_args()
    env_name = "TSI_US_BUNDLE_INPUT" if args.market == "us" else "TSI_TAIWAN_BUNDLE_INPUT"
    default_seed = "data/raw/sp100/ohlcv.csv" if args.market == "us" else "data/raw/tw_large/ohlcv.csv"
    config = DailyRefreshConfig(
        market=args.market, seed_input=args.seed_input or Path(os.getenv(env_name, default_seed)),
        bundle_root=args.bundle_root, runs_root=args.runs_root, keep_runs=args.keep_runs,
    )
    try:
        report = refresh_daily(config, os.getenv("TSI_DATABASE_URL", ""))
    except Exception as exc:
        # Third-party exceptions may contain DSNs, so only messages from this repository are shown.
        known = isinstance(exc, (DailyRefreshError, DatabaseUnavailableError, RefreshBusyError))
        reason = str(exc) if known else type(exc).__name__
        parser.exit(
            65 if isinstance(exc, ValueError) else 1,
            f"Daily refresh for {args.market} failed: {reason}. The previous model stays active. "
            f"Report: {latest_report_path(args.runs_root, args.market)}\n",
        )
    print(report.model_dump_json(indent=2))


if __name__ == "__main__":
    main()
