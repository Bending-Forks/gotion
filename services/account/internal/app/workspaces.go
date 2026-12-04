package app

import (
	"context"
	"errors"
	"fmt"

	"github.com/Bending-Forks/gotion/services/account/internal/domain"
)

// ErrUnavailable is wrapped by the error of a lookup whose service did not answer: the command is refused (fail closed).
var ErrUnavailable = errors.New("a service the command asks did not answer")

// MembershipLookupService asks Membership for the role of a user in a workspace.
type MembershipLookupService interface {
	// RoleOf returns domain.ErrWorkspaceNotFound when the user is not a member of the workspace, as when it does not exist.
	RoleOf(ctx context.Context, workspace domain.WorkspaceID, user domain.UserID) (domain.Role, error)
}

// Transactor runs fn in one transaction that holds the lock of the workspace; the repository and the publisher called with the context fn receives take part in it.
type Transactor interface {
	InTransaction(ctx context.Context, workspace domain.WorkspaceID, fn func(ctx context.Context) error) error
}

type WorkspaceDeletedPublisher interface {
	PublishWorkspaceDeleted(ctx context.Context, event domain.WorkspaceDeleted) error
}

// CreateWorkspace is Create workspace by a registered user, who becomes its creator.
type CreateWorkspace struct {
	users      UserRepository
	workspaces WorkspaceRepository
	publisher  WorkspaceCreatedPublisher
	tx         Transactor
}

func NewCreateWorkspace(users UserRepository, workspaces WorkspaceRepository, publisher WorkspaceCreatedPublisher, tx Transactor) *CreateWorkspace {
	return &CreateWorkspace{users: users, workspaces: workspaces, publisher: publisher, tx: tx}
}

func (s *CreateWorkspace) Handle(ctx context.Context, creator domain.UserID, name string) (*domain.Workspace, error) {
	user, err := s.users.FindByID(ctx, creator)
	if err != nil {
		return nil, fmt.Errorf("find creator %s: %w", creator, err)
	}
	workspace, created, err := user.CreateWorkspace(domain.WorkspaceID(newID()), name)
	if err != nil {
		return nil, err
	}
	err = s.tx.InTransaction(ctx, workspace.ID(), func(ctx context.Context) error {
		if err := s.workspaces.Save(ctx, workspace); err != nil {
			return fmt.Errorf("save workspace %s: %w", workspace.ID(), err)
		}
		return s.publisher.Publish(ctx, created)
	})
	if err != nil {
		return nil, err
	}
	return workspace, nil
}

// RenameWorkspace is Rename workspace by an Admin of it.
type RenameWorkspace struct {
	workspaces WorkspaceRepository
	members    MembershipLookupService
	tx         Transactor
}

func NewRenameWorkspace(workspaces WorkspaceRepository, members MembershipLookupService, tx Transactor) *RenameWorkspace {
	return &RenameWorkspace{workspaces: workspaces, members: members, tx: tx}
}

func (s *RenameWorkspace) Handle(ctx context.Context, id domain.WorkspaceID, user domain.UserID, name string) error {
	workspaceName, err := domain.NewWorkspaceName(name)
	if err != nil {
		return err
	}
	if err := checkAdmin(ctx, s.members, id, user); err != nil {
		return err
	}
	return s.tx.InTransaction(ctx, id, func(ctx context.Context) error {
		workspace, err := s.workspaces.Find(ctx, id)
		if err != nil {
			return err
		}
		// No other context subscribes to Workspace Renamed, so Account does not publish it.
		if _, err := workspace.Rename(workspaceName); err != nil {
			return err
		}
		return s.workspaces.Save(ctx, workspace)
	})
}

// DeleteWorkspace is Delete workspace by an Admin of it; the policies of Membership and Editing remove the rest on Workspace Deleted.
type DeleteWorkspace struct {
	workspaces WorkspaceRepository
	publisher  WorkspaceDeletedPublisher
	members    MembershipLookupService
	tx         Transactor
}

func NewDeleteWorkspace(workspaces WorkspaceRepository, publisher WorkspaceDeletedPublisher, members MembershipLookupService, tx Transactor) *DeleteWorkspace {
	return &DeleteWorkspace{workspaces: workspaces, publisher: publisher, members: members, tx: tx}
}

func (s *DeleteWorkspace) Handle(ctx context.Context, id domain.WorkspaceID, user domain.UserID) error {
	if err := checkAdmin(ctx, s.members, id, user); err != nil {
		return err
	}
	return s.tx.InTransaction(ctx, id, func(ctx context.Context) error {
		workspace, err := s.workspaces.Find(ctx, id)
		if err != nil {
			return err
		}
		deleted, err := workspace.Delete()
		if err != nil {
			return err
		}
		if err := s.workspaces.Save(ctx, workspace); err != nil {
			return fmt.Errorf("save workspace %s: %w", id, err)
		}
		return s.publisher.PublishWorkspaceDeleted(ctx, deleted)
	})
}

// checkAdmin refuses a user who is not an Admin of the workspace, with domain.ErrNotAdmin. The role is held by Membership, so it is a precondition of the command, asked before the transaction so that no lock waits on Membership.
func checkAdmin(ctx context.Context, members MembershipLookupService, workspace domain.WorkspaceID, user domain.UserID) error {
	role, err := members.RoleOf(ctx, workspace, user)
	if err != nil {
		return fmt.Errorf("ask Membership for the role of %s in %s: %w", user, workspace, err)
	}
	if role != domain.Admin {
		return domain.ErrNotAdmin
	}
	return nil
}
