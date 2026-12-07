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
	ErrNotAdmin           = errors.New("only an Admin invites, changes roles and removes members")
	ErrLastAdmin          = errors.New("the workspace must keep at least one Admin")
	ErrAlreadyMember      = errors.New("the user is already a member of the workspace")
	ErrAlreadyInvited     = errors.New("the user already has a pending invitation to the workspace")
	ErrNoInvitation       = errors.New("the user has no pending invitation to the workspace")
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

// Invitation is pending until its invitee accepts or declines it; a user has at most one per workspace.
type Invitation struct {
	invitee   UserID
	role      Role
	invitedBy UserID
}

// NewInvitation is the invitation of invitee, who will have role, sent by invitedBy.
func NewInvitation(invitee UserID, role Role, invitedBy UserID) (Invitation, error) {
	switch {
	case invitee == "", invitedBy == "":
		return Invitation{}, ErrInvalidUserID
	case role == (Role{}):
		return Invitation{}, ErrInvalidRole
	}
	return Invitation{invitee: invitee, role: role, invitedBy: invitedBy}, nil
}

func (i Invitation) Invitee() UserID   { return i.invitee }
func (i Invitation) Role() Role        { return i.role }
func (i Invitation) InvitedBy() UserID { return i.invitedBy }

type MemberInvited struct {
	Workspace WorkspaceID
	Invitee   UserID
	Role      Role
	InvitedBy UserID
}

type InvitationDeclined struct {
	Workspace WorkspaceID
	Invitee   UserID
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

// WorkspaceMembership is who belongs to one workspace, with which role, and who is invited to it. A user is a member at most once, with one role.
type WorkspaceMembership struct {
	workspace   WorkspaceID
	members     []Member
	invitations []Invitation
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

// RestoreWorkspaceMembership rebuilds a membership the repository has stored, with its pending invitations, raising no event.
func RestoreWorkspaceMembership(workspace WorkspaceID, members []Member, invitations ...Invitation) *WorkspaceMembership {
	return &WorkspaceMembership{workspace: workspace, members: slices.Clone(members), invitations: slices.Clone(invitations)}
}

func (m *WorkspaceMembership) Workspace() WorkspaceID    { return m.workspace }
func (m *WorkspaceMembership) Members() []Member         { return slices.Clone(m.members) }
func (m *WorkspaceMembership) Invitations() []Invitation { return slices.Clone(m.invitations) }

// RoleOf returns the role of user, or ErrNotMember.
func (m *WorkspaceMembership) RoleOf(user UserID) (Role, error) {
	for _, member := range m.members {
		if member.User == user {
			return member.Role, nil
		}
	}
	return Role{}, ErrNotMember
}

// Invite invites a registered user with the role they will have on accepting. Only an Admin invites, and the invitee is neither a member nor already invited.
func (m *WorkspaceMembership) Invite(admin, invitee UserID, role Role) (MemberInvited, error) {
	invitation, err := NewInvitation(invitee, role, admin)
	if err != nil {
		return MemberInvited{}, err
	}
	if err := m.isAdmin(admin); err != nil {
		return MemberInvited{}, err
	}
	if m.index(invitee) >= 0 {
		return MemberInvited{}, ErrAlreadyMember
	}
	if m.invitation(invitee) >= 0 {
		return MemberInvited{}, ErrAlreadyInvited
	}
	m.invitations = append(m.invitations, invitation)
	return MemberInvited{Workspace: m.workspace, Invitee: invitee, Role: role, InvitedBy: admin}, nil
}

// AcceptInvitation makes the invitee a member with the role of their invitation, which ends.
func (m *WorkspaceMembership) AcceptInvitation(invitee UserID) (MemberJoined, error) {
	i := m.invitation(invitee)
	if i < 0 {
		return MemberJoined{}, ErrNoInvitation
	}
	role := m.invitations[i].role
	m.invitations = slices.Delete(m.invitations, i, i+1)
	m.members = append(m.members, Member{User: invitee, Role: role})
	return MemberJoined{Workspace: m.workspace, User: invitee, Role: role}, nil
}

// DeclineInvitation ends the invitation of the invitee, who does not become a member.
func (m *WorkspaceMembership) DeclineInvitation(invitee UserID) (InvitationDeclined, error) {
	i := m.invitation(invitee)
	if i < 0 {
		return InvitationDeclined{}, ErrNoInvitation
	}
	m.invitations = slices.Delete(m.invitations, i, i+1)
	return InvitationDeclined{Workspace: m.workspace, Invitee: invitee}, nil
}

func (m *WorkspaceMembership) invitation(invitee UserID) int {
	return slices.IndexFunc(m.invitations, func(i Invitation) bool { return i.invitee == invitee })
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
	if err := m.isAdmin(admin); err != nil {
		return 0, err
	}
	i := m.index(member)
	if i < 0 {
		return 0, ErrNotMember
	}
	return i, nil
}

// isAdmin returns ErrNotMember or ErrNotAdmin unless user is an Admin of the membership.
func (m *WorkspaceMembership) isAdmin(user UserID) error {
	role, err := m.RoleOf(user)
	if err != nil {
		return err
	}
	if role != Admin {
		return ErrNotAdmin
	}
	return nil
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
