package main

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"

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

	return server.Run(ctx, addr, mux, logger, map[string]func(context.Context) error{"consumers": consumers.Run})
}

// newAPI builds the client API on the database of pool.
func newAPI(pool *pgxpool.Pool) *rest.Server {
	store := pg.NewStore(pool)
	return rest.NewServer(app.NewDeliverNotifications(store), app.NewMarkAsRead(store))
}
