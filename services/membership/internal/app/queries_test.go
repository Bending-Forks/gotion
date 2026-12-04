package app_test

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/Bending-Forks/gotion/services/membership/internal/app"
	"github.com/Bending-Forks/gotion/services/membership/internal/domain"
)

const (
	bob     domain.UserID      = "bob"
	carol   domain.UserID      = "carol"
	archive domain.WorkspaceID = "archive"
	unknown domain.WorkspaceID = "unknown"
)

// twoWorkspaces has Alice an Admin of both, Bob a Viewer of research and an Editor of archive.
func twoWorkspaces() memberships {
	return memberships{
		research: domain.RestoreWorkspaceMembership(research, []domain.Member{{User: alice, Role: domain.Admin}, {User: bob, Role: domain.Viewer}}),
		archive:  domain.RestoreWorkspaceMembership(archive, []domain.Member{{User: alice, Role: domain.Admin}, {User: bob, Role: domain.Editor}}),
	}
}

func TestRoleOf(t *testing.T) {
	t.Parallel()
	query := app.NewRoleOf(twoWorkspaces())
	for _, tc := range []struct {
		name      string
		workspace domain.WorkspaceID
		user      domain.UserID
		want      domain.Role
		err       error
	}{
		{"A member gets the role in the workspace", research, bob, domain.Viewer, nil},
		{"A user outside the workspace is not a member", research, carol, domain.Role{}, domain.ErrNotMember},
		{"A workspace that does not exist answers as one the user is not a member of", unknown, alice, domain.Role{}, domain.ErrNotMember},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			role, err := query.Handle(t.Context(), tc.workspace, tc.user)
			if role != tc.want || !errors.Is(err, tc.err) {
				t.Fatalf("Handle(%q, %q) returned (%v, %v), want (%v, %v)", tc.workspace, tc.user, role, err, tc.want, tc.err)
			}
		})
	}
}

func TestMembersAmong(t *testing.T) {
	t.Parallel()
	query := app.NewMembersAmong(twoWorkspaces())
	for _, tc := range []struct {
		name      string
		workspace domain.WorkspaceID
		users     []domain.UserID
		want      []domain.Member
	}{
		{"Only the members among the users are answered, with their role", research, []domain.UserID{carol, bob}, []domain.Member{{User: bob, Role: domain.Viewer}}},
		{"A workspace that does not exist has no member", unknown, []domain.UserID{alice, bob}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			members, err := query.Handle(t.Context(), tc.workspace, tc.users)
			if err != nil || !slices.Equal(members, tc.want) {
				t.Fatalf("Handle(%q, %v) returned (%+v, %v), want %+v", tc.workspace, tc.users, members, err, tc.want)
			}
		})
	}
}

func TestWorkspacesOfUser(t *testing.T) {
	t.Parallel()
	query := app.NewWorkspacesOfUser(twoWorkspaces())
	for _, tc := range []struct {
		name string
		user domain.UserID
		want []app.WorkspaceRole
	}{
		{"A user gets every workspace with the role in it", bob, []app.WorkspaceRole{{Workspace: archive, Role: domain.Editor}, {Workspace: research, Role: domain.Viewer}}},
		{"A user of no workspace gets none", carol, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			workspaces, err := query.Handle(t.Context(), tc.user)
			if err != nil || !slices.Equal(workspaces, tc.want) {
				t.Fatalf("Handle(%q) returned (%+v, %v), want %+v", tc.user, workspaces, err, tc.want)
			}
		})
	}
}

// WorkspacesOf finds the workspaces of user in the order of their identities, as the repository does.
func (s memberships) WorkspacesOf(_ context.Context, user domain.UserID) ([]app.WorkspaceRole, error) {
	var found []app.WorkspaceRole
	for _, membership := range s {
		if role, err := membership.RoleOf(user); err == nil {
			found = append(found, app.WorkspaceRole{Workspace: membership.Workspace(), Role: role})
		}
	}
	slices.SortFunc(found, func(a, b app.WorkspaceRole) int { return strings.Compare(string(a.Workspace), string(b.Workspace)) })
	return found, nil
}
