package domain

import (
	"errors"
	"slices"
)

type (
	WorkspaceID string
	UserID      string
)

type Role string

const (
	Admin  Role = "Admin"
	Editor Role = "Editor"
	Viewer Role = "Viewer"
)

var (
	ErrInvalidWorkspaceID = errors.New("workspace ID must not be empty")
	ErrInvalidUserID      = errors.New("user ID must not be empty")
	ErrMembershipNotFound = errors.New("no membership for this workspace")
)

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

func (m *WorkspaceMembership) Workspace() WorkspaceID { return m.workspace }
func (m *WorkspaceMembership) Members() []Member      { return slices.Clone(m.members) }

// Delete raises the event of a membership deleted with its workspace; the repository removes it.
func (m *WorkspaceMembership) Delete() WorkspaceMembershipDeleted {
	return WorkspaceMembershipDeleted{Workspace: m.workspace}
}
