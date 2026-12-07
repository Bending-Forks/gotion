package app_test

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/Bending-Forks/gotion/services/membership/internal/app"
	"github.com/Bending-Forks/gotion/services/membership/internal/domain"
)

// accounts is Account as Membership asks it: the users registered with each address, or the error of every lookup.
type accounts struct {
	users  map[string]domain.UserID
	err    error
	called bool
}

func (a *accounts) FindByEmail(_ context.Context, email string) (domain.UserID, error) {
	a.called = true
	if a.err != nil {
		return "", a.err
	}
	user, ok := a.users[email]
	if !ok {
		return "", app.ErrNotRegistered
	}
	return user, nil
}

func TestInviteMember(t *testing.T) {
	t.Parallel()
	registered := map[string]domain.UserID{"bob@example.com": bob, "carol@example.com": carol}
	for _, tc := range []struct {
		name     string
		admin    domain.UserID
		email    string
		accounts *accounts
		err      error
	}{
		{"An Admin invites a registered user by email", alice, "carol@example.com", &accounts{users: registered}, nil},
		{"An address nobody registered is refused", alice, "dave@example.com", &accounts{users: registered}, app.ErrNotRegistered},
		{"The invitation is refused when Account does not answer", alice, "carol@example.com", &accounts{err: app.ErrUnavailable}, app.ErrUnavailable},
		{"A member cannot be invited", alice, "bob@example.com", &accounts{users: registered}, domain.ErrAlreadyMember},
		{"A Viewer invites nobody", bob, "carol@example.com", &accounts{users: registered}, domain.ErrNotAdmin},
		{"A user outside the workspace invites nobody", carol, "bob@example.com", &accounts{users: registered}, domain.ErrNotMember},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			memberships, publisher := twoWorkspaces(), &publisher{}

			got, err := app.NewInviteMember(memberships, publisher, &transactor{}, tc.accounts).Handle(t.Context(), research, tc.admin, tc.email, domain.Editor)

			if !errors.Is(err, tc.err) {
				t.Fatalf("error = %v, want %v", err, tc.err)
			}
			if asked := tc.accounts.called; asked != (tc.err != domain.ErrNotAdmin && tc.err != domain.ErrNotMember) {
				t.Errorf("asked Account: %v; Account is asked only for an Admin", asked)
			}
			var want []domain.Invitation
			var events []any
			if tc.err == nil {
				want = []domain.Invitation{invitation(carol, domain.Editor, alice)}
				events = []any{domain.MemberInvited{Workspace: research, Invitee: carol, Role: domain.Editor, InvitedBy: alice}}
				if got != want[0] {
					t.Errorf("invitation = %+v, want %+v", got, want[0])
				}
			}
			if got := memberships[research].Invitations(); !slices.Equal(got, want) {
				t.Errorf("invitations = %+v, want %+v", got, want)
			}
			if !slices.Equal(publisher.events, events) {
				t.Errorf("published %+v, want %+v", publisher.events, events)
			}
		})
	}
}

func TestAnswerAnInvitation(t *testing.T) {
	t.Parallel()
	invited := func() memberships {
		m := twoWorkspaces()
		m[research] = domain.RestoreWorkspaceMembership(research, m[research].Members(), invitation(carol, domain.Viewer, alice))
		return m
	}
	for _, tc := range []struct {
		name    string
		answer  func(ctx context.Context, m memberships, p *publisher) error
		members []domain.Member
		events  []any
	}{
		{
			"The invitee who accepts joins with the role of the invitation",
			func(ctx context.Context, m memberships, p *publisher) error {
				return app.NewAcceptInvitation(m, p, &transactor{}).Handle(ctx, research, carol)
			},
			[]domain.Member{{User: alice, Role: domain.Admin}, {User: bob, Role: domain.Viewer}, {User: carol, Role: domain.Viewer}},
			[]any{domain.MemberJoined{Workspace: research, User: carol, Role: domain.Viewer}},
		},
		{
			"The invitee who declines does not join, and nothing is published",
			func(ctx context.Context, m memberships, p *publisher) error {
				return app.NewDeclineInvitation(m, &transactor{}).Handle(ctx, research, carol)
			},
			[]domain.Member{{User: alice, Role: domain.Admin}, {User: bob, Role: domain.Viewer}},
			nil,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			m, p := invited(), &publisher{}
			if err := tc.answer(t.Context(), m, p); err != nil {
				t.Fatal(err)
			}
			if got := m[research].Members(); !slices.Equal(got, tc.members) {
				t.Errorf("members = %+v, want %+v", got, tc.members)
			}
			if got := m[research].Invitations(); len(got) != 0 {
				t.Errorf("invitations = %+v, want none pending", got)
			}
			if !slices.Equal(p.events, tc.events) {
				t.Errorf("published %+v, want %+v", p.events, tc.events)
			}
		})
	}

	t.Run("An invitation to a workspace that does not exist is one the user does not have", func(t *testing.T) {
		t.Parallel()
		if err := app.NewAcceptInvitation(invited(), &publisher{}, &transactor{}).Handle(t.Context(), unknown, carol); !errors.Is(err, domain.ErrNoInvitation) {
			t.Fatalf("error = %v, want ErrNoInvitation", err)
		}
	})
}

func TestListInvitations(t *testing.T) {
	t.Parallel()
	m := twoWorkspaces()
	pending := []domain.Invitation{invitation(carol, domain.Viewer, alice)}
	m[research] = domain.RestoreWorkspaceMembership(research, m[research].Members(), pending...)
	query := app.NewListInvitations(m)
	for _, tc := range []struct {
		name      string
		workspace domain.WorkspaceID
		user      domain.UserID
		want      []domain.Invitation
		err       error
	}{
		{"A member of any role sees the pending invitations", research, bob, pending, nil},
		{"A user outside the workspace sees none, even their own", research, carol, nil, domain.ErrNotMember},
		{"A workspace that does not exist answers as one the user is not a member of", unknown, bob, nil, domain.ErrNotMember},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got, err := query.Handle(t.Context(), tc.workspace, tc.user)
			if !errors.Is(err, tc.err) || !slices.Equal(got, tc.want) {
				t.Fatalf("Handle(%q, %q) returned (%+v, %v), want (%+v, %v)", tc.workspace, tc.user, got, err, tc.want, tc.err)
			}
		})
	}
}

func invitation(invitee domain.UserID, role domain.Role, invitedBy domain.UserID) domain.Invitation {
	i, err := domain.NewInvitation(invitee, role, invitedBy)
	if err != nil {
		panic(err)
	}
	return i
}

func (p *publisher) PublishMemberInvited(_ context.Context, event domain.MemberInvited) error {
	p.events = append(p.events, event)
	return nil
}
