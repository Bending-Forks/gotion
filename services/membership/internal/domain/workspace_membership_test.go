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

// team has Alice as its only Admin, Bob a Viewer and Carol an Editor; dave is a second Admin when a case needs one.
var (
	team      = []domain.Member{{User: "alice", Role: domain.Admin}, {User: "bob", Role: domain.Viewer}, {User: "carol", Role: domain.Editor}}
	twoAdmins = []domain.Member{{User: "alice", Role: domain.Admin}, {User: "bob", Role: domain.Viewer}, {User: "dave", Role: domain.Admin}}
)

// checkCommand checks a command of the membership: on success its event and the members it leaves, on a refusal the error and the members unchanged.
func checkCommand[E comparable](t *testing.T, membership *domain.WorkspaceMembership, before []domain.Member, got E, err error, want E, wantErr error, after []domain.Member) {
	t.Helper()
	if wantErr != nil {
		var none E
		if !errors.Is(err, wantErr) || got != none {
			t.Fatalf("returned (%+v, %v), want %v", got, err, wantErr)
		}
		after = before
	} else if err != nil || got != want {
		t.Fatalf("returned (%+v, %v), want %+v", got, err, want)
	}
	if members := membership.Members(); !slices.Equal(members, after) {
		t.Fatalf("members = %+v, want %+v", members, after)
	}
}

func TestChangeRole(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name          string
		members       []domain.Member
		admin, member domain.UserID
		role          domain.Role
		after         []domain.Member
		err           error
	}{
		{"An Admin changes the role of a member", team, "alice", "bob", domain.Editor, []domain.Member{{User: "alice", Role: domain.Admin}, {User: "bob", Role: domain.Editor}, {User: "carol", Role: domain.Editor}}, nil},
		{"An Admin makes another member an Admin", team, "alice", "carol", domain.Admin, []domain.Member{{User: "alice", Role: domain.Admin}, {User: "bob", Role: domain.Viewer}, {User: "carol", Role: domain.Admin}}, nil},
		{"An Admin steps down while another Admin remains", twoAdmins, "alice", "alice", domain.Viewer, []domain.Member{{User: "alice", Role: domain.Viewer}, {User: "bob", Role: domain.Viewer}, {User: "dave", Role: domain.Admin}}, nil},
		{"The only Admin cannot become an Editor", team, "alice", "alice", domain.Editor, nil, domain.ErrLastAdmin},
		{"The only Admin cannot become a Viewer", team, "alice", "alice", domain.Viewer, nil, domain.ErrLastAdmin},
		{"An Editor changes no role", team, "carol", "bob", domain.Editor, nil, domain.ErrNotAdmin},
		{"A Viewer changes no role", team, "bob", "bob", domain.Editor, nil, domain.ErrNotAdmin},
		{"A user outside the membership changes no role", team, "erin", "bob", domain.Editor, nil, domain.ErrNotMember},
		{"A user outside the membership has no role to change", team, "alice", "erin", domain.Editor, nil, domain.ErrNotMember},
		{"A role is Admin, Editor or Viewer", team, "alice", "bob", domain.Role{}, nil, domain.ErrInvalidRole},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			membership := domain.RestoreWorkspaceMembership("research", tc.members)
			changed, err := membership.ChangeRole(tc.admin, tc.member, tc.role)
			checkCommand(t, membership, tc.members, changed, err, domain.MemberRoleChanged{Workspace: "research", User: tc.member, Role: tc.role}, tc.err, tc.after)
		})
	}
}

func TestRemove(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name          string
		members       []domain.Member
		admin, member domain.UserID
		after         []domain.Member
		err           error
	}{
		{"An Admin removes a member", team, "alice", "carol", []domain.Member{{User: "alice", Role: domain.Admin}, {User: "bob", Role: domain.Viewer}}, nil},
		{"An Admin removes another Admin", twoAdmins, "alice", "dave", []domain.Member{{User: "alice", Role: domain.Admin}, {User: "bob", Role: domain.Viewer}}, nil},
		{"An Admin removes herself while another Admin remains", twoAdmins, "alice", "alice", []domain.Member{{User: "bob", Role: domain.Viewer}, {User: "dave", Role: domain.Admin}}, nil},
		{"The only Admin cannot remove herself", team, "alice", "alice", nil, domain.ErrLastAdmin},
		{"An Editor removes nobody", team, "carol", "bob", nil, domain.ErrNotAdmin},
		{"A Viewer removes nobody", team, "bob", "carol", nil, domain.ErrNotAdmin},
		{"A user outside the membership removes nobody", team, "erin", "bob", nil, domain.ErrNotMember},
		{"A user outside the membership cannot be removed", team, "alice", "erin", nil, domain.ErrNotMember},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			membership := domain.RestoreWorkspaceMembership("research", tc.members)
			removed, err := membership.Remove(tc.admin, tc.member)
			checkCommand(t, membership, tc.members, removed, err, domain.MemberRemoved{Workspace: "research", User: tc.member}, tc.err, tc.after)
		})
	}
}

func TestLeave(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name    string
		members []domain.Member
		member  domain.UserID
		after   []domain.Member
		err     error
	}{
		{"A Viewer leaves and the Admin remains", team, "bob", []domain.Member{{User: "alice", Role: domain.Admin}, {User: "carol", Role: domain.Editor}}, nil},
		{"An Admin leaves while another Admin remains", twoAdmins, "dave", []domain.Member{{User: "alice", Role: domain.Admin}, {User: "bob", Role: domain.Viewer}}, nil},
		{"The only Admin cannot leave", team, "alice", nil, domain.ErrLastAdmin},
		{"The only member, an Admin, cannot leave", []domain.Member{{User: "alice", Role: domain.Admin}}, "alice", nil, domain.ErrLastAdmin},
		{"A user outside the membership cannot leave it", team, "erin", nil, domain.ErrNotMember},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			membership := domain.RestoreWorkspaceMembership("research", tc.members)
			left, err := membership.Leave(tc.member)
			checkCommand(t, membership, tc.members, left, err, domain.MemberLeft{Workspace: "research", User: tc.member}, tc.err, tc.after)
		})
	}
}

