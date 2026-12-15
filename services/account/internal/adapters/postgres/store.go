package postgres

import (
	"context"
	"errors"
	"fmt"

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
	_ app.UserRepository       = (*Users)(nil)
	_ app.EmailAvailability    = (*Users)(nil)
	_ app.UserQueries          = (*Users)(nil)
	_ app.UserTransactor       = (*Users)(nil)
	_ app.UsersByMainWorkspace = (*Users)(nil)
	_ app.UserProfiles         = (*Users)(nil)
)

func NewUsers(pool *pgxpool.Pool) *Users { return &Users{pool: pool} }

func (u *Users) IsAvailable(ctx context.Context, email domain.Email) (bool, error) {
	return queries(ctx, u.pool).IsEmailAvailable(ctx, email.String())
}

func (u *Users) FindByID(ctx context.Context, id domain.UserID) (*domain.User, error) {
	row, err := queries(ctx, u.pool).GetUser(ctx, string(id))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, domain.ErrUserNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("load user %s: %w", id, err)
	}
	return restoreUser(row)
}

// Among returns the users among ids that are stored, in the order of ids.
func (u *Users) Among(ctx context.Context, ids []domain.UserID) ([]*domain.User, error) {
	asked := make([]string, len(ids))
	for i, id := range ids {
		asked[i] = string(id)
	}
	rows, err := queries(ctx, u.pool).ListUsersAmong(ctx, asked)
	if err != nil {
		return nil, fmt.Errorf("load the users among %v: %w", ids, err)
	}
	found := make(map[domain.UserID]*domain.User, len(rows))
	for _, row := range rows {
		user, err := restoreUser(row)
		if err != nil {
			return nil, err
		}
		found[user.ID()] = user
	}
	users := make([]*domain.User, 0, len(rows))
	for _, id := range ids {
		if user, ok := found[id]; ok {
			users = append(users, user)
		}
	}
	return users, nil
}

// restoreUser checks again the values a row holds, as the domain would have refused them.
func restoreUser(row User) (*domain.User, error) {
	email, err := domain.NewEmail(row.Email)
	if err != nil {
		return nil, fmt.Errorf("user %s: %w", row.UserID, err)
	}
	hash, err := domain.NewPasswordHash(row.PasswordHash)
	if err != nil {
		return nil, fmt.Errorf("user %s: %w", row.UserID, err)
	}
	name, err := domain.NewPersonName(row.FirstName, row.LastName)
	if err != nil {
		return nil, fmt.Errorf("user %s: %w", row.UserID, err)
	}
	return domain.RestoreUser(domain.UserID(row.UserID), email, hash, name, mainWorkspace(row.MainWorkspaceID)), nil
}

