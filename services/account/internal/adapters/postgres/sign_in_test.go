package postgres_test

import (
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/Bending-Forks/gotion/services/account/internal/adapters/postgres"
	"github.com/Bending-Forks/gotion/services/account/internal/domain"
)

func TestFindByEmail(t *testing.T) {
	t.Parallel()
	_, users, _, _ := registerAlice(t)
	for address, want := range map[string]domain.UserID{"alice@example.com": alice, "bob@example.com": ""} {
		email, err := domain.NewEmail(address)
		if err != nil {
			t.Fatal(err)
		}
		user, err := users.FindByEmail(t.Context(), email)
		if err != nil {
			t.Fatal(err)
		}
		if got := domain.UserID(""); user != nil {
			got = user.ID()
			if got != want || user.PasswordHash().String() != "encoded-hash" {
				t.Errorf("%s: user %s, want %q with her hash", address, got, want)
			}
		} else if want != "" {
			t.Errorf("%s: no user, want %s", address, want)
		}
	}
}

func TestFailedSignIns(t *testing.T) {
	t.Parallel()
	now := time.Now()
	check := func(at time.Time) func([]time.Time) error {
		return func(failures []time.Time) error { return domain.CheckFailedSignIns(failures, at) }
	}

	t.Run("of concurrent attempts, every instance counts only five before the throttle", func(t *testing.T) {
		t.Parallel()
		pool, _, _, _ := registerAlice(t)
		// Each attempt runs on an adapter of its own, as on another instance of Account.
		results := make([]error, 2*domain.MaxFailedSignIns)
		var wg sync.WaitGroup
		for i := range results {
			wg.Go(func() {
				_, results[i] = postgres.NewSignInAttempts(pool).Start(t.Context(), alice, now, check(now))
			})
		}
		wg.Wait()
		var started, throttled int
		for _, err := range results {
			if _, ok := errors.AsType[*domain.SignInThrottledError](err); ok {
				throttled++
			} else if err == nil {
				started++
			} else {
				t.Fatal(err)
			}
		}
		if started != domain.MaxFailedSignIns || throttled != domain.MaxFailedSignIns {
			t.Errorf("%d started and %d throttled, want %d of each", started, throttled, domain.MaxFailedSignIns)
		}
	})

	t.Run("a failure out of the window is deleted and counts no more", func(t *testing.T) {
		t.Parallel()
		pool, _, _, _ := registerAlice(t)
		attempts := postgres.NewSignInAttempts(pool)
		for range domain.MaxFailedSignIns {
			if _, err := attempts.Start(t.Context(), alice, now, check(now)); err != nil {
				t.Fatal(err)
			}
		}
		later := now.Add(domain.SignInWindow)
		if _, err := attempts.Start(t.Context(), alice, later, check(later)); err != nil {
			t.Fatalf("got %v, want the attempt through once the failures left the window", err)
		}
		if n := failedSignIns(t, pool); n != 1 {
			t.Errorf("%d failed sign-ins kept, want only the last", n)
		}
	})

	t.Run("an attempt that succeeds counts no more", func(t *testing.T) {
		t.Parallel()
		pool, _, _, _ := registerAlice(t)
		attempts := postgres.NewSignInAttempts(pool)
		attempt, err := attempts.Start(t.Context(), alice, now, check(now))
		if err != nil {
			t.Fatal(err)
		}
		if err := attempts.Succeed(t.Context(), attempt); err != nil {
			t.Fatal(err)
		}
		if n := failedSignIns(t, pool); n != 0 {
			t.Errorf("%d failed sign-ins kept, want none", n)
		}
	})
}

func failedSignIns(t *testing.T, pool *pgxpool.Pool) int {
	t.Helper()
	var n int
	if err := pool.QueryRow(t.Context(), "SELECT count(*) FROM failed_sign_ins").Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}
