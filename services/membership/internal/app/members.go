package app

import (
	"context"
	"errors"
	"fmt"

	"github.com/Bending-Forks/gotion/services/membership/internal/domain"
)

// ChangeMemberRole is the command of an Admin that gives a member another role.
type ChangeMemberRole struct {
	memberships WorkspaceMembershipRepository
	publisher   EventPublisher
	tx          Transactor
}

func NewChangeMemberRole(memberships WorkspaceMembershipRepository, publisher EventPublisher, tx Transactor) *ChangeMemberRole {
	return &ChangeMemberRole{memberships: memberships, publisher: publisher, tx: tx}
}

func (s *ChangeMemberRole) Handle(ctx context.Context, workspace domain.WorkspaceID, admin, member domain.UserID, role domain.Role) error {
	return command(ctx, s.tx, s.memberships, workspace, func(m *domain.WorkspaceMembership) (domain.MemberRoleChanged, error) {
		return m.ChangeRole(admin, member, role)
	}, s.publisher.PublishMemberRoleChanged)
}

// RemoveMember is the command of an Admin that takes a member out of the workspace.
type RemoveMember struct {
	memberships WorkspaceMembershipRepository
	publisher   EventPublisher
	tx          Transactor
}

func NewRemoveMember(memberships WorkspaceMembershipRepository, publisher EventPublisher, tx Transactor) *RemoveMember {
	return &RemoveMember{memberships: memberships, publisher: publisher, tx: tx}
}

func (s *RemoveMember) Handle(ctx context.Context, workspace domain.WorkspaceID, admin, member domain.UserID) error {
	return command(ctx, s.tx, s.memberships, workspace, func(m *domain.WorkspaceMembership) (domain.MemberRemoved, error) {
		return m.Remove(admin, member)
	}, s.publisher.PublishMemberRemoved)
}

// LeaveWorkspace is the command of a member who leaves the workspace.
type LeaveWorkspace struct {
	memberships WorkspaceMembershipRepository
	publisher   EventPublisher
	tx          Transactor
}

func NewLeaveWorkspace(memberships WorkspaceMembershipRepository, publisher EventPublisher, tx Transactor) *LeaveWorkspace {
	return &LeaveWorkspace{memberships: memberships, publisher: publisher, tx: tx}
}

func (s *LeaveWorkspace) Handle(ctx context.Context, workspace domain.WorkspaceID, member domain.UserID) error {
	return command(ctx, s.tx, s.memberships, workspace, func(m *domain.WorkspaceMembership) (domain.MemberLeft, error) {
		return m.Leave(member)
	}, s.publisher.PublishMemberLeft)
}

// command runs change on the membership of workspace and, if the membership accepts it, saves the membership and publishes the event, all in one transaction. A workspace with no membership is refused as one the user is not a member of.
func command[E any](ctx context.Context, tx Transactor, memberships WorkspaceMembershipRepository, workspace domain.WorkspaceID, change func(*domain.WorkspaceMembership) (E, error), publish func(context.Context, E) error) error {
	return tx.InTransaction(ctx, workspace, func(ctx context.Context) error {
		membership, err := memberships.Find(ctx, workspace)
		if errors.Is(err, domain.ErrMembershipNotFound) {
			return domain.ErrNotMember
		}
		if err != nil {
			return fmt.Errorf("find the membership of workspace %s: %w", workspace, err)
		}
		event, err := change(membership)
		if err != nil {
			return err
		}
		if err := memberships.Save(ctx, membership); err != nil {
			return fmt.Errorf("save the membership of workspace %s: %w", workspace, err)
		}
		if err := publish(ctx, event); err != nil {
			return fmt.Errorf("publish the event of workspace %s: %w", workspace, err)
		}
		return nil
	})
}

// ListMembers is the query of the members of a workspace, for any of its members.
type ListMembers struct {
	memberships WorkspaceMembershipRepository
}

func NewListMembers(memberships WorkspaceMembershipRepository) *ListMembers {
	return &ListMembers{memberships: memberships}
}

// Handle returns domain.ErrNotMember to a user outside the workspace, and for a workspace with no membership too, so the answer does not tell whether the workspace exists.
func (q *ListMembers) Handle(ctx context.Context, workspace domain.WorkspaceID, user domain.UserID) ([]domain.Member, error) {
	membership, err := memberOf(ctx, q.memberships, workspace, user)
	if err != nil {
		return nil, err
	}
	return membership.Members(), nil
}

// memberOf returns the membership of workspace if user is one of its members, and domain.ErrNotMember otherwise, for a workspace with no membership too.
func memberOf(ctx context.Context, memberships WorkspaceMembershipRepository, workspace domain.WorkspaceID, user domain.UserID) (*domain.WorkspaceMembership, error) {
	membership, err := memberships.Find(ctx, workspace)
	if errors.Is(err, domain.ErrMembershipNotFound) {
		return nil, domain.ErrNotMember
	}
	if err != nil {
		return nil, fmt.Errorf("find the membership of workspace %s: %w", workspace, err)
	}
	if _, err := membership.RoleOf(user); err != nil {
		return nil, err
	}
	return membership, nil
}
