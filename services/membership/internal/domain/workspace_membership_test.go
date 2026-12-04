package domain_test

import (
	"errors"
	"slices"
	"testing"

	"github.com/Bending-Forks/gotion/services/membership/internal/domain"
)

func TestCreateWorkspaceMembershipRejectsMissingIdentities(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name      string
		workspace domain.WorkspaceID
		creator   domain.UserID
		want      error
	}{
		{"A membership belongs to a workspace", "", "alice", domain.ErrInvalidWorkspaceID},
		{"A membership starts with its creator", "research", "", domain.ErrInvalidUserID},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			membership, joined, err := domain.CreateWorkspaceMembership(tc.workspace, tc.creator)
			if !errors.Is(err, tc.want) || membership != nil || joined != (domain.MemberJoined{}) {
				t.Fatalf("CreateWorkspaceMembership(%q, %q) returned (%v, %+v, %v), want %v", tc.workspace, tc.creator, membership, joined, err, tc.want)
			}
		})
	}
}

func TestNewRole(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name  string
		value string
		want  domain.Role
		err   error
	}{
		{"Admin is a role", "Admin", domain.Admin, nil},
		{"Editor is a role", "Editor", domain.Editor, nil},
		{"Viewer is a role", "Viewer", domain.Viewer, nil},
		{"Any other name is no role", "Owner", domain.Role{}, domain.ErrInvalidRole},
		{"A role is named with its case", "admin", domain.Role{}, domain.ErrInvalidRole},
		{"An empty name is no role", "", domain.Role{}, domain.ErrInvalidRole},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			role, err := domain.NewRole(tc.value)
			if role != tc.want || !errors.Is(err, tc.err) {
				t.Fatalf("NewRole(%q) returned (%v, %v), want (%v, %v)", tc.value, role, err, tc.want, tc.err)
			}
		})
	}
}

func TestRestoreWorkspaceMembershipKeepsItsMembers(t *testing.T) {
	t.Parallel()
	members := []domain.Member{{User: "alice", Role: domain.Admin}, {User: "bob", Role: domain.Viewer}}
	membership := domain.RestoreWorkspaceMembership("research", members)
	members[0].Role = domain.Viewer
	if got := membership.Members(); membership.Workspace() != "research" || !slices.Equal(got, []domain.Member{{User: "alice", Role: domain.Admin}, {User: "bob", Role: domain.Viewer}}) {
		t.Fatalf("restored %s with %+v, want research with Alice an Admin and Bob a Viewer", membership.Workspace(), got)
	}
}

func TestRoleOf(t *testing.T) {
	t.Parallel()
	membership := domain.RestoreWorkspaceMembership("research", []domain.Member{{User: "alice", Role: domain.Admin}, {User: "bob", Role: domain.Viewer}})
	for _, tc := range []struct {
		name string
		user domain.UserID
		want domain.Role
		err  error
	}{
		{"A member has the role of the membership", "bob", domain.Viewer, nil},
		{"A user outside the membership is not a member", "carol", domain.Role{}, domain.ErrNotMember},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			role, err := membership.RoleOf(tc.user)
			if role != tc.want || !errors.Is(err, tc.err) {
				t.Fatalf("RoleOf(%q) returned (%v, %v), want (%v, %v)", tc.user, role, err, tc.want, tc.err)
			}
		})
	}
}
