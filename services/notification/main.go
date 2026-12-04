package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/Bending-Forks/gotion/packages/chassis/config"
	"github.com/Bending-Forks/gotion/packages/chassis/consumer"
	"github.com/Bending-Forks/gotion/packages/chassis/health"
	"github.com/Bending-Forks/gotion/packages/chassis/logging"
	"github.com/Bending-Forks/gotion/packages/chassis/metrics"
	"github.com/Bending-Forks/gotion/packages/chassis/postgres"
	"github.com/Bending-Forks/gotion/packages/chassis/server"
	"github.com/Bending-Forks/gotion/services/notification/internal/adapters/kafka"
	pg "github.com/Bending-Forks/gotion/services/notification/internal/adapters/postgres"
	"github.com/Bending-Forks/gotion/services/notification/internal/adapters/rest"
	"github.com/Bending-Forks/gotion/services/notification/internal/app"
	"github.com/Bending-Forks/gotion/services/notification/migrations"
)

func main() {
	logger := logging.New("notification")
	if err := run(logger); err != nil {
		logger.Error("Notification stopped", "error", err)
		os.Exit(1)
	}
	logger.Info("Notification stopped")
}

func run(logger *slog.Logger) error {
	addr, err := config.HTTPAddr()
	if err != nil {
		return err
	}
	databaseURL, err := config.DatabaseURL()
	if err != nil {
		return err
	}
	brokers, err := config.KafkaBrokers()
	if err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	pool, err := postgres.Open(ctx, databaseURL, migrations.FS)
	if err != nil {
		return fmt.Errorf("open the database: %w", err)
	}
	defer pool.Close()

	consumers := consumer.NewRouter(brokers, "notification", pool, logger)
	kafka.Register(consumers, kafka.MembershipTopic, kafka.DiscussionTopic, logger)
	m := metrics.New()
	mux := http.NewServeMux()
	health.Register(mux, pool.Ping)
	mux.Handle("GET /metrics", m.Handler())
	mux.Handle("/v1/", m.Instrument("rest", rest.NewHandler(newAPI(pool), http.NewServeMux(), logger)))

	listener, err := net.Listen("tcp", addr)
	if err != nil {
		return fmt.Errorf("listen for HTTP: %w", err)
	}
	srv := &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
		ErrorLog:          slog.NewLogLogger(logger.Handler(), slog.LevelError),
	}

	// The consumers run beside the server; the failure of either stops both.
	ctx, cancel := context.WithCancelCause(ctx)
	var wg sync.WaitGroup
	wg.Go(func() {
		if err := consumers.Run(ctx); err != nil && ctx.Err() == nil {
			cancel(fmt.Errorf("consumers: %w", err))
		}
	})
	logger.Info("HTTP server listening", "addr", listener.Addr().String())
	err = server.Serve(ctx, srv, listener)
	cancel(err)
	wg.Wait()
	if cause := context.Cause(ctx); cause != nil && !errors.Is(cause, context.Canceled) {
		return cause
	}
	return nil
}

// newAPI builds the client API on the database of pool.
func newAPI(pool *pgxpool.Pool) *rest.Server {
	store := pg.NewStore(pool)
	return rest.NewServer(app.NewDeliverNotifications(store), app.NewMarkAsRead(store))
}
