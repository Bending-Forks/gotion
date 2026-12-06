package server_test

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"testing"
	"time"

	"github.com/Bending-Forks/gotion/packages/chassis/server"
)

func TestServeDrainsInFlightRequest(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	serveCtx, shutdown := context.WithCancel(ctx)
	defer shutdown()

	listener := listen(t)
	started, release, shuttingDown := make(chan struct{}), make(chan struct{}), make(chan struct{})
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		select {
		case <-release:
			w.WriteHeader(http.StatusNoContent)
		case <-r.Context().Done():
		}
	})}
	srv.RegisterOnShutdown(func() { close(shuttingDown) })
	served := make(chan error, 1)
	go func() { served <- server.Serve(serveCtx, srv, listener) }()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+listener.Addr().String(), nil)
	if err != nil {
		t.Fatal(err)
	}
	requested := make(chan error, 1)
	go func() {
		resp, err := http.DefaultClient.Do(req)
		if err == nil {
			resp.Body.Close()
			if resp.StatusCode != http.StatusNoContent {
				err = fmt.Errorf("request returned %d", resp.StatusCode)
			}
		}
		requested <- err
	}()

	waitFor(t, ctx, started, "request start")
	shutdown()
	waitFor(t, ctx, shuttingDown, "server shutdown")
	select {
	case err := <-served:
		t.Fatalf("Serve returned before the request finished: %v", err)
	default:
	}

	close(release)
	for _, done := range []<-chan error{requested, served} {
		select {
		case err := <-done:
			if err != nil {
				t.Error(err)
			}
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
}

func TestServeReturnsListenerFailure(t *testing.T) {
	t.Parallel()
	listener := listen(t)
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	if err := server.Serve(t.Context(), &http.Server{}, listener); !errors.Is(err, net.ErrClosed) {
		t.Fatalf("Serve = %v; want closed listener error", err)
	}
}

func listen(t *testing.T) net.Listener {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	return listener
}

func waitFor(t *testing.T, ctx context.Context, done <-chan struct{}, event string) {
	t.Helper()
	select {
	case <-done:
	case <-ctx.Done():
		t.Fatalf("waiting for %s: %v", event, ctx.Err())
	}
}

func TestRunStopsEverythingWhenATaskFails(t *testing.T) {
	t.Parallel()
	failure := errors.New("broker unreachable")
	stopped := make(chan struct{})
	err := server.Run(t.Context(), "127.0.0.1:0", http.NotFoundHandler(), slog.New(slog.DiscardHandler), map[string]func(context.Context) error{
		"forwarder": func(context.Context) error { return failure },
		"consumers": func(ctx context.Context) error {
			<-ctx.Done()
			close(stopped)
			return nil
		},
	})
	if !errors.Is(err, failure) || err.Error() != "forwarder: broker unreachable" {
		t.Fatalf("Run = %v; want the failure of the task, named", err)
	}
	select {
	case <-stopped:
	default:
		t.Fatal("Run returned before the other task stopped")
	}
}

func TestRunStopsWithoutErrorWhenItsContextEnds(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(t.Context())
	started := make(chan struct{})
	ran := make(chan error, 1)
	go func() {
		ran <- server.Run(ctx, "127.0.0.1:0", http.NotFoundHandler(), slog.New(slog.DiscardHandler), map[string]func(context.Context) error{
			"consumers": func(ctx context.Context) error {
				close(started)
				<-ctx.Done()
				return ctx.Err()
			},
		})
	}()
	<-started
	cancel()
	select {
	case err := <-ran:
		if err != nil {
			t.Fatalf("Run = %v; want nil", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not stop")
	}
}

func TestRunReturnsAnAddressItCannotListenOn(t *testing.T) {
	t.Parallel()
	if err := server.Run(t.Context(), "127.0.0.1:-1", http.NotFoundHandler(), slog.New(slog.DiscardHandler), nil); err == nil {
		t.Fatal("Run = nil; want the failure to listen")
	}
}

// A request still running ten seconds after the stop is cut off, and Run says so, as Serve does.
func TestRunReturnsAShutdownThatCutsOffARequest(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(t.Context())
	listener := listen(t)
	addr := listener.Addr().String()
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	started, release := make(chan struct{}), make(chan struct{})
	defer close(release)
	ran := make(chan error, 1)
	go func() {
		ran <- server.Run(ctx, addr, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
			close(started)
			<-release
		}), slog.New(slog.DiscardHandler), nil)
	}()
	go func() {
		for {
			if resp, err := http.Get("http://" + addr); err == nil {
				resp.Body.Close()
				return
			}
			select {
			case <-started:
				return
			case <-time.After(10 * time.Millisecond):
			}
		}
	}()
	<-started
	cancel()
	select {
	case err := <-ran:
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("Run = %v; want the shutdown that ran out of time", err)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("Run did not stop")
	}
}
