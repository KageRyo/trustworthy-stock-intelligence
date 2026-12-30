package main

import (
	"context"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/KageRyo/trustworthy-stock-intelligence/services/api-gateway-go/internal/config"
	apihttp "github.com/KageRyo/trustworthy-stock-intelligence/services/api-gateway-go/internal/http"
	"github.com/KageRyo/trustworthy-stock-intelligence/services/api-gateway-go/internal/jobs"
	"github.com/KageRyo/trustworthy-stock-intelligence/services/api-gateway-go/internal/warnings"
	"github.com/KageRyo/trustworthy-stock-intelligence/services/api-gateway-go/internal/watchlist"
)

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	cfg := config.Load()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	store, err := warnings.NewPostgresStore(ctx, cfg.DatabaseURL)
	if err != nil {
		logger.Error("service_start_failed", "schema_version", "tsi_log.v1", "service", "api_gateway", "stage", "warnings_store", "error", err)
		os.Exit(1)
	}
	defer store.Close()
	watchlistStore, err := watchlist.NewPostgresStore(ctx, cfg.DatabaseURL)
	if err != nil {
		logger.Error("service_start_failed", "schema_version", "tsi_log.v1", "service", "api_gateway", "stage", "watchlist_store", "error", err)
		os.Exit(1)
	}
	defer watchlistStore.Close()
	predictionJobStore, err := jobs.NewPostgresStore(ctx, cfg.DatabaseURL)
	if err != nil {
		logger.Error("service_start_failed", "schema_version", "tsi_log.v1", "service", "api_gateway", "stage", "prediction_job_store", "error", err)
		os.Exit(1)
	}
	defer predictionJobStore.Close()
	handlers := apihttp.NewHandlers(store, watchlistStore)
	handlers.SetLogger(logger)
	handlers.SetProviderHealthStore(store)
	handlers.SetWarningTransitionStore(store)
	handlers.SetPredictionJobStore(predictionJobStore)
	if cfg.OnDemandAnalysisCommand != "" {
		analyzer, err := apihttp.NewCommandOnDemandAnalyzer(
			cfg.OnDemandAnalysisCommand,
			cfg.DatabaseURL,
			cfg.OnDemandAnalysisWorkdir,
			cfg.OnDemandAnalysisTimeoutDuration,
		)
		if err != nil {
			logger.Error("service_start_failed", "schema_version", "tsi_log.v1", "service", "api_gateway", "stage", "on_demand_analyzer", "error", err)
			os.Exit(1)
		}
		limited, err := apihttp.NewLimitedOnDemandAnalyzer(analyzer, cfg.OnDemandMaxConcurrency)
		if err != nil {
			logger.Error("service_start_failed", "schema_version", "tsi_log.v1", "service", "api_gateway", "stage", "on_demand_limit", "error", err)
			os.Exit(1)
		}
		handlers.SetOnDemandAnalyzer(limited)
		logger.Info(
			"on_demand_analysis_enabled",
			"schema_version", "tsi_log.v1",
			"service", "api_gateway",
			"max_concurrency", cfg.OnDemandMaxConcurrency,
		)
	}
	router := apihttp.NewRouter(
		handlers,
		apihttp.CORSConfig{AllowedOrigins: cfg.CORSAllowedOrigins},
	)
	listener, err := net.Listen("tcp", cfg.Address)
	if err != nil {
		logger.Error("service_start_failed", "schema_version", "tsi_log.v1", "service", "api_gateway", "stage", "listen", "error", err)
		os.Exit(1)
	}
	logger.Info("service_started", "schema_version", "tsi_log.v1", "service", "api_gateway", "address", cfg.Address, "dependency", "postgresql")
	if err := serve(&http.Server{
		Handler: router,
		// No ReadTimeout or WriteTimeout: both would cut off long on-demand analyses.
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       60 * time.Second,
	}, listener); err != nil {
		logger.Error("service_stopped", "schema_version", "tsi_log.v1", "service", "api_gateway", "error", err)
		os.Exit(1)
	}
	logger.Info("service_stopped", "schema_version", "tsi_log.v1", "service", "api_gateway")
}

// serve runs until the server fails or the process is asked to stop. It then lets
// running requests finish, within the 10 seconds that docker stop allows.
func serve(server *http.Server, listener net.Listener) error {
	stop, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	failed := make(chan error, 1)
	go func() { failed <- server.Serve(listener) }()
	select {
	case err := <-failed:
		return err
	case <-stop.Done():
	}
	deadline, cancelDeadline := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancelDeadline()
	return server.Shutdown(deadline)
}
