from __future__ import annotations

import json
from pathlib import Path

import pandas as pd
import pytest

from tsi.data import download as download_module
from tsi.data.provider_health import RetryPolicy
from tsi.data.download import (
    TPEXEmergingHistoricalResponse,
    TPEXEmergingHistoricalTable,
    TWSEStockDayResponse,
    _normalize_download_frame,
    combine_download_artifacts,
    configure_yfinance_cache,
    download_ticker_frame,
    file_sha256,
    resolve_yfinance_ticker,
)


# One attempt and no backoff, so fallback tests do not sleep between retries.
NO_WAIT = RetryPolicy(max_attempts=1, initial_backoff_seconds=0.0, max_backoff_seconds=0.0)

def test_resolve_yfinance_ticker_maps_numeric_auto_to_twse_symbol() -> None:
    resolved = resolve_yfinance_ticker("2330")

    assert resolved.ticker == "2330"
    assert resolved.query_symbol == "2330.TW"


def test_resolve_yfinance_ticker_maps_taiwan_alphanumeric_auto_to_twse_symbol() -> None:
    resolved = resolve_yfinance_ticker("00981a")

    assert resolved.ticker == "00981A"
    assert resolved.query_symbol == "00981A.TW"
    assert resolved.market == "twse"


def test_resolve_yfinance_ticker_maps_explicit_emerging_symbol() -> None:
    resolved = resolve_yfinance_ticker("5240", market="emerging")

    assert resolved.ticker == "5240"
    assert resolved.query_symbol == "5240.EMERGING"
    assert resolved.market == "emerging"


def test_resolve_yfinance_ticker_supports_tpex_numeric_codes() -> None:
    resolved = resolve_yfinance_ticker("6488", market="tpex")

    assert resolved.ticker == "6488"
    assert resolved.query_symbol == "6488.TWO"


def test_resolve_yfinance_ticker_supports_taiwan_alphanumeric_tpex_codes() -> None:
    resolved = resolve_yfinance_ticker("02001L", market="tpex")

    assert resolved.ticker == "02001L"
    assert resolved.query_symbol == "02001L.TWO"
    assert resolved.market == "tpex"


def test_resolve_yfinance_ticker_rejects_non_taiwan_twse_codes() -> None:
    with pytest.raises(ValueError, match="Taiwan stock code"):
        resolve_yfinance_ticker("NVDA", market="twse")


def test_normalize_download_frame_keeps_display_ticker_alias() -> None:
    index = pd.DatetimeIndex(["2026-06-18", "2026-06-19"], name="Date")
    raw = pd.DataFrame(
        {
            ("2330.TW", "Open"): [100.0, 101.0],
            ("2330.TW", "High"): [103.0, 104.0],
            ("2330.TW", "Low"): [99.0, 100.0],
            ("2330.TW", "Close"): [102.0, 103.0],
            ("2330.TW", "Adj Close"): [102.0, 103.0],
            ("2330.TW", "Volume"): [1000, 1200],
        },
        index=index,
    )

    normalized = _normalize_download_frame(raw, ["2330.TW"], {"2330.TW": "2330"})

    assert normalized["ticker"].tolist() == ["2330", "2330"]
    assert normalized["date"].tolist() == ["2026-06-18", "2026-06-19"]


def test_normalize_download_frame_preserves_intraday_timestamp() -> None:
    index = pd.DatetimeIndex(["2026-06-18 01:00:00+00:00"], name="Datetime")
    raw = pd.DataFrame(
        {
            ("NVDA", "Open"): [100.0],
            ("NVDA", "High"): [103.0],
            ("NVDA", "Low"): [99.0],
            ("NVDA", "Close"): [102.0],
            ("NVDA", "Volume"): [1000],
        },
        index=index,
    )

    normalized = _normalize_download_frame(raw, ["NVDA"], preserve_timestamp=True)

    assert normalized["date"].tolist() == ["2026-06-18T01:00:00Z"]
    assert normalized["adj_close"].tolist() == [102.0]


def test_download_ticker_frame_rejects_unsupported_interval() -> None:
    with pytest.raises(ValueError, match="interval must be one of"):
        download_ticker_frame(["NVDA"], start="2026-01-01", interval="15m")


