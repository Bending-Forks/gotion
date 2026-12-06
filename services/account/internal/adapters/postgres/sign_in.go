package postgres

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/Bending-Forks/gotion/services/account/internal/app"
	"github.com/Bending-Forks/gotion/services/account/internal/domain"
)

var _ app.UsersByEmail = (*Users)(nil)

func (u *Users) FindByEmail(ctx context.Context, email domain.Email) (*domain.User, error) {
	row, err := queries(ctx, u.pool).GetUserByEmail(ctx, email.String())
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("load the user by email: %w", err)
	}
	hash, err := domain.NewPasswordHash(row.PasswordHash)
	if err != nil {
		return nil, fmt.Errorf("user %s: %w", row.UserID, err)
	}
	return domain.RestoreUser(domain.UserID(row.UserID), email, hash, mainWorkspace(row.MainWorkspaceID)), nil
}

// SignInAttempts keeps the failed sign-ins in the database, so that every instance of Account counts the same ones.
type SignInAttempts struct {
	pool *pgxpool.Pool
}

var _ app.SignInAttempts = (*SignInAttempts)(nil)

func NewSignInAttempts(pool *pgxpool.Pool) *SignInAttempts { return &SignInAttempts{pool: pool} }

// Start holds a lock of the sign-ins of user, across instances, while it deletes the failures out of domain.SignInWindow, checks the rest and records the attempt.
func (a *SignInAttempts) Start(ctx context.Context, user domain.UserID, now time.Time, check func([]time.Time) error) (int64, error) {
	var attempt int64
	err := pgx.BeginFunc(ctx, a.pool, func(tx pgx.Tx) error {
		q := New(tx)
		if err := q.LockSignIns(ctx, string(user)); err != nil {
			return err
		}
		until := pgtype.Timestamptz{Time: now.Add(-domain.SignInWindow), Valid: true}
		if err := q.DeleteFailedSignInsUntil(ctx, DeleteFailedSignInsUntilParams{UserID: string(user), FailedAt: until}); err != nil {
			return err
		}
		rows, err := q.ListFailedSignIns(ctx, string(user))
		if err != nil {
			return err
		}
		failures := make([]time.Time, len(rows))
		for i, row := range rows {
			failures[i] = row.Time
		}
		if err := check(failures); err != nil {
			return err
		}
		attempt, err = q.InsertFailedSignIn(ctx, InsertFailedSignInParams{UserID: string(user), FailedAt: pgtype.Timestamptz{Time: now, Valid: true}})
		return err
	})
	return attempt, err
}

func (a *SignInAttempts) Forget(ctx context.Context, attempt int64) error {
	return New(a.pool).DeleteFailedSignIn(ctx, attempt)
}
