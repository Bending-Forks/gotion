package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/Bending-Forks/gotion/packages/chassis/event"
	"github.com/Bending-Forks/gotion/packages/chassis/outbox"
	"github.com/Bending-Forks/gotion/services/account/internal/app"
	"github.com/Bending-Forks/gotion/services/account/internal/domain"
)

// Topic is the channel of every event of Account.
const Topic = "account"

type txKey struct{}

func queries(ctx context.Context, pool *pgxpool.Pool) *Queries {
	if tx, ok := ctx.Value(txKey{}).(pgx.Tx); ok {
		return New(tx)
	}
	return New(pool)
}

// Users keeps the users; called with the context of Workspaces.ApplyOnce, it takes part in its transaction.
type Users struct {
	pool *pgxpool.Pool
}

var (
	_ app.UserRepository    = (*Users)(nil)
	_ app.EmailAvailability = (*Users)(nil)
	_ app.UserQueries       = (*Users)(nil)
)

func NewUsers(pool *pgxpool.Pool) *Users { return &Users{pool: pool} }

func (u *Users) IsAvailable(ctx context.Context, email domain.Email) (bool, error) {
	return queries(ctx, u.pool).IsEmailAvailable(ctx, email.String())
}

func (u *Users) FindByID(ctx context.Context, id domain.UserID) (*domain.User, error) {
	row, err := queries(ctx, u.pool).GetUser(ctx, string(id))
	if err != nil {
		return nil, fmt.Errorf("load user %s: %w", id, err)
	}
	email, err := domain.NewEmail(row.Email)
	if err != nil {
		return nil, fmt.Errorf("user %s: %w", id, err)
	}
	hash, err := domain.NewPasswordHash(row.PasswordHash)
	if err != nil {
		return nil, fmt.Errorf("user %s: %w", id, err)
	}
	return domain.RestoreUser(domain.UserID(row.UserID), email, hash), nil
}

func (u *Users) FindIDByEmail(ctx context.Context, email domain.Email) (domain.UserID, error) {
	id, err := queries(ctx, u.pool).FindUserIDByEmail(ctx, email.String())
	if errors.Is(err, pgx.ErrNoRows) {
		return "", domain.ErrUserNotFound
	}
	return domain.UserID(id), err
}

func (u *Users) MainWorkspaceOf(ctx context.Context, user domain.UserID) (domain.WorkspaceID, error) {
	main, err := queries(ctx, u.pool).GetMainWorkspace(ctx, string(user))
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return "", domain.ErrUserNotFound
	case err != nil || main == nil:
		return "", err
	}
	return domain.WorkspaceID(*main), nil
}

// Save inserts a new user; the unique email constraint turns the second of two concurrent registrations into domain.ErrEmailInUse.
func (u *Users) Save(ctx context.Context, user *domain.User) error {
	err := queries(ctx, u.pool).InsertUser(ctx, InsertUserParams{
		UserID:       string(user.ID()),
		Email:        user.Email().String(),
		PasswordHash: user.PasswordHash().String(),
	})
	if pgErr, ok := errors.AsType[*pgconn.PgError](err); ok && pgErr.ConstraintName == "users_email_key" {
		return domain.ErrEmailInUse
	}
	return err
}

// Workspaces keeps the workspaces and writes Workspace Created into the outbox, in the transaction of ApplyOnce.
type Workspaces struct {
	pool *pgxpool.Pool
}

var (
	_ app.WorkspaceRepository       = (*Workspaces)(nil)
	_ app.WorkspaceCreatedPublisher = (*Workspaces)(nil)
	_ app.WorkspaceNames            = (*Workspaces)(nil)
)

func NewWorkspaces(pool *pgxpool.Pool) *Workspaces { return &Workspaces{pool: pool} }

// ApplyOnce runs apply in one transaction that records registered as applied, unless an earlier one already did: then it runs nothing.
// Of two concurrent ones, the second waits on the record of the first and runs apply only if the first rolled back.
// It takes no lock of an aggregate: the workspace apply creates is new, so no other transaction writes its events.
func (w *Workspaces) ApplyOnce(ctx context.Context, registered domain.UserRegistered, apply func(ctx context.Context) error) error {
	return pgx.BeginFunc(ctx, w.pool, func(tx pgx.Tx) error {
		first, err := New(tx).MarkUserRegisteredApplied(ctx, string(registered.UserID))
		if err != nil {
			return fmt.Errorf("record User Registered of %s: %w", registered.UserID, err)
		}
		if first == 0 {
			return nil
		}
		return apply(context.WithValue(ctx, txKey{}, tx))
	})
}

func (w *Workspaces) Save(ctx context.Context, workspace *domain.Workspace) error {
	return queries(ctx, w.pool).InsertWorkspace(ctx, InsertWorkspaceParams{
		WorkspaceID: string(workspace.ID()),
		Name:        workspace.Name().String(),
	})
}

func (w *Workspaces) NamesOf(ctx context.Context, ids []domain.WorkspaceID) ([]*domain.Workspace, error) {
	keys := make([]string, len(ids))
	for i, id := range ids {
		keys[i] = string(id)
	}
	rows, err := queries(ctx, w.pool).ListWorkspaceNames(ctx, keys)
	if err != nil {
		return nil, err
	}
	workspaces := make([]*domain.Workspace, len(rows))
	for i, row := range rows {
		name, err := domain.NewWorkspaceName(row.Name)
		if err != nil {
			return nil, fmt.Errorf("workspace %s: %w", row.WorkspaceID, err)
		}
		workspaces[i] = domain.RestoreWorkspace(domain.WorkspaceID(row.WorkspaceID), name)
	}
	return workspaces, nil
}

// Publish writes Workspace Created into the outbox; it must run inside ApplyOnce.
func (w *Workspaces) Publish(ctx context.Context, e domain.WorkspaceCreated) error {
	tx, ok := ctx.Value(txKey{}).(pgx.Tx)
	if !ok {
		return errors.New("publish Workspace Created outside a transaction")
	}
	data, err := toData(WorkspaceCreatedV1{WorkspaceId: string(e.WorkspaceID), CreatorId: string(e.CreatorID)})
	if err != nil {
		return err
	}
	envelope := event.EventEnvelope{
		EventId:     uuid.NewString(),
		Type:        "WorkspaceCreated",
		Version:     1,
		AggregateId: string(e.WorkspaceID),
		OccurredAt:  time.Now().UTC(),
		Data:        data,
	}
	if err := outbox.Publish(ctx, tx, Topic, envelope); err != nil {
		return fmt.Errorf("write Workspace Created of %s into the outbox: %w", e.WorkspaceID, err)
	}
	return nil
}

// toData turns the generated body of an event into the data of the envelope.
func toData(body any) (event.EventEnvelopeData, error) {
	raw, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	var data event.EventEnvelopeData
	if err := json.Unmarshal(raw, &data); err != nil {
		return nil, err
	}
	return data, nil
}
