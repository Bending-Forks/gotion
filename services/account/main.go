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
	"github.com/Bending-Forks/gotion/packages/chassis/health"
	"github.com/Bending-Forks/gotion/packages/chassis/logging"
	"github.com/Bending-Forks/gotion/packages/chassis/metrics"
	"github.com/Bending-Forks/gotion/packages/chassis/outbox"
	"github.com/Bending-Forks/gotion/packages/chassis/postgres"
	"github.com/Bending-Forks/gotion/packages/chassis/server"
	"github.com/Bending-Forks/gotion/services/account/internal/adapters/password"
	pg "github.com/Bending-Forks/gotion/services/account/internal/adapters/postgres"
	"github.com/Bending-Forks/gotion/services/account/internal/adapters/rest"
	"github.com/Bending-Forks/gotion/services/account/internal/app"
	"github.com/Bending-Forks/gotion/services/account/internal/domain"
	"github.com/Bending-Forks/gotion/services/account/migrations"
)

func main() {
	logger := logging.New("account")
	if err := run(logger); err != nil {
		logger.Error("Account stopped", "error", err)
		os.Exit(1)
	}
	logger.Info("Account stopped")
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

	m := metrics.New()
	forwarder, err := outbox.NewForwarder(pool, brokers, logger, m.Registerer())
	if err != nil {
		return fmt.Errorf("start the outbox: %w", err)
	}
	mux := http.NewServeMux()
	health.Register(mux, pool.Ping)
	mux.Handle("GET /metrics", m.Handler())
	mux.Handle("/v1/", m.Instrument("rest", rest.NewHandler(newAPI(pool, password.Argon2id{}, logger), http.NewServeMux(), logger)))

	listener, err := net.Listen("tcp", addr)
	if err != nil {
		return fmt.Errorf("listen for HTTP: %w", err)
	}
	srv := &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
		ErrorLog:          slog.NewLogLogger(logger.Handler(), slog.LevelError),
	}

	// The Forwarder runs beside the server; the failure of either stops both.
	ctx, cancel := context.WithCancelCause(ctx)
	var wg sync.WaitGroup
	wg.Go(func() {
		if err := forwarder.Run(ctx); err != nil && ctx.Err() == nil {
			cancel(fmt.Errorf("outbox forwarder: %w", err))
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

// newAPI builds the client API on the database of pool, hashing the passwords with hasher.
// Once a user is committed, the first workspace is created in a transaction of its own; a failure there is logged with logger and leaves the user with no workspace, a state a user can always be in.
func newAPI(pool *pgxpool.Pool, hasher app.PasswordHasher, logger *slog.Logger) *rest.Server {
	users := pg.NewUsers(pool)
	workspaces := pg.NewWorkspaces(pool)
	firstWorkspace := app.NewCreateFirstWorkspace(users, workspaces, workspaces)
	return rest.NewServer(app.NewRegister(users, users, hasher), func(ctx context.Context, e domain.UserRegistered) {
		// The user is already committed, so a client that goes away does not stop its first workspace.
		ctx = context.WithoutCancel(ctx)
		err := workspaces.ApplyOnce(ctx, e, func(ctx context.Context) error { return firstWorkspace.Handle(ctx, e) })
		if err != nil {
			logger.ErrorContext(ctx, "first workspace not created", "user", e.UserID, "error", err)
		}
	})
}
