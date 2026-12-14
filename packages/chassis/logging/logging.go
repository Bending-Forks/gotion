package logging

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"slices"
	"time"

	"github.com/getsentry/sentry-go"
)

// New returns a structured logger for service that writes JSON to stdout. Given a SENTRY_DSN, which only a developer sets,
// it also reports each Error record to Sentry; with none, nothing leaves the process.
func New(service string) *slog.Logger {
	var handler slog.Handler = slog.NewJSONHandler(os.Stdout, nil)
	if os.Getenv("SENTRY_DSN") != "" {
		// The SDK reads the DSN, and SENTRY_RELEASE and SENTRY_ENVIRONMENT if set, from the environment
		if err := sentry.Init(sentry.ClientOptions{ServerName: service}); err != nil {
			slog.New(handler).Warn("Sentry is off", "service", service, "error", err)
		} else {
			handler = slog.NewMultiHandler(handler, sentryHandler{})
		}
	}
	return slog.New(handler).With("service", service)
}

// Flush waits up to two seconds for the reports still on their way to Sentry: call it before the process exits.
func Flush() {
	sentry.Flush(2 * time.Second)
}

// sentryHandler reports an Error record as an event: the error among its attributes, wrapped in its message, or the message
// alone; the other attributes go along as extra data.
type sentryHandler struct{ attrs []slog.Attr }

func (h sentryHandler) Enabled(_ context.Context, level slog.Level) bool { return level >= slog.LevelError }

func (h sentryHandler) Handle(_ context.Context, record slog.Record) error {
	var cause error
	extra := map[string]any{}
	add := func(a slog.Attr) bool {
		if err, ok := a.Value.Any().(error); ok && cause == nil {
			cause = err
		} else {
			extra[a.Key] = a.Value.String()
		}
		return true
	}
	for _, a := range h.attrs {
		add(a)
	}
	record.Attrs(add)
	sentry.WithScope(func(scope *sentry.Scope) {
		scope.SetContext("record", extra)
		if cause != nil {
			sentry.CaptureException(fmt.Errorf("%s: %w", record.Message, cause))
		} else {
			sentry.CaptureMessage(record.Message)
		}
	})
	return nil
}

func (h sentryHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	return sentryHandler{append(slices.Clip(h.attrs), attrs...)}
}

// A group only nests the names of the attributes, which the event does not need
func (h sentryHandler) WithGroup(string) slog.Handler { return h }