def test_download_ticker_frame_retains_duplicate_five_minute_rows_for_quality_audit(monkeypatch) -> None:
    index = pd.DatetimeIndex(
        ["2026-06-18 13:30:00+00:00", "2026-06-18 13:30:00+00:00"],
        name="Datetime",
    )
    raw = pd.DataFrame(
        {
            ("NVDA", "Open"): [100.0, 100.0],
            ("NVDA", "High"): [103.0, 103.0],
            ("NVDA", "Low"): [99.0, 99.0],
            ("NVDA", "Close"): [102.0, 102.0],
            ("NVDA", "Adj Close"): [102.0, 102.0],
            ("NVDA", "Volume"): [1000.0, 1000.0],
        },
        index=index,
    )
    monkeypatch.setattr(download_module.yf, "download", lambda **_kwargs: raw)

    result = download_ticker_frame(
        ["NVDA"],
        start="2026-06-18",
        end="2026-06-19",
        interval="5m",
    )

    assert len(result.ohlcv) == 2
    assert result.quality_audit is not None
    assert result.quality_audit.status == "fail"
    assert result.quality_audit.issue_counts["duplicate_bar"] == 2


def test_configure_yfinance_cache_uses_writable_env_path(monkeypatch, tmp_path) -> None:
    cache_dir = tmp_path / "yf-cache"
    calls: list[str] = []

    monkeypatch.setenv("TSI_YFINANCE_CACHE_DIR", str(cache_dir))
    monkeypatch.setattr(download_module.yf, "set_tz_cache_location", calls.append)

    configure_yfinance_cache()

    assert cache_dir.is_dir()
    assert calls == [str(cache_dir)]


def test_configure_yfinance_cache_defaults_to_private_temporary_directory(monkeypatch) -> None:
    calls: list[str] = []

    monkeypatch.delenv("TSI_YFINANCE_CACHE_DIR", raising=False)
    monkeypatch.setattr(download_module.yf, "set_tz_cache_location", calls.append)

    configure_yfinance_cache()

    cache_dir = Path(calls[0])
    assert cache_dir.name.startswith("tsi-yfinance-cache-")
    assert cache_dir.is_dir()
    assert cache_dir.stat().st_mode & 0o777 == 0o700


def test_file_sha256_fingerprints_downloaded_artifacts(tmp_path: Path) -> None:
    artifact = tmp_path / "ohlcv.csv"
    artifact.write_bytes(b"date,ticker\n2026-01-01,0050\n")

    assert file_sha256(artifact) == (
        "1062f289431d190e90b8719b66b3678ad290e97e9c38f595741b9dbcfa68b6c6"
    )


def test_combine_download_artifacts_keeps_component_provenance(tmp_path: Path) -> None:
    def write_component(directory: Path, *, ticker: str, market: str) -> None:
        directory.mkdir()
        pd.DataFrame(
            [
                {
                    "date": "2026-01-02",
                    "ticker": ticker,
                    "open": 10.0,
                    "high": 11.0,
                    "low": 9.0,
                    "close": 10.5,
                    "adj_close": 10.5,
                    "volume": 1000.0,
                }
            ]
        ).to_csv(directory / "ohlcv.csv", index=False)
        pd.DataFrame(
            [{"ticker": ticker, "query_symbol": f"{ticker}.TW", "market": market}]
        ).to_csv(directory / "tickers.csv", index=False)
        (directory / "metadata.json").write_text(
            '{"universe":"component","start":"2026-01-01","end":null,'
            '"interval":"1d","ticker_count":1,"row_count":1,'
            '"ohlcv_sha256":"input-ohlcv","tickers_sha256":"input-tickers"}',
            encoding="utf-8",
        )

    twse_dir = tmp_path / "twse"
    tpex_dir = tmp_path / "tpex"
    write_component(twse_dir, ticker="2330", market="twse")
    write_component(tpex_dir, ticker="6488", market="tpex")

    result = combine_download_artifacts(
        [twse_dir, tpex_dir],
        tmp_path / "combined",
        dataset_name="taiwan_stratified_pilot",
    )

    assert result.ticker_count == 2
    assert result.row_count == 2
    combined = pd.read_csv(result.ohlcv_path, dtype={"ticker": "string"})
    assert combined["ticker"].tolist() == ["2330", "6488"]
    metadata = json.loads(Path(result.metadata_path).read_text(encoding="utf-8"))
    assert metadata["components"][0]["ohlcv_sha256"] == "input-ohlcv"


