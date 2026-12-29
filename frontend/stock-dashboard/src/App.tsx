import { resolveModelMetadata } from "./lib/modelMetadata";
import {
  Activity,
  AlertTriangle,
  Database,
  Gauge,
  Info,
  ListChecks,
  RefreshCcw,
  Search,
  ShieldCheck,
  Target,
  Trash2
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis
} from "recharts";
import { formatAlertPolicy } from "./lib/alertPolicy";
import { localizedFreshnessMessage, localizedTrustSummary } from "./lib/trustSummary";
import {
  APIClientError,
  addWatchlistTicker,
  createPredictionJob,
  fetchCurrentModel,
  fetchLatestWarnings,
  fetchPredictionJob,
  fetchProviderHealth,
  fetchStatus,
  fetchTickerAnalysis,
  fetchTickerHistory,
  fetchTickers,
  fetchWatchlist,
  removeWatchlistTicker
} from "./lib/api";
import {
  numberLocale,
  readStoredLocale,
  storeLocale,
  translations,
  type DashboardCopy,
  type Locale
} from "./lib/i18n";
import type {
  APIStatus,
  CalibrationDriftMetadata,
  CurrentModel,
  FeatureAttribution,
  FreshnessAssessment,
  PredictionBatch,
  PredictionJob,
  PredictionRecord,
  ProviderHealthResponse,
  ReasonExplanation,
  TickerList,
  TickerAnalysis,
  WarningHistory,
  Watchlist,
  WatchlistTicker,
  WarningLevel
} from "./lib/schemas";
import {
  analysisDataState,
  analysisTrustState,
  coverageStateForTicker,
  isPendingPredictionJob,
  isSyntheticRun,
  providerStateForTicker,
  recordsForTicker
} from "./lib/dashboardState";
import {
  addGroup,
  assignTickerToGroup,
  defaultWatchlistFilters,
  filterWatchlistTickers,
  groupForTicker,
  loadWatchlistGroupingState,
  removeGroup,
  saveWatchlistGroupingState,
  sortWatchlistTickers,
  type WatchlistFilters,
  type WatchlistGroupingState,
  type WatchlistSort
} from "./lib/watchlistView";

type LoadState = "idle" | "loading" | "ready" | "error";
type LoadAnalysisOptions = {
  allowAsyncFallback?: boolean;
  clearJob?: boolean;
};

const levelStyles: Record<WarningLevel, string> = {
  alert: "border-red-200 bg-red-50 text-red-800",
  watch: "border-amber-200 bg-amber-50 text-amber-800",
  abstain: "border-sky-200 bg-sky-50 text-sky-800",
  no_alert: "border-emerald-200 bg-emerald-50 text-emerald-800"
};

const barColors = ["#c2410c", "#0369a1", "#166534", "#b45309"];
const sessionWatchlistStorageKey = "tsi.session.watchlist_name";

function formatPercent(value: number | undefined, na = "n/a"): string {
  if (value === undefined || Number.isNaN(value)) {
    return na;
  }
  return `${(value * 100).toFixed(1)}%`;
}

function formatNumber(value: number | undefined, locale: Locale, na = "n/a"): string {
  if (value === undefined || Number.isNaN(value)) {
    return na;
  }
  return value.toLocaleString(numberLocale(locale));
}

