package app_test

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/Bending-Forks/gotion/services/membership/internal/app"
	"github.com/Bending-Forks/gotion/services/membership/internal/domain"
)

func TestMembershipCommands(t *testing.T) {
	t.Parallel()
	type ports struct {
		memberships memberships
		publisher   *publisher
		tx          *transactor
	}
	for _, tc := range []struct {
		name    string
		run     func(ctx context.Context, p ports) error
		locked  domain.WorkspaceID
		members []domain.Member
		event   any
		err     error
	}{
		{
			"An Admin changes the role of a member",
			func(ctx context.Context, p ports) error {
				return app.NewChangeMemberRole(p.memberships, p.publisher, p.tx).Handle(ctx, research, alice, bob, domain.Editor)
			},
			research, []domain.Member{{User: alice, Role: domain.Admin}, {User: bob, Role: domain.Editor}}, domain.MemberRoleChanged{Workspace: research, User: bob, Role: domain.Editor}, nil,
		},
		{
			"An Admin removes a member",
			func(ctx context.Context, p ports) error {
				return app.NewRemoveMember(p.memberships, p.publisher, p.tx).Handle(ctx, research, alice, bob)
			},
			research, []domain.Member{{User: alice, Role: domain.Admin}}, domain.MemberRemoved{Workspace: research, User: bob}, nil,
		},
		{
			"A member leaves the workspace",
			func(ctx context.Context, p ports) error {
				return app.NewLeaveWorkspace(p.memberships, p.publisher, p.tx).Handle(ctx, research, bob)
			},
			research, []domain.Member{{User: alice, Role: domain.Admin}}, domain.MemberLeft{Workspace: research, User: bob}, nil,
		},
		{
			"A refused command changes and publishes nothing",
			func(ctx context.Context, p ports) error {
				return app.NewChangeMemberRole(p.memberships, p.publisher, p.tx).Handle(ctx, research, bob, alice, domain.Viewer)
			},
			research, []domain.Member{{User: alice, Role: domain.Admin}, {User: bob, Role: domain.Viewer}}, nil, domain.ErrNotAdmin,
		},
		{
			"A workspace that does not exist answers as one the user is not a member of",
			func(ctx context.Context, p ports) error {
				return app.NewLeaveWorkspace(p.memberships, p.publisher, p.tx).Handle(ctx, unknown, bob)
			},
			unknown, []domain.Member{{User: alice, Role: domain.Admin}, {User: bob, Role: domain.Viewer}}, nil, domain.ErrNotMember,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			p := ports{twoWorkspaces(), &publisher{}, &transactor{}}

			err := tc.run(t.Context(), p)

			if !errors.Is(err, tc.err) {
				t.Fatalf("error = %v, want %v", err, tc.err)
			}
			if !slices.Equal(p.tx.locked, []domain.WorkspaceID{tc.locked}) {
				t.Errorf("locked %v, want only %s", p.tx.locked, tc.locked)
			}
			if members := p.memberships[research].Members(); !slices.Equal(members, tc.members) {
				t.Errorf("members of research = %+v, want %+v", members, tc.members)
			}
			var want []any
			if tc.event != nil {
				want = []any{tc.event}
			}
			if !slices.Equal(p.publisher.events, want) {
				t.Errorf("published %+v, want %+v", p.publisher.events, want)
			}
		})
	}
}

func TestListMembers(t *testing.T) {
	t.Parallel()
	query := app.NewListMembers(twoWorkspaces())
	for _, tc := range []struct {
		name      string
		workspace domain.WorkspaceID
		user      domain.UserID
		want      []domain.Member
		err       error
	}{
		{"A member of any role sees every member with their role", research, bob, []domain.Member{{User: alice, Role: domain.Admin}, {User: bob, Role: domain.Viewer}}, nil},
		{"A user outside the workspace sees no member", research, carol, nil, domain.ErrNotMember},
		{"A workspace that does not exist answers as one the user is not a member of", unknown, bob, nil, domain.ErrNotMember},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			members, err := query.Handle(t.Context(), tc.workspace, tc.user)
			if !errors.Is(err, tc.err) || !slices.Equal(members, tc.want) {
				t.Fatalf("Handle(%q, %q) returned (%+v, %v), want (%+v, %v)", tc.workspace, tc.user, members, err, tc.want, tc.err)
			}
		})
	}
}

// transactor runs each command at once, recording the workspace whose lock it takes.
type transactor struct {
	locked []domain.WorkspaceID
}

func (tr *transactor) InTransaction(ctx context.Context, workspace domain.WorkspaceID, fn func(ctx context.Context) error) error {
	tr.locked = append(tr.locked, workspace)
	return fn(ctx)
}

func (p *publisher) PublishMemberRoleChanged(_ context.Context, event domain.MemberRoleChanged) error {
	p.events = append(p.events, event)
	return nil
}

func (p *publisher) PublishMemberRemoved(_ context.Context, event domain.MemberRemoved) error {
	p.events = append(p.events, event)
	return nil
}

func (p *publisher) PublishMemberLeft(_ context.Context, event domain.MemberLeft) error {
	p.events = append(p.events, event)
	return nil
}
