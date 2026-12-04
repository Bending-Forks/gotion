package main

import (
	"context"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/sony/gobreaker/v2"

	"github.com/Bending-Forks/gotion/packages/chassis/config"
	"github.com/Bending-Forks/gotion/packages/chassis/health"
	"github.com/Bending-Forks/gotion/packages/chassis/logging"
	"github.com/Bending-Forks/gotion/packages/chassis/metrics"
	"github.com/Bending-Forks/gotion/packages/chassis/queryclient"
	"github.com/Bending-Forks/gotion/packages/chassis/server"
	"github.com/Bending-Forks/gotion/packages/chassis/token"
	"github.com/Bending-Forks/gotion/services/gateway/internal/auth"
	"github.com/Bending-Forks/gotion/services/gateway/internal/directory"
	"github.com/Bending-Forks/gotion/services/gateway/internal/proxy"
)

// shortcut: one timeout for every query, until the services are measured on the reference deployment.
const queryTimeout = 2 * time.Second

// shortcut: one timeout for the answer of every service, until the services are measured on the reference deployment.
const forwardTimeout = 10 * time.Second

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
	var services proxy.Services
	for name, target := range map[string]**url.URL{
		"account": &services.Account, "membership": &services.Membership,
		"editing": &services.Editing, "discussion": &services.Discussion, "notification": &services.Notification,
	} {
		raw, err := config.ServiceURL(name)
		if err != nil {
			return err
		}
		if *target, err = url.Parse(raw); err != nil {
			return err
		}
	}
	instances, err := config.InstanceURLs("editing")
	if err != nil {
		return err
	}
	for _, raw := range instances {
		instance, err := url.Parse(raw)
		if err != nil {
			return err
		}
		services.EditingInstances = append(services.EditingInstances, instance)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	m := metrics.New()
	api := proxy.New(services, forwardTimeout, logger)
	dir, err := directory.New(
		services.Membership.String(), queryclient.New(queryTimeout, gobreaker.Settings{Name: "membership"}),
		services.Account.String(), queryclient.New(queryTimeout, gobreaker.Settings{Name: "account"}),
		logger,
	)
	if err != nil {
		return err
	}
	api.Handle("GET /v1/directory", dir)
	mux := routes(verifier, origin, api, m)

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

// routes serves the probes and the metrics, and the client API behind the check of the sign-in token.
func routes(verifier *token.Verifier, origin string, api http.Handler, m *metrics.Metrics) *http.ServeMux {
	mux := http.NewServeMux()
	health.Register(mux)
	mux.Handle("GET /metrics", m.Handler())
	client := m.Instrument("client", auth.Require(verifier, origin, api))
	mux.Handle("/v1/", client)
	// Or the subtree above would redirect it
	mux.Handle("/v1", client)
	// Apart from the requests: a session lasts as long as its page stays open, and the proxy answers its upgrade on the connection itself.
	mux.Handle("/v1/pages/{pageId}/session", m.Instrument("session", auth.Require(verifier, origin, api)))
	return mux
}
