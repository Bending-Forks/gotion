package app

import (
	"context"

	"github.com/Bending-Forks/gotion/services/account/internal/domain"
)

// UserQueries reads the users for the queries of the other services.
type UserQueries interface {
	// FindIDByEmail returns domain.ErrUserNotFound when no user is registered with the address.
	FindIDByEmail(ctx context.Context, email domain.Email) (domain.UserID, error)
	// MainWorkspaceOf returns "" for a user who has opened no workspace, and domain.ErrUserNotFound for a user Account does not know.
	MainWorkspaceOf(ctx context.Context, user domain.UserID) (domain.WorkspaceID, error)
}

// WorkspaceNames reads the workspaces for the queries of the other services.
type WorkspaceNames interface {
	// NamesOf returns the workspaces among ids that exist and are not deleted, in the order of their identities.
	NamesOf(ctx context.Context, ids []domain.WorkspaceID) ([]*domain.Workspace, error)
}

// FindUserByEmail is the query of the user registered with an email address, for Membership.
type FindUserByEmail struct {
	users UserQueries
}

func NewFindUserByEmail(users UserQueries) *FindUserByEmail {
	return &FindUserByEmail{users: users}
}

// Handle answers an address that no user can register as one nobody has registered: domain.ErrUserNotFound.
func (q *FindUserByEmail) Handle(ctx context.Context, address string) (domain.UserID, error) {
	email, err := domain.NewEmail(address)
	if err != nil {
		return "", domain.ErrUserNotFound
	}
	return q.users.FindIDByEmail(ctx, email)
}

// WorkspaceNamesOf is the query of the names of a batch of workspaces, for the gateway.
type WorkspaceNamesOf struct {
	workspaces WorkspaceNames
}

func NewWorkspaceNamesOf(workspaces WorkspaceNames) *WorkspaceNamesOf {
	return &WorkspaceNamesOf{workspaces: workspaces}
}

func (q *WorkspaceNamesOf) Handle(ctx context.Context, ids []domain.WorkspaceID) ([]*domain.Workspace, error) {
	return q.workspaces.NamesOf(ctx, ids)
}

// MainWorkspaceOf is the query of the main workspace of a user, for the gateway.
type MainWorkspaceOf struct {
	users UserQueries
}

func NewMainWorkspaceOf(users UserQueries) *MainWorkspaceOf {
	return &MainWorkspaceOf{users: users}
}

func (q *MainWorkspaceOf) Handle(ctx context.Context, user domain.UserID) (domain.WorkspaceID, error) {
	return q.users.MainWorkspaceOf(ctx, user)
}
