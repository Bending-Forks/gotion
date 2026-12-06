package server

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"sync"
	"time"
)

// Run serves handler on addr until ctx is canceled, with each task of background running beside it under its name: the failure of the server or of a task stops all of them, and Run returns it once every task has returned, as it returns a shutdown that cut off requests still running.
func Run(ctx context.Context, addr string, handler http.Handler, logger *slog.Logger, background map[string]func(context.Context) error) error {
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		return fmt.Errorf("listen for HTTP: %w", err)
	}
	srv := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ErrorLog:          slog.NewLogLogger(logger.Handler(), slog.LevelError),
	}
	ctx, cancel := context.WithCancelCause(ctx)
	var wg sync.WaitGroup
	for name, task := range background {
		wg.Go(func() {
			if err := task(ctx); err != nil && ctx.Err() == nil {
				cancel(fmt.Errorf("%s: %w", name, err))
			}
		})
	}
	logger.Info("HTTP server listening", "addr", listener.Addr().String())
	err = Serve(ctx, srv, listener)
	cancel(err)
	wg.Wait()
	if cause := context.Cause(ctx); cause != nil && !errors.Is(cause, context.Canceled) {
		return cause
	}
	return err
}

// Serve runs srv and gives in-flight requests up to ten seconds to finish when ctx is canceled.
func Serve(ctx context.Context, srv *http.Server, listener net.Listener) error {
	ctx, stop := context.WithCancel(ctx)
	defer stop()

	shutdown := make(chan error)
	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		err := srv.Shutdown(shutdownCtx)
		cancel()
		if err != nil {
			err = errors.Join(fmt.Errorf("shutdown HTTP server: %w", err), srv.Close())
		}
		shutdown <- err
	}()

	err := srv.Serve(listener)
	stop()
	shutdownErr := <-shutdown
	if errors.Is(err, http.ErrServerClosed) {
		return shutdownErr
	}
	return errors.Join(fmt.Errorf("serve HTTP: %w", err), shutdownErr)
}