function errorMessage(error: unknown, copy: DashboardCopy): string {
  if (error instanceof APIClientError) {
    return `${error.message} (${error.code})`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return copy.errors.unexpected;
}

function normalizeTicker(value: string): string {
  return value.trim().toUpperCase();
}

function createSessionWatchlistName(): string {
  // randomUUID is limited to secure contexts; getRandomValues also works over plain HTTP.
  const randomID =
    typeof globalThis.crypto.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("");
  return `session-${randomID.replace(/[^a-zA-Z0-9-]/g, "")}`;
}

function getSessionWatchlistName(): string {
  if (typeof window === "undefined") {
    return createSessionWatchlistName();
  }
  try {
    const existing = window.sessionStorage.getItem(sessionWatchlistStorageKey);
    if (existing) {
      return existing;
    }
    const nextName = createSessionWatchlistName();
    window.sessionStorage.setItem(sessionWatchlistStorageKey, nextName);
    return nextName;
  } catch {
    return createSessionWatchlistName();
  }
}

function summarizeBatch(batch: PredictionBatch | null) {
  const records = batch?.records ?? [];
  const counts: Record<WarningLevel, number> = {
    alert: 0,
    watch: 0,
    abstain: 0,
    no_alert: 0
  };
  for (const record of records) {
    counts[record.warning_level] += 1;
  }
  const averageTrust =
    records.length > 0
      ? records.reduce((sum, record) => sum + record.trust_score, 0) / records.length
      : undefined;
  const highestRisk = records[0];
  const lowestTrust = records.reduce<PredictionRecord | undefined>((current, record) => {
    if (!current || record.trust_score < current.trust_score) {
      return record;
    }
    return current;
  }, undefined);

  return {
    counts,
    averageTrust,
    highestRisk,
    lowestTrust
  };
}

function summarizeCoverage(tickerList: TickerList | null, copy: DashboardCopy): string {
  if (!tickerList || tickerList.tickers.length === 0) {
    return copy.common.na;
  }
  const usCount = tickerList.tickers.filter((ticker) => ticker.market === "us").length;
  const taiwanCount = tickerList.tickers.filter((ticker) => ticker.market === "taiwan").length;
  const unknownCount = tickerList.tickers.length - usCount - taiwanCount;
  const parts = [];
  if (usCount > 0) {
    parts.push(`${usCount} ${copy.markets.us}`);
  }
  if (taiwanCount > 0) {
    parts.push(`${taiwanCount} ${copy.markets.taiwan}`);
  }
  if (unknownCount > 0) {
    parts.push(`${unknownCount} ${copy.markets.unknown}`);
  }
  return parts.join(" / ");
}

export default function App() {
  const [watchlistName] = useState(getSessionWatchlistName);
  const [locale, setLocale] = useState<Locale>(readStoredLocale);
  const [status, setStatus] = useState<APIStatus | null>(null);
  const [model, setModel] = useState<CurrentModel | null>(null);
  const [latestWarnings, setLatestWarnings] = useState<PredictionBatch | null>(null);
  const [tickerList, setTickerList] = useState<TickerList | null>(null);
  const [watchlist, setWatchlist] = useState<Watchlist | null>(null);
  const [watchlistGrouping, setWatchlistGrouping] = useState<WatchlistGroupingState>(() =>
    loadWatchlistGroupingState(watchlistName)
  );
  const [watchlistFilters, setWatchlistFilters] = useState<WatchlistFilters>(defaultWatchlistFilters);
  const [watchlistSort, setWatchlistSort] = useState<WatchlistSort>("ticker");
  const [watchlistGroupInput, setWatchlistGroupInput] = useState("");
  const [providerHealth, setProviderHealth] = useState<ProviderHealthResponse | null>(null);
  const [analysis, setAnalysis] = useState<TickerAnalysis | null>(null);
  const [predictionJob, setPredictionJob] = useState<PredictionJob | null>(null);
  const [history, setHistory] = useState<WarningHistory | null>(null);
  const [tickerInput, setTickerInput] = useState("");
  const [selectedTicker, setSelectedTicker] = useState("");
  const [batchState, setBatchState] = useState<LoadState>("idle");
  const [analysisState, setAnalysisState] = useState<LoadState>("idle");
  const [batchError, setBatchError] = useState("");
  const [analysisError, setAnalysisError] = useState("");
  const [analysisNotice, setAnalysisNotice] = useState("");
  const [historyState, setHistoryState] = useState<LoadState>("idle");
  const [historyError, setHistoryError] = useState("");
  const [watchlistError, setWatchlistError] = useState("");
  const [providerHealthError, setProviderHealthError] = useState("");
  const [predictionJobError, setPredictionJobError] = useState("");

  const copy = translations[locale];
  const batchSummary = useMemo(() => summarizeBatch(latestWarnings), [latestWarnings]);
  const coverageSummary = useMemo(() => summarizeCoverage(tickerList, copy), [tickerList, copy]);

  useEffect(() => {
    saveWatchlistGroupingState(watchlistName, watchlistGrouping);
  }, [watchlistGrouping, watchlistName]);

  function changeLocale(nextLocale: Locale) {
    setLocale(nextLocale);
    storeLocale(nextLocale);
  }

  const loadBatch = useCallback(async () => {
    setBatchState("loading");
    setBatchError("");
    try {
      const [nextStatus, nextModel, nextWarnings, nextTickers, nextWatchlist] = await Promise.all([
        fetchStatus(),
        fetchCurrentModel(),
        fetchLatestWarnings(75),
        fetchTickers(),
        fetchWatchlist(watchlistName)
      ]);
      setStatus(nextStatus);
      setModel(nextModel);
      setLatestWarnings(nextWarnings);
      setTickerList(nextTickers);
      setWatchlist(nextWatchlist);
      setWatchlistError("");
      try {
        setProviderHealth(await fetchProviderHealth());
        setProviderHealthError("");
      } catch (providerError) {
        setProviderHealth(null);
        setProviderHealthError(errorMessage(providerError, copy));
      }
      setBatchState("ready");
    } catch (error) {
      setBatchError(errorMessage(error, copy));
      setBatchState("error");
    }
  }, [copy, watchlistName]);

  const rememberViewedTicker = useCallback(
    async (ticker: string) => {
      const nextWatchlist = await addWatchlistTicker(ticker, watchlistName);
      setWatchlist(nextWatchlist);
      setWatchlistError("");
      const hasLatestWarning = nextWatchlist.tickers.some(
        (entry) => entry.ticker === ticker && entry.has_latest_warning
      );
      if (!hasLatestWarning) {
        setAnalysisNotice(copy.notices.watchlistJoinNotRefreshed(ticker));
      }
    },
    [copy, watchlistName]
  );

  const loadAnalysis = useCallback(async (ticker: string, options: LoadAnalysisOptions = {}) => {
    const normalized = normalizeTicker(ticker);
    if (!normalized) {
      return;
    }
    const allowAsyncFallback = options.allowAsyncFallback ?? true;
    const clearJob = options.clearJob ?? true;
    if (clearJob) {
      setPredictionJob(null);
      setPredictionJobError("");
    }
    setAnalysisState("loading");
    setAnalysisError("");
    setAnalysisNotice("");
    setHistory(null);
    setHistoryState("loading");
    setHistoryError("");
    try {
      const nextAnalysis = await fetchTickerAnalysis(normalized);
      setAnalysis(nextAnalysis);
      setAnalysisState("ready");
      try {
        const nextHistory = await fetchTickerHistory(normalized);
        setHistory(nextHistory);
        setHistoryState("ready");
      } catch (historyLoadError) {
        setHistory(null);
        if (historyLoadError instanceof APIClientError && historyLoadError.code === "ticker_not_found") {
          setHistoryState("ready");
        } else {
          setHistoryError(errorMessage(historyLoadError, copy));
          setHistoryState("error");
        }
      }
      try {
        await rememberViewedTicker(normalized);
      } catch (watchlistAddError) {
        setWatchlistError(errorMessage(watchlistAddError, copy));
      }
    } catch (error) {
      setAnalysis(null);
      setHistory(null);
      setHistoryState("idle");
      const canQueueAsync =
        error instanceof APIClientError &&
        (error.code === "ticker_not_found" ||
          error.code === "on_demand_analysis_failed" ||
          error.code === "on_demand_analysis_busy");
      if (canQueueAsync) {
        if (allowAsyncFallback) {
          try {
            const queuedJob = await createPredictionJob(normalized, {
              idempotencyKey: `dashboard-${normalized}-${Date.now()}`
            });
            setPredictionJob(queuedJob);
            setAnalysisNotice(copy.notices.predictionQueued(normalized));
            setAnalysisError("");
            setAnalysisState("loading");
            return;
          } catch (jobError) {
            setPredictionJobError(errorMessage(jobError, copy));
          }
        }
        setAnalysisError(
          error.code === "ticker_not_found"
            ? copy.errors.noMarketData(normalized)
            : error.code === "on_demand_analysis_busy"
              ? copy.errors.onDemandBusy
              : errorMessage(error, copy)
        );
        setAnalysisState("error");
        return;
      }
      setAnalysisError(errorMessage(error, copy));
      setAnalysisState("error");
    }
  }, [copy, rememberViewedTicker]);

  useEffect(() => {
    void loadBatch();
  }, [loadBatch]);

  useEffect(() => {
    if (selectedTicker) {
      void loadAnalysis(selectedTicker);
    }
  }, [loadAnalysis, selectedTicker]);

  useEffect(() => {
    if (!predictionJob || predictionJob.ticker !== selectedTicker || !isPendingPredictionJob(predictionJob)) {
      return undefined;
    }
    let cancelled = false;
    const poll = async () => {
      try {
        const nextJob = await fetchPredictionJob(predictionJob.id);
        if (cancelled) {
          return;
        }
        setPredictionJob(nextJob);
        setPredictionJobError("");
        if (nextJob.status === "completed") {
          await loadAnalysis(nextJob.ticker, { allowAsyncFallback: false, clearJob: false });
        }
      } catch (error) {
        if (!cancelled) {
          setPredictionJobError(errorMessage(error, copy));
        }
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [copy, loadAnalysis, predictionJob?.id, predictionJob?.status, predictionJob?.ticker, selectedTicker]);

  function submitTicker(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const normalized = normalizeTicker(tickerInput);
    if (normalized) {
      setSelectedTicker(normalized);
    }
  }

  function refreshAll() {
    void loadBatch();
    if (selectedTicker) {
      void loadAnalysis(selectedTicker);
    }
  }

  async function removeTickerFromWatchlist(ticker: string) {
    setWatchlistError("");
    try {
      const nextWatchlist = await removeWatchlistTicker(ticker, watchlistName);
      setWatchlist(nextWatchlist);
      setWatchlistGrouping((current) => {
        const nextAssignments = { ...current.assignments };
        delete nextAssignments[ticker.toUpperCase()];
        return { ...current, assignments: nextAssignments };
      });
    } catch (error) {
      setWatchlistError(errorMessage(error, copy));
    }
  }

  async function removeTickersFromWatchlist(tickers: string[]) {
    for (const ticker of tickers) {
      await removeTickerFromWatchlist(ticker);
    }
  }

  return (
    <main className="min-h-screen bg-paper text-ink">
      <div className="mx-auto flex w-full max-w-7xl flex-col gap-6 px-4 py-5 sm:px-6 lg:px-8">
        <header className="flex flex-col gap-4 border-b border-line pb-5 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <p className="text-sm font-semibold uppercase tracking-normal text-data">
              {copy.productName}
            </p>
            <h1 className="text-2xl font-semibold tracking-normal sm:text-3xl">
              {copy.appTitle}
            </h1>
          </div>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            <div
              className="inline-flex h-11 rounded-md border border-line bg-white p-1 shadow-xs"
              aria-label={copy.language.label}
            >
              {(["zh-Hant", "en"] as const).map((option) => (
                <button
                  key={option}
                  className={`rounded px-3 text-sm font-semibold ${
                    locale === option ? "bg-ink text-white" : "text-slate-600 hover:bg-slate-50"
                  }`}
                  type="button"
                  onClick={() => changeLocale(option)}
                >
                  {option === "zh-Hant" ? copy.language.zhHant : copy.language.english}
                </button>
              ))}
            </div>
            <form
              className="flex min-w-0 rounded-md border border-line bg-white shadow-xs"
              onSubmit={submitTicker}
            >
              <input
                className="h-11 min-w-0 flex-1 rounded-l-md px-3 text-sm font-medium outline-hidden ring-0 placeholder:text-slate-400 sm:w-48"
                value={tickerInput}
                onChange={(event) => setTickerInput(event.target.value)}
                placeholder={copy.searchPlaceholder}
                aria-label={copy.searchAria}
              />
              <button
                className="inline-flex h-11 items-center gap-2 rounded-r-md bg-ink px-4 text-sm font-semibold text-white hover:bg-slate-700 focus:outline-hidden focus:ring-2 focus:ring-data"
                type="submit"
              >
                <Search size={17} aria-hidden="true" />
                {copy.common.search}
              </button>
            </form>
            <button
              className="inline-flex h-11 items-center justify-center gap-2 rounded-md border border-line bg-white px-4 text-sm font-semibold text-ink shadow-xs hover:bg-slate-50 focus:outline-hidden focus:ring-2 focus:ring-data"
              type="button"
              onClick={refreshAll}
            >
              <RefreshCcw size={17} aria-hidden="true" />
              {copy.common.refresh}
            </button>
          </div>
        </header>

        {isSyntheticRun(analysis?.run_id) || isSyntheticRun(status?.run_id) ? (
          <NoticeBanner message={copy.notices.syntheticData} />
        ) : null}
        {batchError ? <ErrorBanner message={batchError} /> : null}
        {watchlistError ? <ErrorBanner message={watchlistError} /> : null}
        {providerHealthError ? <NoticeBanner message={copy.errors.providerHealthUnavailable} /> : null}
        {status?.last_error ? <ErrorBanner message={status.last_error} /> : null}
        {predictionJobError ? <ErrorBanner message={copy.errors.predictionJobUnavailable} /> : null}

        <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-6">
          <MetricCard
            icon={<AlertTriangle size={18} />}
            label={copy.metrics.alerts}
            value={formatNumber(batchSummary.counts.alert, locale, copy.common.na)}
            tone="risk"
          />
          <MetricCard
            icon={<Target size={18} />}
            label={copy.metrics.watch}
            value={formatNumber(batchSummary.counts.watch, locale, copy.common.na)}
            tone="watch"
          />
          <MetricCard
            icon={<ShieldCheck size={18} />}
            label={copy.metrics.avgTrust}
            value={formatPercent(batchSummary.averageTrust, copy.common.na)}
            tone="trust"
          />
          <MetricCard
            icon={<Gauge size={18} />}
            label={copy.metrics.highestRisk}
            value={batchSummary.highestRisk?.ticker ?? copy.common.na}
            detail={formatPercent(batchSummary.highestRisk?.calibrated_risk_probability, copy.common.na)}
            tone="risk"
          />
          <MetricCard
            icon={<Activity size={18} />}
            label={copy.metrics.lowestTrust}
            value={batchSummary.lowestTrust?.ticker ?? copy.common.na}
            detail={formatPercent(batchSummary.lowestTrust?.trust_score, copy.common.na)}
            tone="watch"
          />
          <MetricCard
            icon={<Database size={18} />}
            label={copy.metrics.coverage}
            value={formatNumber(tickerList?.record_count ?? status?.record_count, locale, copy.common.na)}
            detail={`${coverageSummary} / ${copy.common.viewed} ${formatNumber(
              watchlist?.record_count,
              locale,
              copy.common.na
            )}`}
            tone="data"
          />
        </section>

        <OperationalStatusPanel
          analysis={analysis}
          analysisState={analysisState}
          providerHealth={providerHealth}
          providerHealthError={providerHealthError}
          predictionJob={predictionJob}
          predictionJobError={predictionJobError}
          selectedTicker={selectedTicker}
          copy={copy}
        />

        <section className="grid gap-5 xl:grid-cols-[minmax(0,1.1fr)_minmax(420px,0.9fr)]">
          <AnalysisPanel
            analysis={analysis}
            state={analysisState}
            error={analysisError}
            notice={analysisNotice}
            copy={copy}
          />
          <TrustPanel analysis={analysis} model={model} status={status} copy={copy} />
        </section>

        <WarningTimelinePanel
          history={history}
          state={historyState}
          error={historyError}
          copy={copy}
          locale={locale}
        />

        <section className="grid gap-5 xl:grid-cols-[minmax(0,0.95fr)_minmax(0,1.05fr)]">
          <WatchlistPanel
            watchlist={watchlist}
            watchlistName={watchlistName}
            selectedTicker={selectedTicker}
            locale={locale}
            copy={copy}
            onSelectTicker={(ticker) => {
              setTickerInput(ticker);
              setSelectedTicker(ticker);
            }}
            onRemoveTicker={removeTickerFromWatchlist}
            filters={watchlistFilters}
            sort={watchlistSort}
            grouping={watchlistGrouping}
            groupInput={watchlistGroupInput}
            onChangeFilters={setWatchlistFilters}
            onChangeSort={setWatchlistSort}
            onChangeGroupInput={setWatchlistGroupInput}
            onAddGroup={() => {
              setWatchlistGrouping((current) => addGroup(current, watchlistGroupInput));
              setWatchlistGroupInput("");
            }}
            onRemoveGroup={(group) => {
              setWatchlistGrouping((current) => removeGroup(current, group));
              setWatchlistFilters((current) => ({
                ...current,
                group: current.group === group ? "" : current.group
              }));
            }}
            onAssignGroup={(ticker, group) => {
              setWatchlistGrouping((current) => assignTickerToGroup(current, ticker, group));
            }}
            onBulkRemoveTickers={removeTickersFromWatchlist}
          />
          <WarningsTable
            records={latestWarnings?.records ?? []}
            selectedTicker={selectedTicker}
            locale={locale}
            copy={copy}
            onSelectTicker={(ticker) => {
              setTickerInput(ticker);
              setSelectedTicker(ticker);
            }}
            loading={batchState === "loading"}
          />
        </section>

        <section>
          <ReasonsPanel reasons={analysis?.reasons ?? []} copy={copy} locale={locale} />
        </section>
      </div>
    </main>
  );
}

function formatAxisPercent(value: number): string {
  return `${Math.round(Number(value) * 100)}%`;
}

function MetricCard({
  icon,
  label,
  value,
  detail,
  tone
}: {
  icon: ReactNode;
  label: string;
  value: string;
  detail?: string;
  tone: "risk" | "watch" | "trust" | "data";
}) {
  const toneClass = {
    risk: "text-risk bg-orange-50",
    watch: "text-watch bg-amber-50",
    trust: "text-trust bg-emerald-50",
    data: "text-data bg-sky-50"
  }[tone];

  return (
    <div className="min-h-[104px] rounded-lg border border-line bg-white p-4 shadow-panel">
      <div className="flex items-center justify-between gap-3">
        <span className="text-xs font-semibold uppercase tracking-normal text-slate-500">{label}</span>
        <span className={`grid h-8 w-8 place-items-center rounded-md ${toneClass}`}>{icon}</span>
      </div>
      <div className="mt-3 flex items-end justify-between gap-3">
        <span className="shrink-0 text-2xl font-semibold tracking-normal">{value}</span>
        {detail ? (
          <span className="min-w-0 pb-1 text-right text-sm font-medium text-slate-500">{detail}</span>
        ) : null}
      </div>
    </div>
  );
}

function operationalTone(value: string): string {
  if (["fresh", "trusted", "healthy", "available", "completed"].includes(value)) {
    return "border-emerald-200 bg-emerald-50 text-emerald-900";
  }
  if (["stale", "limited", "degraded", "partial", "queued", "running"].includes(value)) {
    return "border-amber-200 bg-amber-50 text-amber-900";
  }
  if (["unusable", "abstain", "unavailable", "failed", "cancelled"].includes(value)) {
    return "border-red-200 bg-red-50 text-red-900";
  }
  return "border-slate-200 bg-slate-50 text-slate-700";
}

function OperationalStatusPanel({
  analysis,
  analysisState,
  providerHealth,
  providerHealthError,
  predictionJob,
  predictionJobError,
  selectedTicker,
  copy
}: {
  analysis: TickerAnalysis | null;
  analysisState: LoadState;
  providerHealth: ProviderHealthResponse | null;
  providerHealthError: string;
  predictionJob: PredictionJob | null;
  predictionJobError: string;
  selectedTicker: string;
  copy: DashboardCopy;
}) {
  const ticker = selectedTicker || analysis?.ticker;
  const providerRecords = recordsForTicker(providerHealth?.records ?? [], ticker);
  const freshnessState = analysisDataState(analysis);
  const trustState = analysisTrustState(analysis);
  const providerState = providerStateForTicker(providerHealth?.records ?? [], ticker);
  const coverageState = coverageStateForTicker(providerHealth?.records ?? [], ticker);
  const jobState = predictionJob?.status ?? (analysisState === "loading" ? "running" : analysisState === "error" ? "failed" : "unknown");
  const providerDetail = providerHealthError
    ? copy.states.providerHealthUnavailable
    : providerRecords.length === 0
      ? copy.states.noProviderHealth
      : providerRecords
          .map((record) => `${record.provider}: ${record.last_error_code || copy.operational[record.status]}`)
          .join(" · ");
  const jobDetail = predictionJob?.failure_message || predictionJobError || (ticker ? ticker : copy.common.na);

  return (
    <section className="rounded-lg border border-line bg-white p-5 shadow-panel" aria-live="polite">
      <div className="mb-4 flex flex-col gap-2 border-b border-line pb-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold tracking-normal">{copy.panels.operationalStatus}</h2>
          <p className="mt-1 text-sm text-slate-500">
            {ticker ? `${copy.labels.ticker}: ${ticker}` : copy.panels.noTickerSelected}
          </p>
        </div>
        <Activity className="text-data" size={22} aria-hidden="true" />
      </div>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <OperationalCard
          label={copy.labels.analysisStatus}
          value={
            analysisState === "loading"
              ? copy.states.loadingAnalysis
              : analysisState === "error"
                ? copy.states.unavailable
                : analysis
                  ? copy.operational.completed
                  : copy.common.noAnalysis
          }
          detail={analysis?.generated_at || copy.common.na}
          tone={analysisState === "error" ? "unavailable" : analysisState === "loading" ? "running" : analysis ? "completed" : "unknown"}
        />
        <OperationalCard
          label={copy.labels.freshness}
          value={copy.operational[freshnessState]}
          detail={
            analysis
              ? localizedFreshnessMessage(analysis.data_freshness.freshness, copy)
              : copy.common.na
          }
          tone={freshnessState}
        />
        <OperationalCard
          label={copy.labels.trustStatus}
          value={copy.operational[trustState]}
          detail={analysis ? localizedTrustSummary(analysis.trust, copy) : copy.common.na}
          tone={trustState}
        />
        <OperationalCard
          label={copy.labels.providerStatus}
          value={copy.operational[providerState]}
          detail={providerDetail}
          tone={providerState}
        />
        <OperationalCard
          label={copy.labels.coverageStatus}
          value={copy.operational[coverageState]}
          detail={providerRecords.map((record) => record.query_symbol).join(" · ") || copy.common.na}
          tone={coverageState}
        />
        <OperationalCard
          label={copy.labels.jobStatus}
          value={predictionJob ? copy.operational[jobState] : analysisState === "loading" ? copy.states.loadingPrediction : copy.operational.unknown}
          detail={jobDetail}
          tone={jobState}
        />
      </div>
    </section>
  );
}

function OperationalCard({
  label,
  value,
  detail,
  tone
}: {
  label: string;
  value: string;
  detail: string;
  tone: string;
}) {
  return (
    <div className={`min-h-[108px] rounded-md border p-3 ${operationalTone(tone)}`}>
      <p className="text-xs font-semibold uppercase tracking-normal opacity-75">{label}</p>
      <p className="mt-2 text-base font-semibold">{value}</p>
      <p className="mt-1 line-clamp-2 text-xs leading-5 opacity-80">{detail}</p>
    </div>
  );
}

function AnalysisPanel({
  analysis,
  state,
  error,
  notice,
  copy
}: {
  analysis: TickerAnalysis | null;
  state: LoadState;
  error: string;
  notice: string;
  copy: DashboardCopy;
}) {
  const chartData = analysis
    ? [
        { name: copy.chart.risk, value: analysis.warning.risk_probability },
        { name: copy.chart.calibrated, value: analysis.warning.calibrated_risk_probability },
        { name: copy.chart.trust, value: analysis.trust.trust_score },
        { name: copy.chart.uncertainty, value: analysis.trust.uncertainty_score }
      ]
    : [];

  return (
    <section className="rounded-lg border border-line bg-white p-5 shadow-panel">
      <div className="flex flex-col gap-3 border-b border-line pb-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="text-xl font-semibold tracking-normal">
              {analysis?.ticker ?? copy.panels.tickerAnalysis}
            </h2>
            {analysis ? <LevelBadge level={analysis.warning.level} copy={copy} /> : null}
          </div>
          <p className="mt-1 text-sm text-slate-500">
            {analysis ? `${analysis.date} | ${analysis.run_id}` : copy.panels.noTickerSelected}
          </p>
        </div>
        {analysis ? (
          <div className="text-right">
            <p className="text-xs font-semibold uppercase tracking-normal text-slate-500">
              {copy.panels.calibratedRisk}
            </p>
            <p className="text-3xl font-semibold tracking-normal text-risk">
              {formatPercent(analysis.warning.calibrated_risk_probability, copy.common.na)}
            </p>
          </div>
        ) : null}
      </div>

      {state === "loading" ? <PanelState label={copy.states.loadingAnalysis} /> : null}
      {state === "error" ? <ErrorBanner message={error} /> : null}
      {notice ? <NoticeBanner message={notice} /> : null}

      {analysis ? (
        <div className="mt-5 grid gap-5 lg:grid-cols-[minmax(0,0.9fr)_minmax(260px,0.7fr)]">
          <div className="min-h-[260px]">
            <ResponsiveContainer width="100%" height={260}>
              <BarChart data={chartData} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
                <CartesianGrid stroke="#e5e7eb" vertical={false} />
                <XAxis dataKey="name" tickLine={false} axisLine={false} interval={0} tick={{ fontSize: 12 }} />
                <YAxis domain={[0, 1]} width={52} tickFormatter={formatAxisPercent} />
                <Tooltip formatter={(value) => formatPercent(Number(value), copy.common.na)} />
                <Bar dataKey="value" radius={[6, 6, 0, 0]}>
                  {chartData.map((entry, index) => (
                    <Cell key={entry.name} fill={barColors[index % barColors.length]} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
          <div className="grid content-start gap-3">
            <ValueRow
              label={copy.labels.rawRisk}
              value={formatPercent(analysis.warning.risk_probability, copy.common.na)}
            />
            <ValueRow
              label={copy.labels.calibratedRisk}
              value={formatPercent(analysis.warning.calibrated_risk_probability, copy.common.na)}
            />
            <ValueRow
              label={copy.labels.alertThreshold}
              value={formatPercent(analysis.warning.alert_threshold, copy.common.na)}
            />
            <ValueRow
              label={copy.labels.watchThreshold}
              value={formatPercent(analysis.warning.watch_threshold, copy.common.na)}
            />
            <p className="rounded-md border border-line bg-slate-50 p-3 text-sm leading-6 text-slate-700">
              {copy.warningSummaries[analysis.warning.level]}
            </p>
          </div>
        </div>
      ) : null}
    </section>
  );
}

function TrustPanel({
  analysis,
  model,
  status,
  copy
}: {
  analysis: TickerAnalysis | null;
  model: CurrentModel | null;
  status: APIStatus | null;
  copy: DashboardCopy;
}) {
  const metadata = resolveModelMetadata(analysis, model, status);
  return (
    <section className="min-w-0 rounded-lg border border-line bg-white p-5 shadow-panel">
      <div className="flex items-center justify-between border-b border-line pb-4">
        <div>
          <h2 className="text-lg font-semibold tracking-normal">{copy.panels.trustAndModel}</h2>
          <p className="mt-1 text-sm text-slate-500">
            {metadata.modelName || copy.common.na}
          </p>
        </div>
        <ShieldCheck className="text-trust" size={24} aria-hidden="true" />
      </div>
      <div className="mt-5 grid gap-3">
        <ValueRow
          label={copy.labels.trustScore}
          value={formatPercent(analysis?.trust.trust_score, copy.common.na)}
        />
        <ValueRow
          label={copy.labels.trustStatus}
          value={
            analysis
              ? copy.trustStatuses[analysis.trust.trust_status] ?? analysis.trust.trust_status
              : copy.common.na
          }
        />
        <ValueRow
          label={copy.labels.uncertainty}
          value={formatPercent(analysis?.trust.uncertainty_score, copy.common.na)}
        />
        <ValueRow
          label={copy.labels.uncertaintyStatus}
          value={
            analysis
              ? copy.uncertaintyStatuses[analysis.trust.uncertainty_status] ??
                analysis.trust.uncertainty_status
              : copy.common.na
          }
        />
        <ValueRow label={copy.labels.calibration} value={analysis?.trust.calibration_method ?? copy.common.na} />
        <ValueRow
          label={copy.labels.alertPolicy}
          value={
            analysis?.alert_policy
              ? formatAlertPolicy(
                  analysis.alert_policy.alert_policy,
                  analysis.alert_policy.alert_target_met,
                  copy,
                  analysis.alert_policy.note !== ""
                )
              : copy.common.na
          }
        />
        <ValueRow
          label={copy.labels.watchPolicy}
          value={
            analysis?.alert_policy
              ? formatAlertPolicy(
                  analysis.alert_policy.watch_policy,
                  analysis.alert_policy.watch_target_met,
                  copy,
                  analysis.alert_policy.note !== ""
                )
              : copy.common.na
          }
        />
        <ValueRow
          label={copy.labels.dataAsOf}
          value={metadata.dataAsOf || copy.common.na}
        />
        <ValueRow
          label={copy.labels.generatedAt}
          value={metadata.generatedAt || copy.common.na}
        />
        {analysis ? <FreshnessPanel freshness={analysis.data_freshness.freshness} copy={copy} /> : null}
        <ValueRow
          label={copy.labels.modelBundle}
          value={metadata.modelBundle || copy.common.na}
        />
      </div>
      {analysis ? (
        <p className="mt-4 rounded-md border border-line bg-emerald-50 p-3 text-sm leading-6 text-emerald-900">
          {localizedTrustSummary(analysis.trust, copy)}
        </p>
      ) : null}
      {analysis ? <FeatureAttributionList attributions={analysis.feature_attributions ?? []} copy={copy} /> : null}
      {analysis ? <CalibrationDriftPanel drift={analysis.calibration_drift} copy={copy} /> : null}
    </section>
  );
}

function FreshnessPanel({
  freshness,
  copy
}: {
  freshness: FreshnessAssessment;
  copy: DashboardCopy;
}) {
  const stateClass =
    freshness.state === "fresh"
      ? "border-emerald-200 bg-emerald-50 text-emerald-900"
      : freshness.state === "stale"
        ? "border-amber-200 bg-amber-50 text-amber-900"
        : "border-red-200 bg-red-50 text-red-900";
  return (
    <div className={`rounded-md border p-3 ${stateClass}`}>
      <div className="flex items-center justify-between gap-3">
        <span className="text-xs font-semibold uppercase tracking-normal">{copy.labels.freshness}</span>
        <span className="text-xs font-semibold uppercase tracking-normal">
          {copy.freshnessStatuses[freshness.state] ?? freshness.state}
        </span>
      </div>
      <p className="mt-1 text-sm font-semibold">
        {copy.freshnessActions[freshness.action] ?? freshness.action}
      </p>
      <p className="mt-1 text-xs leading-5">{localizedFreshnessMessage(freshness, copy)}</p>
      <p className="mt-2 break-all font-mono text-[11px] opacity-75">
        {copy.labels.freshnessReason}: {freshness.reason_code} · {freshness.interval}
      </p>
    </div>
  );
}

function WarningTimelinePanel({
  history,
  state,
  error,
  copy,
  locale
}: {
  history: WarningHistory | null;
  state: LoadState;
  error: string;
  copy: DashboardCopy;
  locale: Locale;
}) {
  const records = history?.records ?? [];
  const chartData = records.map((record) => ({
    date: record.date,
    risk: record.risk_probability,
    calibrated: record.calibrated_risk_probability,
    trust: record.trust_score,
    uncertainty: record.uncertainty_score
  }));

  return (
    <section className="rounded-lg border border-line bg-white p-5 shadow-panel">
      <div className="mb-4 flex flex-col gap-2 border-b border-line pb-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold tracking-normal">{copy.panels.tickerTimeline}</h2>
          <p className="mt-1 text-sm text-slate-500">
            {history?.ticker ?? copy.common.noAnalysis} · {formatNumber(records.length, locale, copy.common.na)} {copy.common.rows}
          </p>
        </div>
        <Activity className="text-data" size={22} aria-hidden="true" />
      </div>
      {state === "loading" ? <PanelState label={copy.states.loadingHistory} /> : null}
      {state === "error" ? <ErrorBanner message={error || copy.errors.historyUnavailable} /> : null}
      {state !== "loading" && state !== "error" && records.length === 0 ? (
        <PanelState label={copy.states.noHistory} />
      ) : null}
      {records.length > 0 ? (
        <div className="grid gap-5 lg:grid-cols-[minmax(0,1.4fr)_minmax(360px,0.9fr)]">
          <div className="min-h-[300px]">
            <ResponsiveContainer width="100%" height={300}>
              <LineChart data={chartData} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
                <CartesianGrid stroke="#e5e7eb" vertical={false} />
                <XAxis dataKey="date" tickLine={false} axisLine={false} minTickGap={24} />
                <YAxis domain={[0, 1]} width={52} tickFormatter={formatAxisPercent} />
                <Tooltip formatter={(value) => formatPercent(Number(value), copy.common.na)} />
                <Legend />
                <Line type="monotone" dataKey="risk" name={copy.chart.risk} stroke="#c2410c" dot={false} />
                <Line
                  type="monotone"
                  dataKey="calibrated"
                  name={copy.chart.calibrated}
                  stroke="#0369a1"
                  dot={false}
                />
                <Line type="monotone" dataKey="trust" name={copy.chart.trust} stroke="#166534" dot={false} />
                <Line
                  type="monotone"
                  dataKey="uncertainty"
                  name={copy.chart.uncertainty}
                  stroke="#b45309"
                  dot={false}
                />
              </LineChart>
            </ResponsiveContainer>
          </div>
          <div className="max-h-[300px] overflow-auto rounded-md border border-line">
            <table className="min-w-[520px] w-full border-collapse text-left text-sm">
              <thead className="sticky top-0 bg-slate-50">
                <tr className="border-b border-line text-xs uppercase tracking-normal text-slate-500">
                  <th className="px-3 py-3 font-semibold">{copy.labels.date}</th>
                  <th className="px-3 py-3 font-semibold">{copy.labels.calibratedRisk}</th>
                  <th className="px-3 py-3 font-semibold">{copy.labels.trustScore}</th>
                  <th className="px-3 py-3 font-semibold">{copy.labels.uncertainty}</th>
                  <th className="px-3 py-3 font-semibold">{copy.labels.level}</th>
                </tr>
              </thead>
              <tbody>
                {records.map((record) => (
                  <tr key={`${record.run_id}-${record.date}`} className="border-b border-line last:border-0">
                    <td className="px-3 py-3 font-medium whitespace-nowrap">{record.date}</td>
                    <td className="px-3 py-3">{formatPercent(record.calibrated_risk_probability, copy.common.na)}</td>
                    <td className="px-3 py-3">{formatPercent(record.trust_score, copy.common.na)}</td>
                    <td className="px-3 py-3">{formatPercent(record.uncertainty_score, copy.common.na)}</td>
                    <td className="px-3 py-3">
                      <LevelBadge level={record.warning_level} copy={copy} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
    </section>
  );
}

function FeatureAttributionList({
  attributions,
  copy
}: {
  attributions: FeatureAttribution[];
  copy: DashboardCopy;
}) {
  const sorted = [...attributions].sort(
    (left, right) => Math.abs(right.contribution) - Math.abs(left.contribution)
  );

  return (
    <div className="mt-5 rounded-md border border-line bg-slate-50 p-4">
      <h3 className="text-sm font-semibold text-ink">{copy.panels.featureAttributions}</h3>
      <p className="mt-1 text-xs leading-5 text-slate-600">{copy.attributionNote}</p>
      {sorted.length === 0 ? (
        <p className="mt-3 text-sm text-slate-500">{copy.common.na}</p>
      ) : (
        <div className="mt-3 grid gap-2">
          {sorted.map((attribution) => {
            const contributionClass =
              attribution.direction === "positive" ? "text-risk" : "text-trust";
            const sign = attribution.contribution >= 0 ? "+" : "";
            return (
              <div
                key={`${attribution.feature}-${attribution.method}`}
                className="flex items-center justify-between gap-3 rounded-sm border border-line bg-white px-3 py-2"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-ink">{attribution.feature}</p>
                  <p className="text-xs text-slate-500">
                    {attribution.value === null ? copy.common.na : attribution.value.toFixed(4)} · {attribution.method}
                  </p>
                </div>
                <span className={`shrink-0 font-mono text-sm font-semibold ${contributionClass}`}>
                  {sign}{attribution.contribution.toFixed(4)}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function CalibrationDriftPanel({
  drift,
  copy
}: {
  drift: CalibrationDriftMetadata;
  copy: DashboardCopy;
}) {
  const statusClass =
    drift.status === "degraded"
      ? "border-red-200 bg-red-50 text-red-900"
      : drift.status === "not_evaluated"
        ? "border-amber-200 bg-amber-50 text-amber-900"
        : "border-emerald-200 bg-emerald-50 text-emerald-900";
  const formatDelta = (value: number | null) => (value === null ? copy.common.na : value.toFixed(4));

  return (
    <div className={`mt-5 rounded-md border p-4 ${statusClass}`}>
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-sm font-semibold">{copy.panels.calibrationDrift}</h3>
        <span className="text-xs font-semibold uppercase tracking-wide">
          {copy.driftStatuses[drift.status] ?? drift.status}
        </span>
      </div>
      <div className="mt-3 grid gap-1 text-xs sm:grid-cols-2">
        <span>
          {copy.labels.eventRateDelta}: {formatDelta(drift.event_rate_delta)}
        </span>
        <span>
          {copy.labels.eceDelta}: {formatDelta(drift.ece_delta)}
        </span>
        <span>
          {copy.labels.brierDelta}: {formatDelta(drift.brier_delta)}
        </span>
        <span>
          {copy.labels.calibrationRows}: {drift.calibration_rows}
        </span>
        <span>
          {copy.labels.recentRows}: {drift.recent_rows}
        </span>
        <span>
          {copy.labels.driftSignals}: {drift.signals.length > 0 ? drift.signals.join(", ") : copy.common.na}
        </span>
      </div>
      <p className="mt-3 text-xs leading-5">{drift.note || copy.common.na}</p>
    </div>
  );
}

function ReasonsPanel({
  reasons,
  copy,
  locale
}: {
  reasons: ReasonExplanation[];
  copy: DashboardCopy;
  locale: Locale;
}) {
  return (
    <section className="rounded-lg border border-line bg-white p-5 shadow-panel">
      <div className="mb-4 flex items-center justify-between border-b border-line pb-4">
        <div>
          <h2 className="text-lg font-semibold tracking-normal">{copy.panels.reasonCodes}</h2>
          <p className="mt-1 text-sm text-slate-500">
            {formatNumber(reasons.length, locale, copy.common.na)} {copy.common.reasons}
          </p>
        </div>
        <Info className="text-data" size={22} aria-hidden="true" />
      </div>
      <div className="grid gap-3">
        {reasons.length === 0 ? <PanelState label={copy.states.noReasonCodes} /> : null}
        {reasons.map((reason) => (
          <ReasonItem key={reason.code} reason={reason} copy={copy} />
        ))}
      </div>
    </section>
  );
}

function ReasonItem({ reason, copy }: { reason: ReasonExplanation; copy: DashboardCopy }) {
  const severityClass = {
    alert: "border-red-200 bg-red-50 text-red-900",
    watch: "border-amber-200 bg-amber-50 text-amber-900",
    info: "border-sky-200 bg-sky-50 text-sky-900"
  }[reason.severity];
  const localizedReason = copy.reasonCodes[reason.code] ?? {
    title: reason.title,
    detail: reason.detail
  };

  return (
    <div className={`rounded-md border p-3 ${severityClass}`}>
      <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-sm font-semibold">{localizedReason.title}</p>
        <span className="text-xs font-semibold uppercase tracking-normal">
          {copy.severity[reason.severity]}
        </span>
      </div>
      <p className="mt-2 text-sm leading-6">{localizedReason.detail}</p>
      <p className="mt-2 break-all font-mono text-xs opacity-75">{reason.code}</p>
    </div>
  );
}

function WatchlistPanel({
  watchlist,
  watchlistName,
  selectedTicker,
  locale,
  copy,
  onSelectTicker,
  onRemoveTicker,
  filters,
  sort,
  grouping,
  groupInput,
  onChangeFilters,
  onChangeSort,
  onChangeGroupInput,
  onAddGroup,
  onRemoveGroup,
  onAssignGroup,
  onBulkRemoveTickers
}: {
  watchlist: Watchlist | null;
  watchlistName: string;
  selectedTicker: string;
  locale: Locale;
  copy: DashboardCopy;
  onSelectTicker: (ticker: string) => void;
  onRemoveTicker: (ticker: string) => void;
  filters: WatchlistFilters;
  sort: WatchlistSort;
  grouping: WatchlistGroupingState;
  groupInput: string;
  onChangeFilters: (filters: WatchlistFilters) => void;
  onChangeSort: (sort: WatchlistSort) => void;
  onChangeGroupInput: (value: string) => void;
  onAddGroup: () => void;
  onRemoveGroup: (group: string) => void;
  onAssignGroup: (ticker: string, group: string) => void;
  onBulkRemoveTickers: (tickers: string[]) => Promise<void>;
}) {
  const tickers = sortWatchlistTickers(
    filterWatchlistTickers(watchlist?.tickers ?? [], filters, grouping),
    sort
  );
  const [selectedTickers, setSelectedTickers] = useState<Set<string>>(new Set());
  const selectedVisibleTickers = tickers.filter((ticker) => selectedTickers.has(ticker.ticker));
  function toggleTicker(ticker: string) {
    setSelectedTickers((current) => {
      const next = new Set(current);
      if (next.has(ticker)) next.delete(ticker);
      else next.add(ticker);
      return next;
    });
  }
  function toggleVisibleTickers() {
    setSelectedTickers((current) => {
      const next = new Set(current);
      const allSelected = tickers.length > 0 && tickers.every((ticker) => next.has(ticker.ticker));
      for (const ticker of tickers) {
        if (allSelected) next.delete(ticker.ticker);
        else next.add(ticker.ticker);
      }
      return next;
    });
  }
  async function bulkRemove() {
    if (selectedVisibleTickers.length === 0) return;
    const confirmed = typeof window === "undefined" || window.confirm(copy.common.confirmBulkRemove(selectedVisibleTickers.length));
    if (!confirmed) return;
    await onBulkRemoveTickers(selectedVisibleTickers.map((ticker) => ticker.ticker));
    setSelectedTickers((current) => {
      const next = new Set(current);
      for (const ticker of selectedVisibleTickers) next.delete(ticker.ticker);
      return next;
    });
  }

  return (
    <section className="rounded-lg border border-line bg-white p-5 shadow-panel">
      <div className="mb-4 flex flex-col gap-2 border-b border-line pb-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold tracking-normal">{copy.panels.sessionWatchlist}</h2>
          <p className="mt-1 text-sm text-slate-500">
            {formatNumber(watchlist?.record_count, locale, copy.common.na)} {copy.common.viewed} |{" "}
            {watchlistName}
          </p>
        </div>
        <ListChecks className="text-data" size={22} aria-hidden="true" />
      </div>
      <div className="mb-4 grid gap-3 rounded-md border border-line bg-slate-50 p-3 text-sm lg:grid-cols-[1fr_1fr_1fr]">
        <label className="grid gap-1">
          <span className="text-xs font-semibold uppercase tracking-normal text-slate-500">{copy.labels.market}</span>
          <select
            className="h-9 rounded-sm border border-line bg-white px-2"
            value={filters.market}
            onChange={(event) => onChangeFilters({ ...filters, market: event.target.value as WatchlistFilters["market"] })}
          >
            <option value="all">{copy.operational.unknown} / {copy.labels.market}</option>
            <option value="us">{copy.markets.us}</option>
            <option value="twse">{copy.markets.twse}</option>
            <option value="tpex">{copy.markets.tpex}</option>
            <option value="emerging">{copy.markets.emerging}</option>
          </select>
        </label>
        <label className="grid gap-1">
          <span className="text-xs font-semibold uppercase tracking-normal text-slate-500">{copy.labels.level}</span>
          <select
            className="h-9 rounded-sm border border-line bg-white px-2"
            value={filters.warning}
            onChange={(event) => onChangeFilters({ ...filters, warning: event.target.value as WatchlistFilters["warning"] })}
          >
            <option value="all">{copy.operational.unknown} / {copy.labels.level}</option>
            <option value="alert">{copy.warningLevels.alert}</option>
            <option value="watch">{copy.warningLevels.watch}</option>
            <option value="abstain">{copy.warningLevels.abstain}</option>
            <option value="no_alert">{copy.warningLevels.no_alert}</option>
          </select>
        </label>
        <label className="grid gap-1">
          <span className="text-xs font-semibold uppercase tracking-normal text-slate-500">{copy.labels.action}</span>
          <select
            className="h-9 rounded-sm border border-line bg-white px-2"
            value={sort}
            onChange={(event) => onChangeSort(event.target.value as WatchlistSort)}
          >
            <option value="ticker">{copy.labels.ticker}</option>
            <option value="market">{copy.labels.market}</option>
            <option value="warning">{copy.labels.level}</option>
            <option value="trust">{copy.labels.trustScore}</option>
            <option value="freshness">{copy.labels.freshness}</option>
            <option value="added">{copy.labels.date}</option>
          </select>
        </label>
        <label className="grid gap-1">
          <span className="text-xs font-semibold uppercase tracking-normal text-slate-500">{copy.labels.trustStatus}</span>
          <select
            className="h-9 rounded-sm border border-line bg-white px-2"
            value={filters.trust}
            onChange={(event) => onChangeFilters({ ...filters, trust: event.target.value as WatchlistFilters["trust"] })}
          >
            <option value="all">{copy.operational.unknown}</option>
            <option value="low">{copy.operational.limited}</option>
          </select>
        </label>
        <label className="grid gap-1">
          <span className="text-xs font-semibold uppercase tracking-normal text-slate-500">{copy.labels.freshness}</span>
          <select
            className="h-9 rounded-sm border border-line bg-white px-2"
            value={filters.freshness}
            onChange={(event) => onChangeFilters({ ...filters, freshness: event.target.value as WatchlistFilters["freshness"] })}
          >
            <option value="all">{copy.operational.unknown}</option>
            <option value="fresh">{copy.operational.fresh}</option>
            <option value="stale">{copy.operational.stale}</option>
            <option value="unusable">{copy.operational.unusable}</option>
          </select>
        </label>
        <label className="grid gap-1">
          <span className="text-xs font-semibold uppercase tracking-normal text-slate-500">{copy.panels.sessionWatchlist}</span>
          <select
            className="h-9 rounded-sm border border-line bg-white px-2"
            value={filters.group}
            onChange={(event) => onChangeFilters({ ...filters, group: event.target.value })}
          >
            <option value="">{copy.operational.unknown}</option>
            <option value="ungrouped">{copy.common.noAnalysis}</option>
            {grouping.groups.map((group) => <option key={group} value={group}>{group}</option>)}
          </select>
        </label>
        <div className="flex items-end gap-2 lg:col-span-3">
          <input
            className="h-9 min-w-0 flex-1 rounded-sm border border-line bg-white px-2"
            value={groupInput}
            onChange={(event) => onChangeGroupInput(event.target.value)}
            placeholder={copy.panels.sessionWatchlist}
            aria-label={copy.panels.sessionWatchlist}
            maxLength={40}
          />
          <button
            className="h-9 rounded-sm bg-ink px-3 text-xs font-semibold text-white disabled:opacity-50"
            type="button"
            disabled={!groupInput.trim()}
            onClick={onAddGroup}
          >
            +
          </button>
          {grouping.groups.map((group) => (
            <button
              key={group}
              className="h-9 rounded-sm border border-line bg-white px-2 text-xs font-semibold text-slate-600 hover:bg-red-50 hover:text-red-700"
              type="button"
              onClick={() => onRemoveGroup(group)}
              title={group}
            >
              {group} ×
            </button>
          ))}
        </div>
      </div>
      <div className="mb-4 flex flex-wrap items-center gap-2 text-xs">
        <button
          className="rounded-sm border border-line bg-white px-3 py-2 font-semibold text-slate-700 hover:bg-slate-100"
          type="button"
          onClick={toggleVisibleTickers}
        >
          {copy.common.selectAll}
        </button>
        <button
          className="rounded-sm border border-line bg-white px-3 py-2 font-semibold text-slate-700 hover:bg-slate-100"
          type="button"
          onClick={() => setSelectedTickers(new Set())}
          disabled={selectedTickers.size === 0}
        >
          {copy.common.clearSelected}
        </button>
        <button
          className="rounded-sm border border-red-200 bg-red-50 px-3 py-2 font-semibold text-red-800 hover:bg-red-100 disabled:opacity-50"
          type="button"
          onClick={() => void bulkRemove()}
          disabled={selectedVisibleTickers.length === 0}
        >
          {copy.common.bulkRemove} ({selectedVisibleTickers.length})
        </button>
      </div>
      {tickers.length === 0 ? <PanelState label={copy.states.noViewedTickers} /> : null}
      {tickers.length > 0 ? (
        <div className="overflow-x-auto">
          <table className="min-w-[620px] w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-line text-xs uppercase tracking-normal text-slate-500">
                <th className="py-3 pr-2 font-semibold">#</th>
                <th className="py-3 pr-3 font-semibold">{copy.labels.ticker}</th>
                <th className="px-3 py-3 font-semibold">{copy.labels.market}</th>
                <th className="px-3 py-3 font-semibold">{copy.panels.sessionWatchlist}</th>
                <th className="px-3 py-3 font-semibold">{copy.labels.latest}</th>
                <th className="px-3 py-3 font-semibold">{copy.labels.trustScore}</th>
                <th className="px-3 py-3 font-semibold">{copy.labels.action}</th>
              </tr>
            </thead>
            <tbody>
              {tickers.map((ticker) => (
                <WatchlistRow
                  key={`${ticker.market}-${ticker.ticker}`}
                  ticker={ticker}
                  selected={selectedTicker === ticker.ticker}
                  copy={copy}
                  onSelectTicker={onSelectTicker}
                  onRemoveTicker={onRemoveTicker}
                  group={groupForTicker(grouping, ticker.ticker)}
                  groups={grouping.groups}
                  onAssignGroup={onAssignGroup}
                  selectedForBulk={selectedTickers.has(ticker.ticker)}
                  onToggleSelected={toggleTicker}
                />
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}

function WatchlistRow({
  ticker,
  selected,
  copy,
  onSelectTicker,
  onRemoveTicker,
  group,
  groups,
  onAssignGroup,
  selectedForBulk,
  onToggleSelected
}: {
  ticker: WatchlistTicker;
  selected: boolean;
  copy: DashboardCopy;
  onSelectTicker: (ticker: string) => void;
  onRemoveTicker: (ticker: string) => void;
  group: string;
  groups: string[];
  onAssignGroup: (ticker: string, group: string) => void;
  selectedForBulk: boolean;
  onToggleSelected: (ticker: string) => void;
}) {
  return (
    <tr className={`border-b border-line last:border-0 ${selected ? "bg-sky-50" : "hover:bg-slate-50"}`}>
      <td className="py-3 pr-2">
        <input
          type="checkbox"
          checked={selectedForBulk}
          onChange={() => onToggleSelected(ticker.ticker)}
          aria-label={`${copy.common.selectAll} ${ticker.ticker}`}
        />
      </td>
      <td className="py-3 pr-3">
        <button
          className="font-semibold text-data hover:underline focus:outline-hidden focus:ring-2 focus:ring-data"
          type="button"
          onClick={() => onSelectTicker(ticker.ticker)}
        >
          {ticker.ticker}
        </button>
        <p className="mt-1 text-xs text-slate-500">{ticker.query_symbol}</p>
      </td>
      <td className="px-3 py-3 text-slate-600">
        {copy.markets[ticker.market] ?? ticker.market.toUpperCase()}
      </td>
      <td className="px-3 py-3">
        <select
          className="h-8 max-w-28 rounded-sm border border-line bg-white px-1 text-xs"
          value={group}
          onChange={(event) => onAssignGroup(ticker.ticker, event.target.value)}
          aria-label={`${copy.panels.sessionWatchlist} ${ticker.ticker}`}
        >
          <option value="">—</option>
          {groups.map((entry) => <option key={entry} value={entry}>{entry}</option>)}
        </select>
      </td>
      <td className="px-3 py-3">
        {ticker.latest_warning ? (
          <LevelBadge level={ticker.latest_warning.warning_level} copy={copy} />
        ) : (
          <span className="inline-flex min-w-[86px] items-center justify-center rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-semibold uppercase tracking-normal text-slate-600">
            {copy.common.noAnalysis}
          </span>
        )}
      </td>
      <td className="px-3 py-3">
        {ticker.latest_warning ? formatPercent(ticker.latest_warning.trust_score, copy.common.na) : copy.common.na}
      </td>
      <td className="px-3 py-3">
        <button
          className="grid h-9 w-9 place-items-center rounded-md border border-line bg-white text-slate-600 hover:bg-red-50 hover:text-red-700 focus:outline-hidden focus:ring-2 focus:ring-data"
          type="button"
          aria-label={`${copy.common.remove} ${ticker.ticker}`}
          onClick={() => onRemoveTicker(ticker.ticker)}
        >
          <Trash2 size={16} aria-hidden="true" />
        </button>
      </td>
    </tr>
  );
}

function WarningsTable({
  records,
  selectedTicker,
  onSelectTicker,
  loading,
  locale,
  copy
}: {
  records: PredictionRecord[];
  selectedTicker: string;
  onSelectTicker: (ticker: string) => void;
  loading: boolean;
  locale: Locale;
  copy: DashboardCopy;
}) {
  return (
    <section className="rounded-lg border border-line bg-white p-5 shadow-panel">
      <div className="mb-4 flex flex-col gap-2 border-b border-line pb-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold tracking-normal">{copy.panels.latestWarnings}</h2>
          <p className="mt-1 text-sm text-slate-500">
            {formatNumber(records.length, locale, copy.common.na)} {copy.common.rows}
          </p>
        </div>
        {loading ? <span className="text-sm font-medium text-data">{copy.common.loading}</span> : null}
      </div>
      <div className="overflow-x-auto">
        <table className="min-w-[760px] w-full border-collapse text-left text-sm">
          <thead>
            <tr className="border-b border-line text-xs uppercase tracking-normal text-slate-500">
              <th className="py-3 pr-3 font-semibold">{copy.labels.ticker}</th>
              <th className="px-3 py-3 font-semibold">{copy.labels.level}</th>
              <th className="px-3 py-3 font-semibold">{copy.labels.calibratedRisk}</th>
              <th className="px-3 py-3 font-semibold">{copy.labels.trustScore}</th>
              <th className="px-3 py-3 font-semibold">{copy.labels.uncertainty}</th>
              <th className="px-3 py-3 font-semibold">{copy.labels.date}</th>
            </tr>
          </thead>
          <tbody>
            {records.map((record) => (
              <tr
                key={`${record.ticker}-${record.date}`}
                className={`border-b border-line last:border-0 ${
                  selectedTicker === record.ticker ? "bg-sky-50" : "hover:bg-slate-50"
                }`}
              >
                <td className="py-3 pr-3">
                  <button
                    className="font-semibold text-data hover:underline focus:outline-hidden focus:ring-2 focus:ring-data"
                    type="button"
                    onClick={() => onSelectTicker(record.ticker)}
                  >
                    {record.ticker}
                  </button>
                </td>
                <td className="px-3 py-3">
                  <LevelBadge level={record.warning_level} copy={copy} />
                </td>
                <td className="px-3 py-3 font-medium">
                  {formatPercent(record.calibrated_risk_probability, copy.common.na)}
                </td>
                <td className="px-3 py-3">{formatPercent(record.trust_score, copy.common.na)}</td>
                <td className="px-3 py-3">{formatPercent(record.uncertainty_score, copy.common.na)}</td>
                <td className="px-3 py-3 text-slate-500">{record.date}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function LevelBadge({ level, copy }: { level: WarningLevel; copy: DashboardCopy }) {
  return (
    <span
      className={`inline-flex min-w-[86px] items-center justify-center rounded-md border px-2.5 py-1 text-xs font-semibold uppercase tracking-normal ${levelStyles[level]}`}
    >
      {copy.warningLevels[level]}
    </span>
  );
}

function ValueRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-h-[38px] min-w-0 items-center justify-between gap-4 border-b border-line pb-2 last:border-0">
      <span className="shrink-0 text-sm font-medium text-slate-500">{label}</span>
      <span className="min-w-0 max-w-[60%] break-words text-right text-sm font-semibold text-ink">{value}</span>
    </div>
  );
}

function ErrorBanner({ message }: { message: string }) {
  return (
    <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm font-medium text-red-900">
      {message}
    </div>
  );
}

function NoticeBanner({ message }: { message: string }) {
  return (
    <div className="mt-4 rounded-lg border border-sky-200 bg-sky-50 px-4 py-3 text-sm font-medium text-sky-900">
      {message}
    </div>
  );
}

function PanelState({ label }: { label: string }) {
  return (
    <div className="grid min-h-[120px] place-items-center rounded-md border border-dashed border-line bg-slate-50 text-sm font-medium text-slate-500">
      {label}
    </div>
  );
}
