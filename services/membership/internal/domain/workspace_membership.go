package domain

import (
	"errors"
	"slices"
)

type (
	WorkspaceID string
	UserID      string
)

type Role struct {
	value string
}

var (
	Admin  = Role{value: "Admin"}
	Editor = Role{value: "Editor"}
	Viewer = Role{value: "Viewer"}
)

var (
	ErrInvalidWorkspaceID = errors.New("workspace ID must not be empty")
	ErrInvalidUserID      = errors.New("user ID must not be empty")
	ErrInvalidRole        = errors.New("a role is Admin, Editor or Viewer")
	ErrMembershipNotFound = errors.New("no membership for this workspace")
	ErrNotMember          = errors.New("the user is not a member of the workspace")
)

func NewRole(name string) (Role, error) {
	for _, role := range []Role{Admin, Editor, Viewer} {
		if role.value == name {
			return role, nil
		}
	}
	return Role{}, ErrInvalidRole
}

func (r Role) String() string { return r.value }

type Member struct {
	User UserID
	Role Role
}

type MemberJoined struct {
	Workspace WorkspaceID
	User      UserID
	Role      Role
}

type WorkspaceMembershipDeleted struct {
	Workspace WorkspaceID
}

// WorkspaceMembership is who belongs to one workspace, and with which role. A user is a member at most once, with one role.
type WorkspaceMembership struct {
	workspace WorkspaceID
	members   []Member
}

// CreateWorkspaceMembership is the WorkspaceMembershipFactory: the creator is the only member, an Admin, so the workspace never lacks one.
func CreateWorkspaceMembership(workspace WorkspaceID, creator UserID) (*WorkspaceMembership, MemberJoined, error) {
	switch {
	case workspace == "":
		return nil, MemberJoined{}, ErrInvalidWorkspaceID
	case creator == "":
		return nil, MemberJoined{}, ErrInvalidUserID
	}
	membership := &WorkspaceMembership{workspace: workspace, members: []Member{{User: creator, Role: Admin}}}
	return membership, MemberJoined{Workspace: workspace, User: creator, Role: Admin}, nil
}

// RestoreWorkspaceMembership rebuilds a membership the repository has stored, raising no event.
func RestoreWorkspaceMembership(workspace WorkspaceID, members []Member) *WorkspaceMembership {
	return &WorkspaceMembership{workspace: workspace, members: slices.Clone(members)}
}

func (m *WorkspaceMembership) Workspace() WorkspaceID { return m.workspace }
func (m *WorkspaceMembership) Members() []Member      { return slices.Clone(m.members) }

// RoleOf returns the role of user, or ErrNotMember.
func (m *WorkspaceMembership) RoleOf(user UserID) (Role, error) {
	for _, member := range m.members {
		if member.User == user {
			return member.Role, nil
		}
	}
	return Role{}, ErrNotMember
}

// Delete raises the event of a membership deleted with its workspace; the repository removes it.
func (m *WorkspaceMembership) Delete() WorkspaceMembershipDeleted {
	return WorkspaceMembershipDeleted{Workspace: m.workspace}
}
