package app_test

import (
	"context"
	"slices"
	"testing"

	"github.com/Bending-Forks/gotion/services/membership/internal/app"
	"github.com/Bending-Forks/gotion/services/membership/internal/domain"
)

const (
	alice    domain.UserID      = "alice"
	research domain.WorkspaceID = "research"
)

func TestWorkspaceMembershipPolicies(t *testing.T) {
	t.Parallel()

	t.Run("A created workspace has its creator as the only member, an Admin", func(t *testing.T) {
		t.Parallel()
		memberships, publisher := memberships{}, &publisher{}

		if err := app.NewCreateWorkspaceMembership(memberships, publisher).Handle(t.Context(), research, alice); err != nil {
			t.Fatal(err)
		}

		membership := memberships[research]
		if membership == nil || !slices.Equal(membership.Members(), []domain.Member{{User: alice, Role: domain.Admin}}) {
			t.Fatalf("got membership %+v, want Alice as the only member, an Admin", membership)
		}
		want := []any{domain.MemberJoined{Workspace: research, User: alice, Role: domain.Admin}}
		if !slices.Equal(publisher.events, want) {
			t.Fatalf("published %+v, want %+v", publisher.events, want)
		}
	})

	t.Run("A deleted workspace loses its membership", func(t *testing.T) {
		t.Parallel()
		memberships, publisher := memberships{}, &publisher{}
		if err := app.NewCreateWorkspaceMembership(memberships, publisher).Handle(t.Context(), research, alice); err != nil {
			t.Fatal(err)
		}
		publisher.events = nil

		if err := app.NewDeleteWorkspaceMembership(memberships, publisher).Handle(t.Context(), research); err != nil {
			t.Fatal(err)
		}

		if len(memberships) != 0 {
			t.Fatalf("the membership of the deleted workspace is still stored: %+v", memberships)
		}
		want := []any{domain.WorkspaceMembershipDeleted{Workspace: research}}
		if !slices.Equal(publisher.events, want) {
			t.Fatalf("published %+v, want %+v", publisher.events, want)
		}
	})

	t.Run("Deleting a membership that does not exist changes nothing", func(t *testing.T) {
		t.Parallel()
		memberships, publisher := memberships{}, &publisher{}

		if err := app.NewDeleteWorkspaceMembership(memberships, publisher).Handle(t.Context(), research); err != nil {
			t.Fatal(err)
		}

		if len(memberships) != 0 || len(publisher.events) != 0 {
			t.Fatalf("got %d memberships and events %+v, want none", len(memberships), publisher.events)
		}
	})
}

type memberships map[domain.WorkspaceID]*domain.WorkspaceMembership

func (s memberships) Find(_ context.Context, workspace domain.WorkspaceID) (*domain.WorkspaceMembership, error) {
	membership, ok := s[workspace]
	if !ok {
		return nil, domain.ErrMembershipNotFound
	}
	return membership, nil
}

func (s memberships) Save(_ context.Context, membership *domain.WorkspaceMembership) error {
	s[membership.Workspace()] = membership
	return nil
}

func (s memberships) Delete(_ context.Context, workspace domain.WorkspaceID) error {
	delete(s, workspace)
	return nil
}

type publisher struct {
	events []any
}

func (p *publisher) PublishMemberJoined(_ context.Context, event domain.MemberJoined) error {
	p.events = append(p.events, event)
	return nil
}

func (p *publisher) PublishWorkspaceMembershipDeleted(_ context.Context, event domain.WorkspaceMembershipDeleted) error {
	p.events = append(p.events, event)
	return nil
}
