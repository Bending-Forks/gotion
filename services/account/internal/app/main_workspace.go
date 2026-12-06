package app

import (
	"context"
	"errors"
	"fmt"

	"github.com/Bending-Forks/gotion/services/account/internal/domain"
)

// UserTransactor runs fn holding the lock of the user, in the transaction of ctx when it has one, as the router of the events gives it, else in one of its own; the repositories called with the context fn receives take part in it.
type UserTransactor interface {
	WithUser(ctx context.Context, user domain.UserID, fn func(ctx context.Context) error) error
}

// UsersByMainWorkspace finds the users by their main workspace.
type UsersByMainWorkspace interface {
	// WithMainWorkspace returns the users whose main workspace is workspace, in the order of their identities.
	WithMainWorkspace(ctx context.Context, workspace domain.WorkspaceID) ([]domain.UserID, error)
}

// OpenWorkspace is Open workspace by a member of it, which becomes the main workspace of the user.
type OpenWorkspace struct {
	users      UserRepository
	workspaces WorkspaceRepository
	members    MembershipLookupService
	tx         UserTransactor
}

func NewOpenWorkspace(users UserRepository, workspaces WorkspaceRepository, members MembershipLookupService, tx UserTransactor) *OpenWorkspace {
	return &OpenWorkspace{users: users, workspaces: workspaces, members: members, tx: tx}
}

// Handle asks Membership whether the user is a member before the transaction, so that no lock waits on Membership; any role may open the workspace.
func (s *OpenWorkspace) Handle(ctx context.Context, id domain.WorkspaceID, user domain.UserID) error {
	if _, err := s.members.RoleOf(ctx, id, user); err != nil {
		return fmt.Errorf("ask Membership for the role of %s in %s: %w", user, id, err)
	}
	return s.tx.WithUser(ctx, user, func(ctx context.Context) error {
		workspace, err := s.workspaces.Find(ctx, id)
		if err != nil {
			return err
		}
		u, err := s.users.FindByID(ctx, user)
		if err != nil {
			return fmt.Errorf("find user %s: %w", user, err)
		}
		// No other context subscribes to Main Workspace Changed, so Account does not publish it.
		if _, err := u.OpenWorkspace(workspace); err != nil {
			return err
		}
		return s.users.Save(ctx, u)
	})
}

// ClearLostMainWorkspace is the policy that clears the main workspace of a user who has lost it, on Member Removed, Member Left and Workspace Membership Deleted of Membership.
type ClearLostMainWorkspace struct {
	users  UserRepository
	byMain UsersByMainWorkspace
	tx     UserTransactor
}

func NewClearLostMainWorkspace(users UserRepository, byMain UsersByMainWorkspace, tx UserTransactor) *ClearLostMainWorkspace {
	return &ClearLostMainWorkspace{users: users, byMain: byMain, tx: tx}
}

// MemberLost applies Member Removed and Member Left: the user lost the workspace. A user Account does not know has no main workspace to clear.
func (p *ClearLostMainWorkspace) MemberLost(ctx context.Context, workspace domain.WorkspaceID, user domain.UserID) error {
	return p.tx.WithUser(ctx, user, func(ctx context.Context) error {
		u, err := p.users.FindByID(ctx, user)
		if errors.Is(err, domain.ErrUserNotFound) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("find user %s: %w", user, err)
		}
		// No other context subscribes to Main Workspace Changed, so Account does not publish it.
		if _, cleared := u.LoseWorkspace(workspace); !cleared {
			return nil
		}
		return p.users.Save(ctx, u)
	})
}

// MembershipDeleted applies Workspace Membership Deleted: every member lost the workspace, and those whose main workspace it is lose it as MemberLost says.
func (p *ClearLostMainWorkspace) MembershipDeleted(ctx context.Context, workspace domain.WorkspaceID) error {
	users, err := p.byMain.WithMainWorkspace(ctx, workspace)
	if err != nil {
		return err
	}
	for _, user := range users {
		if err := p.MemberLost(ctx, workspace, user); err != nil {
			return err
		}
	}
	return nil
}
