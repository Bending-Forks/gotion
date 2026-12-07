package app

import (
	"context"
	"errors"

	"github.com/Bending-Forks/gotion/services/membership/internal/domain"
)

var (
	// ErrNotRegistered is the answer of Account for an email address no user registered.
	ErrNotRegistered = errors.New("no user is registered with the email address")
	// ErrUnavailable refuses a command when Account cannot answer, or answers outside its contract.
	ErrUnavailable = errors.New("account is unavailable")
)

// UserLookupService asks Account for the user registered with an email address.
type UserLookupService interface {
	// FindByEmail returns ErrNotRegistered when no user has the address, and ErrUnavailable when Account cannot tell.
	FindByEmail(ctx context.Context, email string) (domain.UserID, error)
}

// InviteMember is the command of an Admin that invites a registered user, by email, with the role they will have.
type InviteMember struct {
	memberships WorkspaceMembershipRepository
	publisher   EventPublisher
	tx          Transactor
	users       UserLookupService
}

func NewInviteMember(memberships WorkspaceMembershipRepository, publisher EventPublisher, tx Transactor, users UserLookupService) *InviteMember {
	return &InviteMember{memberships: memberships, publisher: publisher, tx: tx, users: users}
}

// Handle asks Account for the invitee before the transaction, so no lock waits on the network, and only once the caller is found to be an Admin, so no other user learns which addresses are registered. The transaction checks the role again.
func (s *InviteMember) Handle(ctx context.Context, workspace domain.WorkspaceID, admin domain.UserID, email string, role domain.Role) (domain.Invitation, error) {
	membership, err := memberOf(ctx, s.memberships, workspace, admin)
	if err != nil {
		return domain.Invitation{}, err
	}
	if r, _ := membership.RoleOf(admin); r != domain.Admin {
		return domain.Invitation{}, domain.ErrNotAdmin
	}
	invitee, err := s.users.FindByEmail(ctx, email)
	if err != nil {
		return domain.Invitation{}, err
	}
	if err := command(ctx, s.tx, s.memberships, workspace, func(m *domain.WorkspaceMembership) (domain.MemberInvited, error) {
		return m.Invite(admin, invitee, role)
	}, s.publisher.PublishMemberInvited); err != nil {
		return domain.Invitation{}, err
	}
	return domain.NewInvitation(invitee, role, admin)
}

// AcceptInvitation is the command of an invitee who joins the workspace.
type AcceptInvitation struct {
	memberships WorkspaceMembershipRepository
	publisher   EventPublisher
	tx          Transactor
}

func NewAcceptInvitation(memberships WorkspaceMembershipRepository, publisher EventPublisher, tx Transactor) *AcceptInvitation {
	return &AcceptInvitation{memberships: memberships, publisher: publisher, tx: tx}
}

func (s *AcceptInvitation) Handle(ctx context.Context, workspace domain.WorkspaceID, invitee domain.UserID) error {
	return noInvitation(command(ctx, s.tx, s.memberships, workspace, func(m *domain.WorkspaceMembership) (domain.MemberJoined, error) {
		return m.AcceptInvitation(invitee)
	}, s.publisher.PublishMemberJoined))
}

// DeclineInvitation is the command of an invitee who refuses the invitation.
type DeclineInvitation struct {
	memberships WorkspaceMembershipRepository
	tx          Transactor
}

func NewDeclineInvitation(memberships WorkspaceMembershipRepository, tx Transactor) *DeclineInvitation {
	return &DeclineInvitation{memberships: memberships, tx: tx}
}

// Handle publishes nothing: no other context reacts to Invitation Declined.
func (s *DeclineInvitation) Handle(ctx context.Context, workspace domain.WorkspaceID, invitee domain.UserID) error {
	return noInvitation(command(ctx, s.tx, s.memberships, workspace, func(m *domain.WorkspaceMembership) (domain.InvitationDeclined, error) {
		return m.DeclineInvitation(invitee)
	}, func(context.Context, domain.InvitationDeclined) error { return nil }))
}

// noInvitation answers a workspace with no membership, which command refuses as one the user is not a member of, as one the user has no invitation to.
func noInvitation(err error) error {
	if errors.Is(err, domain.ErrNotMember) {
		return domain.ErrNoInvitation
	}
	return err
}

// ListInvitations is the query of the pending invitations of a workspace, for any of its members.
type ListInvitations struct {
	memberships WorkspaceMembershipRepository
}

func NewListInvitations(memberships WorkspaceMembershipRepository) *ListInvitations {
	return &ListInvitations{memberships: memberships}
}

// Handle returns domain.ErrNotMember to a user outside the workspace, and for a workspace with no membership too, like ListMembers.
func (q *ListInvitations) Handle(ctx context.Context, workspace domain.WorkspaceID, user domain.UserID) ([]domain.Invitation, error) {
	membership, err := memberOf(ctx, q.memberships, workspace, user)
	if err != nil {
		return nil, err
	}
	return membership.Invitations(), nil
}