def test_combine_download_artifacts_rejects_overlapping_ticker_dates(tmp_path: Path) -> None:
    def write_component(directory: Path) -> None:
        directory.mkdir()
        pd.DataFrame(
            [
                {
                    "date": "2026-01-02",
                    "ticker": "2330",
                    "open": 10.0,
                    "high": 11.0,
                    "low": 9.0,
                    "close": 10.5,
                    "adj_close": 10.5,
                    "volume": 1000.0,
                }
            ]
        ).to_csv(directory / "ohlcv.csv", index=False)
        pd.DataFrame(
            [{"ticker": "2330", "query_symbol": "2330.TW", "market": "twse"}]
        ).to_csv(directory / "tickers.csv", index=False)
        (directory / "metadata.json").write_text(
            '{"universe":"component","start":"2026-01-01","end":null,'
            '"interval":"1d"}',
            encoding="utf-8",
        )

    first_dir = tmp_path / "first"
    second_dir = tmp_path / "second"
    write_component(first_dir)
    write_component(second_dir)

    with pytest.raises(ValueError, match="overlapping ticker-date rows"):
        combine_download_artifacts(
            [first_dir, second_dir],
            tmp_path / "combined",
            dataset_name="taiwan_stratified_pilot",
        )


def test_combine_download_artifacts_rejects_mismatched_ticker_definitions(tmp_path: Path) -> None:
    component_dir = tmp_path / "component"
    component_dir.mkdir()
    pd.DataFrame(
        [
            {
                "date": "2026-01-02",
                "ticker": "2330",
                "open": 10.0,
                "high": 11.0,
                "low": 9.0,
                "close": 10.5,
                "adj_close": 10.5,
                "volume": 1000.0,
            }
        ]
    ).to_csv(component_dir / "ohlcv.csv", index=False)
    pd.DataFrame(
        [{"ticker": "2317", "query_symbol": "2317.TW", "market": "twse"}]
    ).to_csv(component_dir / "tickers.csv", index=False)
    (component_dir / "metadata.json").write_text(
        '{"universe":"component","start":"2026-01-01","end":null,"interval":"1d"}',
        encoding="utf-8",
    )

    with pytest.raises(ValueError, match="incompatible OHLCV and ticker definitions"):
        combine_download_artifacts(
            [component_dir],
            tmp_path / "combined",
            dataset_name="taiwan_stratified_pilot",
        )


def test_download_ticker_frame_falls_back_to_twse_daily_for_taiwan_code(monkeypatch) -> None:
    def fake_yfinance_download(**_kwargs):
        return pd.DataFrame()

    def fake_fetch_json(_url, params):
        if params["date"] == "20260601":
            return TWSEStockDayResponse(
                stat="OK",
                date="20260601",
                title="115年06月 00981A 主動統一台股增長 各日成交資訊",
                fields=[
                    "日期",
                    "成交股數",
                    "成交金額",
                    "開盤價",
                    "最高價",
                    "最低價",
                    "收盤價",
                    "漲跌價差",
                    "成交筆數",
                    "註記",
                ],
                data=[
                    [
                        "115/06/01",
                        "254,690,698",
                        "8,109,667,428",
                        "31.69",
                        "32.07",
                        "31.61",
                        "31.70",
                        "+0.16",
                        "73,732",
                        "",
                    ]
                ],
            ).model_dump()
        return TWSEStockDayResponse(stat="很抱歉，沒有符合條件的資料!").model_dump()

    monkeypatch.setattr(download_module.yf, "download", fake_yfinance_download)
    monkeypatch.setattr(download_module, "fetch_json", fake_fetch_json)

    result = download_ticker_frame(
        ["00981A"],
        start="2026-06-01",
        end="2026-06-02",
        interval="1d",
        market="auto",
        retry_policy=NO_WAIT,
    )

    assert result.tickers[0].query_symbol == "00981A.TW"
    assert result.tickers[0].market == "twse"
    assert result.failed_batches == []
    assert result.ohlcv["ticker"].tolist() == ["00981A"]
    assert result.ohlcv["date"].tolist() == ["2026-06-01"]
    assert result.ohlcv["close"].tolist() == [31.70]
    assert result.ohlcv["volume"].tolist() == [254690698.0]
    assert any(
        snapshot.provider == "twse"
        and snapshot.status == "healthy"
        and snapshot.coverage == "available"
        for snapshot in result.provider_health
    )


