package app_test

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/Bending-Forks/gotion/services/account/internal/app"
	"github.com/Bending-Forks/gotion/services/account/internal/domain"
)

func TestSignIn(t *testing.T) {
	t.Parallel()

	t.Run("Sign in with the correct password", func(t *testing.T) {
		t.Parallel()
		users, attempts, verifier := aliceRegistered(t)
		id, err := app.NewSignIn(users, attempts, verifier).Handle(t.Context(), "Alice@Example.com", "Alice's password")
		if err != nil || id != "alice" {
			t.Fatalf("got (%q, %v), want Alice signed in", id, err)
		}
		if n := len(attempts.failures("alice")); n != 0 {
			t.Errorf("%d failed sign-ins recorded, want none", n)
		}
	})

	t.Run("Refuse an incorrect password", func(t *testing.T) {
		t.Parallel()
		users, attempts, verifier := aliceRegistered(t)
		id, err := app.NewSignIn(users, attempts, verifier).Handle(t.Context(), "alice@example.com", "a wrong password")
		if !errors.Is(err, domain.ErrWrongCredentials) || id != "" {
			t.Fatalf("got (%q, %v), want the wrong credentials", id, err)
		}
		if n := len(attempts.failures("alice")); n != 1 {
			t.Errorf("%d failed sign-ins recorded, want 1", n)
		}
	})

	t.Run("an unknown email address is refused as a wrong password", func(t *testing.T) {
		t.Parallel()
		users, attempts, verifier := aliceRegistered(t)
		_, err := app.NewSignIn(users, attempts, verifier).Handle(t.Context(), "bob@example.com", "Alice's password")
		if !errors.Is(err, domain.ErrWrongCredentials) {
			t.Fatalf("got %v, want the wrong credentials", err)
		}
	})

	t.Run("a malformed email address is refused as such", func(t *testing.T) {
		t.Parallel()
		users, attempts, verifier := aliceRegistered(t)
		_, err := app.NewSignIn(users, attempts, verifier).Handle(t.Context(), "not an address", "Alice's password")
		if !errors.Is(err, domain.ErrInvalidEmail) {
			t.Fatalf("got %v, want an invalid email address", err)
		}
	})

	t.Run("a password no user can have is refused as malformed, counting no attempt", func(t *testing.T) {
		t.Parallel()
		users, attempts, verifier := aliceRegistered(t)
		for _, pw := range []string{"", "short", strings.Repeat("x", 129)} {
			if _, err := app.NewSignIn(users, attempts, verifier).Handle(t.Context(), "alice@example.com", pw); !errors.Is(err, domain.ErrInvalidPassword) {
				t.Errorf("password of %d characters: got %v, want an invalid password", len(pw), err)
			}
		}
		if len(attempts.started) != 0 {
			t.Errorf("%d attempts recorded, want none", len(attempts.started))
		}
	})

	t.Run("a client that goes away during the check of the right password leaves no failure", func(t *testing.T) {
		t.Parallel()
		users, attempts, _ := aliceRegistered(t)
		ctx, cancel := context.WithCancel(t.Context())
		leaving := &passwordVerifier{onVerify: cancel}
		if _, err := app.NewSignIn(users, attempts, leaving).Handle(ctx, "alice@example.com", "Alice's password"); err != nil {
			t.Fatal(err)
		}
		if n := len(attempts.failures("alice")); n != 0 {
			t.Errorf("%d failed sign-ins recorded, want none", n)
		}
	})

	t.Run("a password that could not be checked counts as no failure", func(t *testing.T) {
		t.Parallel()
		users, attempts, _ := aliceRegistered(t)
		stuck := &passwordVerifier{err: context.Canceled}
		if _, err := app.NewSignIn(users, attempts, stuck).Handle(t.Context(), "alice@example.com", "a wrong password"); !errors.Is(err, context.Canceled) {
			t.Fatalf("got %v, want the failure of the check", err)
		}
		if n := len(attempts.failures("alice")); n != 0 {
			t.Errorf("%d failed sign-ins recorded, want none", n)
		}
	})

	t.Run("after five failed sign-ins the sixth is throttled even with the correct password", func(t *testing.T) {
		t.Parallel()
		users, attempts, verifier := aliceRegistered(t)
		signIn := app.NewSignIn(users, attempts, verifier)
		for range domain.MaxFailedSignIns {
			if _, err := signIn.Handle(t.Context(), "alice@example.com", "a wrong password"); !errors.Is(err, domain.ErrWrongCredentials) {
				t.Fatalf("got %v, want the wrong credentials", err)
			}
		}
		checked := verifier.calls
		_, err := signIn.Handle(t.Context(), "alice@example.com", "Alice's password")
		if _, ok := errors.AsType[*domain.SignInThrottledError](err); !ok {
			t.Fatalf("got %v, want a throttle", err)
		}
		if verifier.calls != checked {
			t.Error("the throttled attempt had its password checked")
		}
	})
}

func aliceRegistered(t *testing.T) (userStore, *signInAttempts, *passwordVerifier) {
	t.Helper()
	email, err := domain.NewEmail("alice@example.com")
	if err != nil {
		t.Fatal(err)
	}
	hash, err := domain.NewPasswordHash("hash of Alice's password")
	if err != nil {
		t.Fatal(err)
	}
	return userStore{"alice": domain.RestoreUser("alice", email, hash, domain.PersonName{}, "")}, &signInAttempts{}, &passwordVerifier{}
}

func (s userStore) FindByEmail(_ context.Context, email domain.Email) (*domain.User, error) {
	for _, user := range s {
		if user.Email() == email {
			return user, nil
		}
	}
	return nil, nil
}

type passwordVerifier struct {
	calls int
	// onVerify, if set, runs during each check.
	onVerify func()
	// err, if set, ends each check without a verdict.
	err error
}

func (v *passwordVerifier) Verify(_ context.Context, hash domain.PasswordHash, password string) (bool, error) {
	v.calls++
	if v.onVerify != nil {
		v.onVerify()
	}
	if v.err != nil {
		return false, v.err
	}
	return hash.String() == "hash of "+password, nil
}

// signInAttempts keeps each attempt as a failure until it is forgotten.
type signInAttempts struct {
	started []startedSignIn
}

type startedSignIn struct {
	user      domain.UserID
	at        time.Time
	forgotten bool
}

func (a *signInAttempts) failures(user domain.UserID) []time.Time {
	var failures []time.Time
	for _, s := range a.started {
		if s.user == user && !s.forgotten {
			failures = append(failures, s.at)
		}
	}
	return failures
}

func (a *signInAttempts) Start(_ context.Context, user domain.UserID, now time.Time, check func([]time.Time) error) (int64, error) {
	if err := check(a.failures(user)); err != nil {
		return 0, err
	}
	a.started = append(a.started, startedSignIn{user: user, at: now})
	return int64(len(a.started) - 1), nil
}

func (a *signInAttempts) Forget(ctx context.Context, attempt int64) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	a.started[attempt].forgotten = true
	return nil
}
