package app

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/Bending-Forks/gotion/services/account/internal/domain"
)

type UsersByEmail interface {
	// FindByEmail returns nil when no user is registered with email.
	FindByEmail(ctx context.Context, email domain.Email) (*domain.User, error)
}

type PasswordVerifier interface {
	Verify(ctx context.Context, hash domain.PasswordHash, password string) (bool, error)
}

// SignInAttempts keeps the failed sign-ins of each user where every instance of Account counts them.
type SignInAttempts interface {
	// Start records an attempt of user at now, counted as failed until Succeed, unless check refuses it: check gets the failed sign-ins of user, and no other attempt of user starts until it returns.
	Start(ctx context.Context, user domain.UserID, now time.Time, check func(failures []time.Time) error) (attempt int64, err error)
	Succeed(ctx context.Context, attempt int64) error
}

// succeedTimeout bounds the removal of an attempt whose password was right.
// shortcut: one fixed value, until the services are measured on the reference deployment.
const succeedTimeout = 5 * time.Second

type SignIn struct {
	users    UsersByEmail
	attempts SignInAttempts
	verifier PasswordVerifier
}

func NewSignIn(users UsersByEmail, attempts SignInAttempts, verifier PasswordVerifier) *SignIn {
	return &SignIn{users: users, attempts: attempts, verifier: verifier}
}

// Handle returns the user whose credentials these are. It changes no user; the attempt counts as failed unless the password is right.
func (s *SignIn) Handle(ctx context.Context, address, password string) (domain.UserID, error) {
	email, err := domain.NewEmail(address)
	if err != nil {
		return "", err
	}
	if err := domain.CheckPassword(password); err != nil {
		return "", err
	}
	user, err := s.users.FindByEmail(ctx, email)
	if err != nil {
		return "", fmt.Errorf("find the user by email: %w", err)
	}
	if user == nil {
		return "", domain.ErrWrongCredentials
	}
	now := time.Now()
	// The attempt counts as failed before its password is checked, so that concurrent attempts cannot all pass the check.
	attempt, err := s.attempts.Start(ctx, user.ID(), now, func(failures []time.Time) error {
		return domain.CheckFailedSignIns(failures, now)
	})
	if _, throttled := errors.AsType[*domain.SignInThrottledError](err); throttled {
		return "", err
	}
	if err != nil {
		return "", fmt.Errorf("start a sign-in of %s: %w", user.ID(), err)
	}
	ok, err := s.verifier.Verify(ctx, user.PasswordHash(), password)
	if err != nil {
		return "", fmt.Errorf("verify the password of %s: %w", user.ID(), err)
	}
	if !ok {
		return "", domain.ErrWrongCredentials
	}
	// The password is right, so a client that goes away now must not leave the attempt counted as failed; the deadline still lets the server stop.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), succeedTimeout)
	defer cancel()
	if err := s.attempts.Succeed(ctx, attempt); err != nil {
		return "", fmt.Errorf("record the sign-in of %s: %w", user.ID(), err)
	}
	return user.ID(), nil
}