def test_download_ticker_frame_falls_back_to_tpex_emerging_daily_for_taiwan_code(
    monkeypatch,
) -> None:
    def fake_yfinance_download(**_kwargs):
        return pd.DataFrame()

    def fake_fetch_json(_url, _params):
        return TWSEStockDayResponse(stat="很抱歉，沒有符合條件的資料!").model_dump()

    def fake_fetch_json_post(_url, params):
        if params["date"] == "20260601":
            return TPEXEmergingHistoricalResponse(
                stat="ok",
                date="20260620",
                tables=[
                    TPEXEmergingHistoricalTable(
                        title="興櫃個股歷史行情",
                        data=[
                            [
                                "115/06/01",
                                "5,054",
                                "124,850",
                                "25.20",
                                "24.50",
                                "24.70",
                                "6",
                                "0",
                                "0",
                                "0.00",
                                "0.00",
                                "0.00",
                                "0",
                            ]
                        ],
                    )
                ],
            ).model_dump()
        return TPEXEmergingHistoricalResponse(stat="查無資料").model_dump()

    monkeypatch.setattr(download_module.yf, "download", fake_yfinance_download)
    monkeypatch.setattr(download_module, "fetch_json", fake_fetch_json)
    monkeypatch.setattr(download_module, "fetch_json_post", fake_fetch_json_post)

    result = download_ticker_frame(
        ["5240"],
        start="2026-06-01",
        end="2026-06-02",
        interval="1d",
        market="auto",
        retry_policy=NO_WAIT,
    )

    assert result.tickers[0].query_symbol == "5240.EMERGING"
    assert result.tickers[0].market == "emerging"
    assert result.failed_batches == []
    assert result.ohlcv["ticker"].tolist() == ["5240"]
    assert result.ohlcv["date"].tolist() == ["2026-06-01"]
    assert result.ohlcv["high"].tolist() == [25.20]
    assert result.ohlcv["low"].tolist() == [24.50]
    assert result.ohlcv["close"].tolist() == [124850 / 5054]
    assert result.ohlcv["volume"].tolist() == [5054.0]
    assert any(
        snapshot.provider == "tpex_emerging"
        and snapshot.status == "healthy"
        and snapshot.coverage == "available"
        for snapshot in result.provider_health
    )


def test_download_ticker_frame_tries_tpex_yfinance_symbol_before_official_fallbacks(
    monkeypatch,
) -> None:
    requested: list[list[str]] = []

    def fake_yfinance_download(**kwargs):
        requested.append(list(kwargs["tickers"]))
        if kwargs["tickers"] != ["6488.TWO"]:
            return pd.DataFrame()
        index = pd.DatetimeIndex(["2015-01-05", "2026-10-08"], name="Date")
        columns = pd.MultiIndex.from_product(
            [["6488.TWO"], ["Open", "High", "Low", "Close", "Adj Close", "Volume"]]
        )
        return pd.DataFrame(
            [
                [300.0, 305.0, 298.0, 301.0, 301.0, 1000.0],
                [400.0, 410.0, 395.0, 405.0, 405.0, 2000.0],
            ],
            index=index,
            columns=columns,
        )

    def fail_official_fallback(*_args, **_kwargs):
        raise AssertionError("official monthly fallbacks must not run when yfinance has .TWO data")

    monkeypatch.setattr(download_module.yf, "download", fake_yfinance_download)
    monkeypatch.setattr(download_module, "fetch_json", fail_official_fallback)
    monkeypatch.setattr(
        download_module,
        "fetch_json_post",
        lambda _url, _params: TPEXEmergingHistoricalResponse(stat="查無資料").model_dump(),
    )

    result = download_ticker_frame(
        ["6488"], start="2015-01-01", interval="1d", market="auto", retry_policy=NO_WAIT
    )

    assert requested[0] == ["6488.TW"]
    assert requested[-1] == ["6488.TWO"]
    assert result.tickers[0].query_symbol == "6488.TWO"
    assert result.tickers[0].market == "tpex"
    assert result.failed_batches == []
    assert result.ohlcv["ticker"].tolist() == ["6488", "6488"]
    assert result.ohlcv["close"].tolist() == [301.0, 405.0]
    assert any(
        snapshot.provider == "yfinance"
        and snapshot.market == "tpex"
        and snapshot.coverage == "available"
        for snapshot in result.provider_health
    )