// checkInvitations checks the invitations a command leaves pending.
func checkInvitations(t *testing.T, membership *domain.WorkspaceMembership, want []domain.Invitation) {
	t.Helper()
	if got := membership.Invitations(); !slices.Equal(got, want) {
		t.Fatalf("invitations = %+v, want %+v", got, want)
	}
}

// pending is the invitation of erin as an Editor, sent by Alice.
var pending = []domain.Invitation{invitation("erin", domain.Editor, "alice")}

func invitation(invitee domain.UserID, role domain.Role, invitedBy domain.UserID) domain.Invitation {
	i, err := domain.NewInvitation(invitee, role, invitedBy)
	if err != nil {
		panic(err)
	}
	return i
}

func TestNewInvitation(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name               string
		invitee, invitedBy domain.UserID
		role               domain.Role
		err                error
	}{
		{"An invitation is addressed to a user", "", "alice", domain.Viewer, domain.ErrInvalidUserID},
		{"An invitation is sent by a user", "erin", "", domain.Viewer, domain.ErrInvalidUserID},
		{"An invitation carries a role", "erin", "alice", domain.Role{}, domain.ErrInvalidRole},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got, err := domain.NewInvitation(tc.invitee, tc.role, tc.invitedBy); !errors.Is(err, tc.err) || got != (domain.Invitation{}) {
				t.Fatalf("NewInvitation returned (%+v, %v), want %v", got, err, tc.err)
			}
		})
	}
	got, err := domain.NewInvitation("erin", domain.Editor, "alice")
	if err != nil || got.Invitee() != "erin" || got.Role() != domain.Editor || got.InvitedBy() != "alice" {
		t.Fatalf("NewInvitation returned (%+v, %v), want Erin as an Editor, sent by Alice", got, err)
	}
}

func TestInvite(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name           string
		invitations    []domain.Invitation
		admin, invitee domain.UserID
		role           domain.Role
		err            error
	}{
		{"An Admin invites a user as an Admin", nil, "alice", "frank", domain.Admin, nil},
		{"An Admin invites a user as an Editor", nil, "alice", "frank", domain.Editor, nil},
		{"An Admin invites a user as a Viewer", pending, "alice", "frank", domain.Viewer, nil},
		{"An Editor invites nobody", nil, "carol", "frank", domain.Viewer, domain.ErrNotAdmin},
		{"A Viewer invites nobody", nil, "bob", "frank", domain.Viewer, domain.ErrNotAdmin},
		{"A user outside the membership invites nobody", nil, "erin", "frank", domain.Viewer, domain.ErrNotMember},
		{"A member cannot be invited", nil, "alice", "bob", domain.Editor, domain.ErrAlreadyMember},
		{"A user already invited cannot be invited again", pending, "alice", "erin", domain.Viewer, domain.ErrAlreadyInvited},
		{"An invitation is addressed to a user", nil, "alice", "", domain.Viewer, domain.ErrInvalidUserID},
		{"An invitation carries a role", nil, "alice", "frank", domain.Role{}, domain.ErrInvalidRole},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			membership := domain.RestoreWorkspaceMembership("research", team, tc.invitations...)
			invited, err := membership.Invite(tc.admin, tc.invitee, tc.role)
			checkCommand(t, membership, team, invited, err, domain.MemberInvited{Workspace: "research", Invitee: tc.invitee, Role: tc.role, InvitedBy: tc.admin}, tc.err, team)
			want := tc.invitations
			if tc.err == nil {
				want = append(slices.Clone(tc.invitations), invitation(tc.invitee, tc.role, tc.admin))
			}
			checkInvitations(t, membership, want)
		})
	}
}

func TestAnswerAnInvitation(t *testing.T) {
	t.Parallel()
	withErin := append(slices.Clone(team), domain.Member{User: "erin", Role: domain.Editor})

	t.Run("The invitee who accepts becomes a member with the role of the invitation", func(t *testing.T) {
		t.Parallel()
		membership := domain.RestoreWorkspaceMembership("research", team, pending...)
		joined, err := membership.AcceptInvitation("erin")
		checkCommand(t, membership, team, joined, err, domain.MemberJoined{Workspace: "research", User: "erin", Role: domain.Editor}, nil, withErin)
		checkInvitations(t, membership, nil)
	})

	t.Run("The invitee who declines does not become a member", func(t *testing.T) {
		t.Parallel()
		membership := domain.RestoreWorkspaceMembership("research", team, pending...)
		declined, err := membership.DeclineInvitation("erin")
		checkCommand(t, membership, team, declined, err, domain.InvitationDeclined{Workspace: "research", Invitee: "erin"}, nil, team)
		checkInvitations(t, membership, nil)
	})

	for _, tc := range []struct {
		name string
		user domain.UserID
	}{
		{"Only the invitee answers an invitation", "alice"},
		{"A user with no invitation has nothing to answer", "frank"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			membership := domain.RestoreWorkspaceMembership("research", team, pending...)
			joined, err := membership.AcceptInvitation(tc.user)
			checkCommand(t, membership, team, joined, err, domain.MemberJoined{}, domain.ErrNoInvitation, team)
			declined, err := membership.DeclineInvitation(tc.user)
			checkCommand(t, membership, team, declined, err, domain.InvitationDeclined{}, domain.ErrNoInvitation, team)
			checkInvitations(t, membership, pending)
		})
	}
}
