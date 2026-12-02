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
	users := pg.NewUsers(pool)
	firstWorkspace := newFirstWorkspace(pool)
	mux := http.NewServeMux()
	health.Register(mux, pool.Ping)
	mux.Handle("GET /metrics", m.Handler())
	mux.Handle("/v1/", m.Instrument("rest", rest.NewHandler(newAPI(pool, password.Argon2id{}, firstWorkspace, logger), http.NewServeMux(), logger)))

	listener, err := net.Listen("tcp", addr)
	if err != nil {
		return fmt.Errorf("listen for HTTP: %w", err)
	}
	srv := &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
		ErrorLog:          slog.NewLogLogger(logger.Handler(), slog.LevelError),
	}

	// The Forwarder and the retry of the first workspaces run beside the server; the failure of the Forwarder or of the server stops all of them.
	ctx, cancel := context.WithCancelCause(ctx)
	var wg sync.WaitGroup
	wg.Go(func() {
		if err := forwarder.Run(ctx); err != nil && ctx.Err() == nil {
			cancel(fmt.Errorf("outbox forwarder: %w", err))
		}
	})
	wg.Go(func() {
		for {
			if err := applyUnapplied(ctx, users, firstWorkspace); err != nil && ctx.Err() == nil {
				logger.ErrorContext(ctx, "first workspaces not created", "error", err)
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(retryFirstWorkspaces):
			}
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

// shortcut: fixed values, until the services are measured on the reference deployment.
const (
	// firstWorkspaceTimeout bounds each transaction of a first workspace, and the query of the retry: the one after Register outlives a client that goes away but must end before the server stops, and one stuck in the retry must not hold up the next users.
	firstWorkspaceTimeout = 5 * time.Second
	// retryFirstWorkspaces is how often a user whose first workspace failed gets it again.
	retryFirstWorkspaces = time.Minute
)

// newFirstWorkspace applies User Registered to the database of pool: it creates the first workspace of the user, unless an earlier transaction already did.
func newFirstWorkspace(pool *pgxpool.Pool) func(ctx context.Context, e domain.UserRegistered) error {
	workspaces := pg.NewWorkspaces(pool)
	policy := app.NewCreateFirstWorkspace(pg.NewUsers(pool), workspaces, workspaces)
	return func(ctx context.Context, e domain.UserRegistered) error {
		ctx, cancel := context.WithTimeout(ctx, firstWorkspaceTimeout)
		defer cancel()
		return workspaces.ApplyOnce(ctx, e, func(ctx context.Context) error { return policy.Handle(ctx, e) })
	}
}

// applyUnapplied creates the first workspace of every user who still lacks it, as after a failure right after the registration or a crash.
func applyUnapplied(ctx context.Context, users *pg.Users, firstWorkspace func(context.Context, domain.UserRegistered) error) error {
	listCtx, cancel := context.WithTimeout(ctx, firstWorkspaceTimeout)
	pending, err := users.Unapplied(listCtx)
	cancel()
	if err != nil {
		return err
	}
	var errs []error
	for _, e := range pending {
		errs = append(errs, firstWorkspace(ctx, e))
	}
	return errors.Join(errs...)
}

// newAPI builds the client API on the database of pool, hashing the passwords with hasher.
// Once a user is committed, firstWorkspace runs in a transaction of its own; a failure there is logged with logger, and applyUnapplied tries again later.
func newAPI(pool *pgxpool.Pool, hasher app.PasswordHasher, firstWorkspace func(context.Context, domain.UserRegistered) error, logger *slog.Logger) *rest.Server {
	users := pg.NewUsers(pool)
	return rest.NewServer(app.NewRegister(users, users, hasher), func(ctx context.Context, e domain.UserRegistered) {
		// The user is already committed, so a client that goes away does not stop its first workspace.
		ctx = context.WithoutCancel(ctx)
		if err := firstWorkspace(ctx, e); err != nil {
			logger.ErrorContext(ctx, "first workspace not created", "user", e.UserID, "error", err)
		}
	})
}