def test_download_ticker_frame_keeps_official_fallbacks_when_tpex_symbol_misses(
    monkeypatch,
) -> None:
    requested: list[list[str]] = []

    def fake_yfinance_download(**kwargs):
        requested.append(list(kwargs["tickers"]))
        return pd.DataFrame()

    monkeypatch.setattr(download_module.yf, "download", fake_yfinance_download)
    monkeypatch.setattr(
        download_module,
        "fetch_json",
        lambda _url, _params: TWSEStockDayResponse(stat="很抱歉，沒有符合條件的資料!").model_dump(),
    )
    monkeypatch.setattr(
        download_module,
        "fetch_json_post",
        lambda _url, _params: TPEXEmergingHistoricalResponse(stat="查無資料").model_dump(),
    )

    with pytest.raises(download_module.DownloadUnavailableError):
        download_ticker_frame(
            ["7583"], start="2026-06-01", end="2026-06-02", market="auto", retry_policy=NO_WAIT
        )

    assert ["7583.TWO"] in requested


def test_download_ticker_frame_labels_emerging_stocks_found_under_the_tpex_symbol(
    monkeypatch,
) -> None:
    def fake_yfinance_download(**kwargs):
        if kwargs["tickers"] != ["5240.TWO"]:
            return pd.DataFrame()
        index = pd.DatetimeIndex(["2026-10-08"], name="Date")
        columns = pd.MultiIndex.from_product(
            [["5240.TWO"], ["Open", "High", "Low", "Close", "Adj Close", "Volume"]]
        )
        return pd.DataFrame([[17.5, 18.2, 17.4, 17.9, 17.9, 5000.0]], index=index, columns=columns)

    def fake_fetch_json_post(_url, _params):
        return TPEXEmergingHistoricalResponse(
            stat="ok",
            date="20261008",
            tables=[
                TPEXEmergingHistoricalTable(
                    title="興櫃個股歷史行情",
                    data=[
                        [
                            "115/10/08",
                            "5,000",
                            "89,500",
                            "18.20",
                            "17.40",
                            "17.90",
                            "6",
                            "0",
                            "0",
                            "0.00",
                            "0.00",
                            "0.00",
                            "0",
                        ]
                    ],
                )
            ],
        ).model_dump()

    monkeypatch.setattr(download_module.yf, "download", fake_yfinance_download)
    monkeypatch.setattr(download_module, "fetch_json_post", fake_fetch_json_post)

    result = download_ticker_frame(
        ["5240"], start="2015-01-01", interval="1d", market="auto", retry_policy=NO_WAIT
    )

    assert result.tickers[0].market == "emerging"
    assert result.tickers[0].query_symbol == "5240.TWO"
    assert result.ohlcv["close"].tolist() == [17.9]
    assert any(
        snapshot.provider == "yfinance" and snapshot.market == "emerging"
        for snapshot in result.provider_health
    )


@pytest.mark.parametrize("market", ["twse", "tpex"])
def test_opt_in_price_repair_keeps_provider_corrected_ohlc(monkeypatch, market):
    query = "6147.TW" if market == "twse" else "6147.TWO"

    def provider(**kwargs):
        if market == "tpex" and kwargs["tickers"] == ["6147.TW"]:
            return pd.DataFrame()
        close = 50.0 if kwargs.get("repair") else 47.4
        return pd.DataFrame({
            (query, "Open"): [50.8], (query, "High"): [51.5],
            (query, "Low"): [49.5], (query, "Close"): [close],
            (query, "Adj Close"): [25.6], (query, "Volume"): [7923877],
        }, index=pd.DatetimeIndex(["2015-07-22"], name="Date"))

    monkeypatch.setattr(download_module.yf, "download", provider)
    monkeypatch.setattr(download_module, "_tpex_board", lambda ticker: "tpex")
    result = download_ticker_frame(
        ["6147"], start="2015-01-01", repair_prices=True, retry_policy=NO_WAIT,
    )
    assert result.ohlcv.iloc[0].close == 50.0
    assert result.ohlcv.iloc[0].low <= result.ohlcv.iloc[0].close <= result.ohlcv.iloc[0].high
