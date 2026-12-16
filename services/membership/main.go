package main

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/Bending-Forks/gotion/packages/chassis/config"
	"github.com/Bending-Forks/gotion/packages/chassis/consumer"
	"github.com/Bending-Forks/gotion/packages/chassis/health"
	"github.com/Bending-Forks/gotion/packages/chassis/logging"
	"github.com/Bending-Forks/gotion/packages/chassis/metrics"
	"github.com/Bending-Forks/gotion/packages/chassis/outbox"
	"github.com/Bending-Forks/gotion/packages/chassis/postgres"
	"github.com/Bending-Forks/gotion/packages/chassis/queryclient"
	"github.com/Bending-Forks/gotion/packages/chassis/server"
	"github.com/Bending-Forks/gotion/services/membership/internal/adapters/account"
	"github.com/Bending-Forks/gotion/services/membership/internal/adapters/kafka"
	pg "github.com/Bending-Forks/gotion/services/membership/internal/adapters/postgres"
	"github.com/Bending-Forks/gotion/services/membership/internal/adapters/rest"
	"github.com/Bending-Forks/gotion/services/membership/internal/app"
	"github.com/Bending-Forks/gotion/services/membership/migrations"
)

func main() {
	logger := logging.New("membership")
	if err := run(logger); err != nil {
		logger.Error("Membership stopped", "error", err)
		logging.Flush()
		os.Exit(1)
	}
	logger.Info("Membership stopped")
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
	accountURL, err := config.ServiceURL("account")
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
	store := pg.NewStore(pool)
	consumers := consumer.NewRouter(brokers, "membership", pool, logger)
	kafka.Register(consumers, kafka.AccountTopic, app.NewCreateWorkspaceMembership(store, store), app.NewDeleteWorkspaceMembership(store, store), logger)
	mux := http.NewServeMux()
	health.Register(mux, pool.Ping)
	mux.Handle("GET /metrics", m.Handler())
	handlers, err := newAPI(pool, accountURL)
	if err != nil {
		return err
	}
	api := rest.NewHandler(handlers, logger)
	mux.Handle("/v1/", m.Instrument("rest", api))
	mux.Handle("/internal/v1/", m.Instrument("query", api))

	return server.Run(ctx, addr, mux, logger, map[string]func(context.Context) error{"outbox forwarder": forwarder.Run, "consumers": consumers.Run})
}

// queryTimeout bounds each query to Account, retry included.
const queryTimeout = 500 * time.Millisecond

// newAPI answers the client API and the queries of the other services on the database of pool, asking the Account at accountURL for the user of an email address.
func newAPI(pool *pgxpool.Pool, accountURL string) (*rest.Server, error) {
	users, err := account.NewLookup(accountURL, queryclient.New(queryTimeout, "account"))
	if err != nil {
		return nil, fmt.Errorf("client of Account: %w", err)
	}
	store := pg.NewStore(pool)
	return rest.NewServer(app.NewRoleOf(store), app.NewMembersAmong(store), app.NewWorkspacesOfUser(store), app.NewFellowsOf(store),
		app.NewListMembers(store), app.NewChangeMemberRole(store, store, store), app.NewRemoveMember(store, store, store), app.NewLeaveWorkspace(store, store, store),
		app.NewListInvitations(store), app.NewInviteMember(store, store, store, users), app.NewAcceptInvitation(store, store, store), app.NewDeclineInvitation(store, store)), nil
}
