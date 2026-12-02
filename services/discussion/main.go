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
	"github.com/sony/gobreaker/v2"

	"github.com/Bending-Forks/gotion/packages/chassis/config"
	"github.com/Bending-Forks/gotion/packages/chassis/consumer"
	"github.com/Bending-Forks/gotion/packages/chassis/health"
	"github.com/Bending-Forks/gotion/packages/chassis/logging"
	"github.com/Bending-Forks/gotion/packages/chassis/metrics"
	"github.com/Bending-Forks/gotion/packages/chassis/outbox"
	"github.com/Bending-Forks/gotion/packages/chassis/postgres"
	"github.com/Bending-Forks/gotion/packages/chassis/queryclient"
	"github.com/Bending-Forks/gotion/packages/chassis/server"
	"github.com/Bending-Forks/gotion/services/discussion/internal/adapters/editing"
	"github.com/Bending-Forks/gotion/services/discussion/internal/adapters/kafka"
	"github.com/Bending-Forks/gotion/services/discussion/internal/adapters/membership"
	pg "github.com/Bending-Forks/gotion/services/discussion/internal/adapters/postgres"
	"github.com/Bending-Forks/gotion/services/discussion/internal/adapters/rest"
	"github.com/Bending-Forks/gotion/services/discussion/internal/app"
	"github.com/Bending-Forks/gotion/services/discussion/migrations"
)

// shortcut: one timeout for every query, until the services are measured on the reference deployment.
const queryTimeout = 2 * time.Second

func main() {
	logger := logging.New("discussion")
	if err := run(logger); err != nil {
		logger.Error("Discussion stopped", "error", err)
		os.Exit(1)
	}
	logger.Info("Discussion stopped")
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
	membershipURL, err := config.ServiceURL("membership")
	if err != nil {
		return err
	}
	editingURL, err := config.ServiceURL("editing")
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

	m := metrics.New()
	forwarder, err := outbox.NewForwarder(pool, brokers, logger, m.Registerer())
	if err != nil {
		return fmt.Errorf("start the outbox: %w", err)
	}
	consumers := consumer.NewRouter(brokers, "discussion", pool, logger)
	kafka.Register(consumers, app.NewDeleteThreads(pg.NewStore(pool)), logger)
	api, err := newAPI(pool, membershipURL, editingURL)
	if err != nil {
		return err
	}
	mux := http.NewServeMux()
	health.Register(mux, pool.Ping)
	mux.Handle("GET /metrics", m.Handler())
	mux.Handle("/v1/", m.Instrument("rest", rest.NewHandler(api, http.NewServeMux(), logger)))

	listener, err := net.Listen("tcp", addr)
	if err != nil {
		return fmt.Errorf("listen for HTTP: %w", err)
	}
	srv := &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
		ErrorLog:          slog.NewLogLogger(logger.Handler(), slog.LevelError),
	}

	// The Forwarder and the consumers run beside the server; the failure of any of them stops all.
	ctx, cancel := context.WithCancelCause(ctx)
	var wg sync.WaitGroup
	wg.Go(func() {
		if err := forwarder.Run(ctx); err != nil && ctx.Err() == nil {
			cancel(fmt.Errorf("outbox forwarder: %w", err))
		}
	})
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

// newAPI builds the client API on the database of pool, asking the Membership and the Editing at their URLs.
func newAPI(pool *pgxpool.Pool, membershipURL, editingURL string) (*rest.Server, error) {
	members, err := membership.NewLookup(membershipURL, queryclient.New(queryTimeout, gobreaker.Settings{Name: "membership"}))
	if err != nil {
		return nil, fmt.Errorf("client of Membership: %w", err)
	}
	pages, err := editing.NewLookup(editingURL, queryclient.New(queryTimeout, gobreaker.Settings{Name: "editing"}))
	if err != nil {
		return nil, fmt.Errorf("client of Editing: %w", err)
	}
	store := pg.NewStore(pool)
	return rest.NewServer(
		app.NewOpenThread(store, store, store, members, pages),
		app.NewPostComment(store, store, store, members),
		app.NewResolveThread(store, store, members),
		app.NewThreadsOfPage(store, members),
	), nil
}
