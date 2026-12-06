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
	"github.com/prometheus/client_golang/prometheus"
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
	"github.com/Bending-Forks/gotion/packages/chassis/token"
	"github.com/Bending-Forks/gotion/services/account/internal/adapters/kafka"
	"github.com/Bending-Forks/gotion/services/account/internal/adapters/membership"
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
	membershipURL, err := config.ServiceURL("membership")
	if err != nil {
		return err
	}
	members, err := membership.NewLookup(membershipURL, queryclient.New(queryTimeout, gobreaker.Settings{Name: "membership"}))
	if err != nil {
		return fmt.Errorf("client of Membership: %w", err)
	}
	key, err := config.TokenPrivateKey()
	if err != nil {
		return err
	}
	signer, err := token.NewSigner(key)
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
	consumers := consumer.NewRouter(brokers, "account", pool, logger)
	kafka.Register(consumers, kafka.MembershipTopic, app.NewClearLostMainWorkspace(users, users, users), logger)
	mux := http.NewServeMux()
	health.Register(mux, pool.Ping)
	mux.Handle("GET /metrics", m.Handler())
	api := rest.NewHandler(newAPI(pool, password.Argon2id{}, newFirstWorkspace(pool), members, signer, m.Registerer(), logger), http.NewServeMux(), logger)
	mux.Handle("/v1/", m.Instrument("rest", api))
	mux.Handle("/internal/v1/", m.Instrument("query", api))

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

// shortcut: one timeout for every query, until the services are measured on the reference deployment.
const queryTimeout = 2 * time.Second

// firstWorkspaceTimeout bounds the transaction of the first workspace, which outlives a client that goes away but must end before the server stops.
// shortcut: one fixed value, until the services are measured on the reference deployment.
const firstWorkspaceTimeout = 5 * time.Second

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

// newAPI builds the client API and the queries on the database of pool, hashing the passwords with hasher, asking members for the roles and signing the sign-in tokens with signer; its metrics go to registerer.
// Once a user is committed, firstWorkspace runs in a transaction of its own. A failure there is logged with logger and leaves the user with no workspace, the empty directory from which a user creates one by hand.
func newAPI(pool *pgxpool.Pool, hasher app.PasswordHasher, firstWorkspace func(context.Context, domain.UserRegistered) error, members app.MembershipLookupService, signer *token.Signer, registerer prometheus.Registerer, logger *slog.Logger) *rest.Server {
	users, workspaces := pg.NewUsers(pool), pg.NewWorkspaces(pool)
	registered := func(ctx context.Context, e domain.UserRegistered) {
		// The user is already committed, so a client that goes away does not stop its first workspace.
		ctx = context.WithoutCancel(ctx)
		if err := firstWorkspace(ctx, e); err != nil {
			logger.ErrorContext(ctx, "first workspace not created", "user", e.UserID, "error", err)
		}
	}
	signIn := app.NewSignIn(users, pg.NewSignInAttempts(pool), password.Argon2id{})
	return rest.NewServer(
		app.NewRegister(users, users, hasher), registered, signIn,
		app.NewCreateWorkspace(users, workspaces, workspaces, workspaces),
		app.NewRenameWorkspace(workspaces, members, workspaces),
		app.NewDeleteWorkspace(workspaces, workspaces, members, workspaces),
		app.NewOpenWorkspace(users, workspaces, members, users),
		app.NewFindUserByEmail(users), app.NewWorkspaceNamesOf(workspaces), app.NewMainWorkspaceOf(users),
		signer, registerer,
	)
}
