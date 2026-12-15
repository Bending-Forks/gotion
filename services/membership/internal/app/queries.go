package app

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"github.com/Bending-Forks/gotion/services/membership/internal/domain"
)

// WorkspaceRole is a membership or a pending invitation with its proposed role.
type WorkspaceRole struct {
	Workspace domain.WorkspaceID
	Role      domain.Role
	Pending   bool
}

// UserWorkspaces reads the memberships from the side of a user.
type UserWorkspaces interface {
	// WorkspacesOf returns memberships and pending invitations for the user, in the order of their identities.
	WorkspacesOf(ctx context.Context, user domain.UserID) ([]WorkspaceRole, error)
}

// UserFellows reads who shares a workspace with a user.
type UserFellows interface {
	// FellowsAmong returns the other users among those asked who share a workspace with user, in the order of their identities.
	FellowsAmong(ctx context.Context, user domain.UserID, among []domain.UserID) ([]domain.UserID, error)
}

// RoleOf is the query of the role of a user in a workspace, for Account and Editing.
type RoleOf struct {
	memberships WorkspaceMembershipRepository
}

func NewRoleOf(memberships WorkspaceMembershipRepository) *RoleOf {
	return &RoleOf{memberships: memberships}
}

// Handle returns domain.ErrNotMember for a workspace with no membership too, so the answer does not tell whether the workspace exists.
func (q *RoleOf) Handle(ctx context.Context, workspace domain.WorkspaceID, user domain.UserID) (domain.Role, error) {
	membership, err := q.memberships.Find(ctx, workspace)
	if errors.Is(err, domain.ErrMembershipNotFound) {
		return domain.Role{}, domain.ErrNotMember
	}
	if err != nil {
		return domain.Role{}, fmt.Errorf("find the membership of workspace %s: %w", workspace, err)
	}
	return membership.RoleOf(user)
}

// MembersAmong is the query of which of a set of users are members of a workspace, for Discussion.
type MembersAmong struct {
	memberships WorkspaceMembershipRepository
}

func NewMembersAmong(memberships WorkspaceMembershipRepository) *MembersAmong {
	return &MembersAmong{memberships: memberships}
}

// Handle returns the members among users, with their role; a workspace with no membership has none, as one where none of them is a member.
func (q *MembersAmong) Handle(ctx context.Context, workspace domain.WorkspaceID, users []domain.UserID) ([]domain.Member, error) {
	membership, err := q.memberships.Find(ctx, workspace)
	if errors.Is(err, domain.ErrMembershipNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("find the membership of workspace %s: %w", workspace, err)
	}
	return slices.DeleteFunc(membership.Members(), func(m domain.Member) bool { return !slices.Contains(users, m.User) }), nil
}

// WorkspacesOfUser is the query of the workspaces of a user with the role in each, for the gateway.
type WorkspacesOfUser struct {
	workspaces UserWorkspaces
}

func NewWorkspacesOfUser(workspaces UserWorkspaces) *WorkspacesOfUser {
	return &WorkspacesOfUser{workspaces: workspaces}
}

func (q *WorkspacesOfUser) Handle(ctx context.Context, user domain.UserID) ([]WorkspaceRole, error) {
	return q.workspaces.WorkspacesOf(ctx, user)
}

// FellowsOf is the query of which of a set of users share a workspace with a user, for Account: both are members of it, or one is a member and the other is invited to it.
type FellowsOf struct {
	fellows UserFellows
}

func NewFellowsOf(fellows UserFellows) *FellowsOf {
	return &FellowsOf{fellows: fellows}
}

func (q *FellowsOf) Handle(ctx context.Context, user domain.UserID, among []domain.UserID) ([]domain.UserID, error) {
	return q.fellows.FellowsAmong(ctx, user, among)
}