// mainWorkspace turns the nullable column into the main workspace of a user, empty when unset.
func mainWorkspace(column *string) domain.WorkspaceID {
	if column == nil {
		return ""
	}
	return domain.WorkspaceID(*column)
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

// Save inserts a new user, or saves the main workspace and the name of one that exists; the unique email constraint turns the second of two concurrent registrations into domain.ErrEmailInUse.
func (u *Users) Save(ctx context.Context, user *domain.User) error {
	var main *string
	if id := string(user.MainWorkspace()); id != "" {
		main = &id
	}
	err := queries(ctx, u.pool).SaveUser(ctx, SaveUserParams{
		UserID:          string(user.ID()),
		Email:           user.Email().String(),
		PasswordHash:    user.PasswordHash().String(),
		MainWorkspaceID: main,
		FirstName:       user.Name().First(),
		LastName:        user.Name().Last(),
	})
	if pgErr, ok := errors.AsType[*pgconn.PgError](err); ok && pgErr.ConstraintName == "users_email_key" {
		return domain.ErrEmailInUse
	}
	return err
}

// WithTransaction gives ctx the transaction tx, as the router of the events opens it: the repositories called with the context returned take part in it.
func WithTransaction(ctx context.Context, tx pgx.Tx) context.Context {
	return context.WithValue(ctx, txKey{}, tx)
}

// WithUser runs fn holding the lock of the user, in the transaction of ctx when it has one, else in one of its own.
func (u *Users) WithUser(ctx context.Context, user domain.UserID, fn func(ctx context.Context) error) error {
	if tx, ok := ctx.Value(txKey{}).(pgx.Tx); ok {
		return withUserLock(ctx, tx, user, fn)
	}
	return pgx.BeginFunc(ctx, u.pool, func(tx pgx.Tx) error {
		return withUserLock(WithTransaction(ctx, tx), tx, user, fn)
	})
}

func withUserLock(ctx context.Context, tx pgx.Tx, user domain.UserID, fn func(ctx context.Context) error) error {
	if err := New(tx).LockUser(ctx, string(user)); err != nil {
		return fmt.Errorf("lock user %s: %w", user, err)
	}
	return fn(ctx)
}

func (u *Users) WithMainWorkspace(ctx context.Context, workspace domain.WorkspaceID) ([]domain.UserID, error) {
	ids, err := queries(ctx, u.pool).ListUsersWithMainWorkspace(ctx, string(workspace))
	if err != nil {
		return nil, fmt.Errorf("list the users whose main workspace is %s: %w", workspace, err)
	}
	users := make([]domain.UserID, len(ids))
	for i, id := range ids {
		users[i] = domain.UserID(id)
	}
	return users, nil
}

// Workspaces keeps the workspaces and writes their events into the outbox, in the transaction of ApplyOnce or InTransaction.
type Workspaces struct {
	pool *pgxpool.Pool
}

var (
	_ app.WorkspaceRepository       = (*Workspaces)(nil)
	_ app.WorkspaceCreatedPublisher = (*Workspaces)(nil)
	_ app.WorkspaceDeletedPublisher = (*Workspaces)(nil)
	_ app.Transactor                = (*Workspaces)(nil)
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

// InTransaction takes the lock of the workspace before fn writes anything, so the outbox sends the events of a workspace in order.
func (w *Workspaces) InTransaction(ctx context.Context, workspace domain.WorkspaceID, fn func(ctx context.Context) error) error {
	return pgx.BeginFunc(ctx, w.pool, func(tx pgx.Tx) error {
		if err := New(tx).LockWorkspace(ctx, string(workspace)); err != nil {
			return fmt.Errorf("lock workspace %s: %w", workspace, err)
		}
		return fn(context.WithValue(ctx, txKey{}, tx))
	})
}

func (w *Workspaces) Find(ctx context.Context, id domain.WorkspaceID) (*domain.Workspace, error) {
	row, err := queries(ctx, w.pool).GetWorkspace(ctx, string(id))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, domain.ErrWorkspaceNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("load workspace %s: %w", id, err)
	}
	name, err := domain.NewWorkspaceName(row.Name)
	if err != nil {
		return nil, fmt.Errorf("workspace %s: %w", id, err)
	}
	return domain.RestoreWorkspace(id, name, row.Deleted), nil
}

func (w *Workspaces) Save(ctx context.Context, workspace *domain.Workspace) error {
	return queries(ctx, w.pool).SaveWorkspace(ctx, SaveWorkspaceParams{
		WorkspaceID: string(workspace.ID()),
		Name:        workspace.Name().String(),
		Deleted:     workspace.Deleted(),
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
		workspaces[i] = domain.RestoreWorkspace(domain.WorkspaceID(row.WorkspaceID), name, false)
	}
	return workspaces, nil
}

// Publish writes Workspace Created into the outbox; it must run inside ApplyOnce or InTransaction.
func (w *Workspaces) Publish(ctx context.Context, e domain.WorkspaceCreated) error {
	return publish(ctx, "WorkspaceCreated", e.WorkspaceID, WorkspaceCreatedV1{WorkspaceId: string(e.WorkspaceID), CreatorId: string(e.CreatorID)})
}

// PublishWorkspaceDeleted writes Workspace Deleted into the outbox; it must run inside InTransaction.
func (w *Workspaces) PublishWorkspaceDeleted(ctx context.Context, e domain.WorkspaceDeleted) error {
	return publish(ctx, "WorkspaceDeleted", e.WorkspaceID, WorkspaceDeletedV1{WorkspaceId: string(e.WorkspaceID)})
}

// publish writes the event of the workspace, version 1 of its type, into the outbox, in the transaction of the context.
func publish(ctx context.Context, eventType string, workspace domain.WorkspaceID, body any) error {
	tx, ok := ctx.Value(txKey{}).(pgx.Tx)
	if !ok {
		return fmt.Errorf("publish %s outside a transaction", eventType)
	}
	envelope, err := event.NewEnvelope(eventType, string(workspace), body)
	if err != nil {
		return err
	}
	if err := outbox.Publish(ctx, tx, Topic, envelope); err != nil {
		return fmt.Errorf("write %s of %s into the outbox: %w", eventType, workspace, err)
	}
	return nil
}
