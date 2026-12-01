package main

import (
	"context"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/Bending-Forks/gotion/packages/chassis/config"
	"github.com/Bending-Forks/gotion/packages/chassis/health"
	"github.com/Bending-Forks/gotion/packages/chassis/logging"
	"github.com/Bending-Forks/gotion/packages/chassis/metrics"
	"github.com/Bending-Forks/gotion/packages/chassis/server"
	"github.com/Bending-Forks/gotion/packages/chassis/token"
	"github.com/Bending-Forks/gotion/services/gateway/internal/auth"
)

func main() {
	logger := logging.New("gateway")
	if err := run(logger); err != nil {
		logger.Error("the gateway stopped", "error", err)
		os.Exit(1)
	}
	logger.Info("the gateway stopped")
}

func run(logger *slog.Logger) error {
	addr, err := config.HTTPAddr()
	if err != nil {
		return err
	}
	publicKey, err := config.TokenPublicKey()
	if err != nil {
		return err
	}
	origin, err := config.PublicOrigin()
	if err != nil {
		return err
	}
	verifier, err := token.NewVerifier(publicKey)
	if err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	m := metrics.New()
	mux := http.NewServeMux()
	health.Register(mux)
	mux.Handle("GET /metrics", m.Handler())
	// The routes to the services come with the forwarding
	mux.Handle("/v1/", m.Instrument("client", auth.Require(verifier, origin, http.NotFoundHandler())))

	listener, err := net.Listen("tcp", addr)
	if err != nil {
		return fmt.Errorf("listen for HTTP: %w", err)
	}
	srv := &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
		ErrorLog:          slog.NewLogLogger(logger.Handler(), slog.LevelError),
	}
	logger.Info("HTTP server listening", "addr", listener.Addr().String())
	return server.Serve(ctx, srv, listener)
}
