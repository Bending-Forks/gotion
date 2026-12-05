package domain_test

import (
	"errors"
	"testing"
	"time"

	"github.com/Bending-Forks/gotion/services/account/internal/domain"
)

func TestFailedSignInsThrottleTheNextAttempt(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 4, 20, 0, 0, 0, time.UTC)
	ago := func(d time.Duration) time.Time { return now.Add(-d) }

	for _, tt := range []struct {
		name       string
		failures   []time.Time
		retryAfter time.Duration
	}{
		{"no failure lets the attempt through", nil, 0},
		{"four failures let the fifth attempt through", []time.Time{ago(4 * time.Minute), ago(3 * time.Minute), ago(2 * time.Minute), ago(time.Minute)}, 0},
		{"five failures in fifteen minutes throttle the sixth attempt until the oldest leaves the window", []time.Time{ago(10 * time.Minute), ago(4 * time.Minute), ago(3 * time.Minute), ago(2 * time.Minute), ago(time.Minute)}, 5 * time.Minute},
		{"a failure older than fifteen minutes does not count", []time.Time{ago(15 * time.Minute), ago(4 * time.Minute), ago(3 * time.Minute), ago(2 * time.Minute), ago(time.Minute)}, 0},
		{"of more than five failures the fifth most recent ends the throttle", []time.Time{ago(12 * time.Minute), ago(10 * time.Minute), ago(4 * time.Minute), ago(3 * time.Minute), ago(2 * time.Minute), ago(time.Minute)}, 5 * time.Minute},
	} {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			err := domain.CheckFailedSignIns(tt.failures, now)
			if tt.retryAfter == 0 {
				if err != nil {
					t.Fatalf("got %v, want the attempt through", err)
				}
				return
			}
			throttled, ok := errors.AsType[*domain.SignInThrottledError](err)
			if !ok || throttled.RetryAfter != tt.retryAfter {
				t.Fatalf("got %v, want a throttle for %s", err, tt.retryAfter)
			}
		})
	}
}
