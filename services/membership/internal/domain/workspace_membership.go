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
	ErrNotAdmin           = errors.New("only an Admin changes roles and removes members")
	ErrLastAdmin          = errors.New("the workspace must keep at least one Admin")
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

type MemberRoleChanged struct {
	Workspace WorkspaceID
	User      UserID
	Role      Role
}

type MemberRemoved struct {
	Workspace WorkspaceID
	User      UserID
}

type MemberLeft struct {
	Workspace WorkspaceID
	User      UserID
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

// ChangeRole gives member a new role. Only an Admin changes roles, and the only Admin cannot step down.
func (m *WorkspaceMembership) ChangeRole(admin, member UserID, role Role) (MemberRoleChanged, error) {
	if role == (Role{}) {
		return MemberRoleChanged{}, ErrInvalidRole
	}
	i, err := m.administered(admin, member)
	if err != nil {
		return MemberRoleChanged{}, err
	}
	if role != Admin && m.lastAdmin(i) {
		return MemberRoleChanged{}, ErrLastAdmin
	}
	m.members[i].Role = role
	return MemberRoleChanged{Workspace: m.workspace, User: member, Role: role}, nil
}

// Remove takes member out of the membership, even if it is the only workspace of member. Only an Admin removes, and the only Admin cannot be removed.
func (m *WorkspaceMembership) Remove(admin, member UserID) (MemberRemoved, error) {
	i, err := m.administered(admin, member)
	if err != nil {
		return MemberRemoved{}, err
	}
	if m.lastAdmin(i) {
		return MemberRemoved{}, ErrLastAdmin
	}
	m.members = slices.Delete(m.members, i, i+1)
	return MemberRemoved{Workspace: m.workspace, User: member}, nil
}

// Leave takes member out of the membership at their own request, even if it is their only workspace; the only Admin cannot leave.
func (m *WorkspaceMembership) Leave(member UserID) (MemberLeft, error) {
	i := m.index(member)
	if i < 0 {
		return MemberLeft{}, ErrNotMember
	}
	if m.lastAdmin(i) {
		return MemberLeft{}, ErrLastAdmin
	}
	m.members = slices.Delete(m.members, i, i+1)
	return MemberLeft{Workspace: m.workspace, User: member}, nil
}

// administered returns the index of member once admin is found to be an Admin of the membership.
func (m *WorkspaceMembership) administered(admin, member UserID) (int, error) {
	role, err := m.RoleOf(admin)
	if err != nil {
		return 0, err
	}
	if role != Admin {
		return 0, ErrNotAdmin
	}
	i := m.index(member)
	if i < 0 {
		return 0, ErrNotMember
	}
	return i, nil
}

func (m *WorkspaceMembership) index(user UserID) int {
	return slices.IndexFunc(m.members, func(member Member) bool { return member.User == user })
}

// lastAdmin tells whether the member at i is the only Admin.
func (m *WorkspaceMembership) lastAdmin(i int) bool {
	return m.members[i].Role == Admin && !slices.ContainsFunc(m.members, func(other Member) bool { return other.Role == Admin && other.User != m.members[i].User })
}

// Delete raises the event of a membership deleted with its workspace; the repository removes it.
func (m *WorkspaceMembership) Delete() WorkspaceMembershipDeleted {
	return WorkspaceMembershipDeleted{Workspace: m.workspace}
}
