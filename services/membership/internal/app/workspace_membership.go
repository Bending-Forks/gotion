package app

import (
	"context"
	"errors"
	"fmt"

	"github.com/Bending-Forks/gotion/services/membership/internal/domain"
)

type WorkspaceMembershipRepository interface {
	// Find returns domain.ErrMembershipNotFound when the workspace has no membership.
	Find(ctx context.Context, workspace domain.WorkspaceID) (*domain.WorkspaceMembership, error)
	Save(ctx context.Context, membership *domain.WorkspaceMembership) error
	Delete(ctx context.Context, workspace domain.WorkspaceID) error
}

type EventPublisher interface {
	PublishMemberJoined(ctx context.Context, event domain.MemberJoined) error
	PublishMemberInvited(ctx context.Context, event domain.MemberInvited) error
	PublishMemberRoleChanged(ctx context.Context, event domain.MemberRoleChanged) error
	PublishMemberRemoved(ctx context.Context, event domain.MemberRemoved) error
	PublishMemberLeft(ctx context.Context, event domain.MemberLeft) error
	PublishWorkspaceMembershipDeleted(ctx context.Context, event domain.WorkspaceMembershipDeleted) error
}

// Transactor runs fn in one transaction that holds the lock of the membership of workspace; the repository and the publisher called with the context fn receives take part in it.
type Transactor interface {
	InTransaction(ctx context.Context, workspace domain.WorkspaceID, fn func(ctx context.Context) error) error
}

// CreateWorkspaceMembership is the policy run on Workspace Created.
type CreateWorkspaceMembership struct {
	memberships WorkspaceMembershipRepository
	publisher   EventPublisher
}

func NewCreateWorkspaceMembership(memberships WorkspaceMembershipRepository, publisher EventPublisher) *CreateWorkspaceMembership {
	return &CreateWorkspaceMembership{memberships: memberships, publisher: publisher}
}

// Handle runs in the caller's transaction, shared by the repository and the publisher; the caller deduplicates a redelivered event in it.
func (p *CreateWorkspaceMembership) Handle(ctx context.Context, workspace domain.WorkspaceID, creator domain.UserID) error {
	membership, joined, err := domain.CreateWorkspaceMembership(workspace, creator)
	if err != nil {
		return err
	}
	if err := p.memberships.Save(ctx, membership); err != nil {
		return fmt.Errorf("save the membership of workspace %s: %w", workspace, err)
	}
	if err := p.publisher.PublishMemberJoined(ctx, joined); err != nil {
		return fmt.Errorf("publish Member Joined: %w", err)
	}
	return nil
}

// DeleteWorkspaceMembership is the policy run on Workspace Deleted.
type DeleteWorkspaceMembership struct {
	memberships WorkspaceMembershipRepository
	publisher   EventPublisher
}

func NewDeleteWorkspaceMembership(memberships WorkspaceMembershipRepository, publisher EventPublisher) *DeleteWorkspaceMembership {
	return &DeleteWorkspaceMembership{memberships: memberships, publisher: publisher}
}

// Handle runs in the caller's transaction, like CreateWorkspaceMembership.Handle. A workspace with no membership is left as it is.
func (p *DeleteWorkspaceMembership) Handle(ctx context.Context, workspace domain.WorkspaceID) error {
	membership, err := p.memberships.Find(ctx, workspace)
	if errors.Is(err, domain.ErrMembershipNotFound) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("find the membership of workspace %s: %w", workspace, err)
	}
	deleted := membership.Delete()
	if err := p.memberships.Delete(ctx, workspace); err != nil {
		return fmt.Errorf("delete the membership of workspace %s: %w", workspace, err)
	}
	if err := p.publisher.PublishWorkspaceMembershipDeleted(ctx, deleted); err != nil {
		return fmt.Errorf("publish Workspace Membership Deleted: %w", err)
	}
	return nil
}
