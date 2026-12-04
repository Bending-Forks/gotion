package domain

import (
	"errors"
	"fmt"
	"slices"
	"time"
)

// ErrWrongCredentials refuses a sign-in whose address no user registered with, or whose password is wrong: the two are not told apart.
var ErrWrongCredentials = errors.New("unknown email address or wrong password")

const (
	// MaxFailedSignIns failed sign-ins of one user within SignInWindow throttle the next attempt.
	MaxFailedSignIns = 5
	SignInWindow     = 15 * time.Minute
)

// SignInThrottledError refuses a sign-in after MaxFailedSignIns failed ones within SignInWindow; after RetryAfter fewer are left in the window.
type SignInThrottledError struct {
	RetryAfter time.Duration
}

func (e *SignInThrottledError) Error() string {
	return fmt.Sprintf("too many failed sign-ins, retry in %s", e.RetryAfter)
}

// CheckFailedSignIns refuses an attempt at now when failures, the failed sign-ins of one user, hold MaxFailedSignIns within SignInWindow before now.
func CheckFailedSignIns(failures []time.Time, now time.Time) error {
	var recent []time.Time
	for _, failed := range failures {
		if failed.After(now.Add(-SignInWindow)) {
			recent = append(recent, failed)
		}
	}
	if len(recent) < MaxFailedSignIns {
		return nil
	}
	slices.SortFunc(recent, time.Time.Compare)
	// The attempt goes through once the oldest of the last MaxFailedSignIns failures leaves the window.
	oldest := recent[len(recent)-MaxFailedSignIns]
	return &SignInThrottledError{RetryAfter: oldest.Add(SignInWindow).Sub(now)}
}
