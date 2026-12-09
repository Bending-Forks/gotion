package gherkin

import (
	"cmp"
	"context"
	"crypto/rand"
	"fmt"
	"net/http"
	"slices"
	"strings"

	"github.com/cucumber/godog"
)

type membershipScenario struct {
	system
	admin, alice, bob, witness actor
	research, teaching, page   string
	thread                     string
	bobAddress, invitedRole    string
	before                     membershipState
	refusal                    response
	wantRefusal                int
}

func membershipSteps(sc *godog.ScenarioContext) {
	s := &membershipScenario{}
	sys := composeSystem()
	sc.Before(func(ctx context.Context, _ *godog.Scenario) (context.Context, error) {
		*s = membershipScenario{system: sys}
		return ctx, nil
	})
	sc.Step(`^Alice is an Admin of "Research"$`, s.researchAdmin)
	sc.Step(`^Bob is registered with "([^"]+)"$`, s.registerBob)
	sc.Step(`^Bob is neither a member nor already invited to "Research"$`, s.bobHasNoAccess)
	sc.Step(`^Alice invites "([^"]+)" with the (\w+) role$`, s.inviteBob)
	sc.Step(`^Bob has a pending invitation to "Research" with that role$`, s.checkInvitedRole)
	sc.Step(`^he does not become a member until he accepts$`, s.bobIsNotMember)
	sc.Step(`^(?:Bob accepts the invitation|he accepts it)$`, s.acceptBob)
	sc.Step(`^he belongs to "Research" with the (\w+) role$`, s.bobHasRole)
	sc.Step(`^he belongs to "Research" as an? (\w+)$`, s.bobHasRole)
	sc.Step(`^the invitation is no longer pending$`, s.bobHasNoInvitation)
	sc.Step(`^Bob has a pending invitation to "Research"$`, s.pendingBob)
	sc.Step(`^he declines it$`, s.declineBob)
	sc.Step(`^he does not become a member of "Research"$`, s.bobIsNotMember)
	sc.Given(`^Bob belongs to no workspace$`, s.registerBobWithoutWorkspace)
	sc.Then(`^Bob belongs to no workspace$`, s.bobHasNoWorkspace)
	sc.Step(`^he has a pending invitation to "Research" as a (\w+)$`, s.pendingBobWithRole)
	sc.Step(`^Bob is an? (\w+) in that workspace$`, s.bobJoins)
	sc.Step(`^Alice changes Bob's role to (\w+)$`, s.changeBobRole)
	sc.Step(`^Bob can edit the workspace's pages and blocks$`, s.bobCanEdit)
	sc.Step(`^Bob's main workspace is "Teaching"$`, s.openTeaching)
	sc.Step(`^Alice removes Bob$`, s.removeBob)
	sc.Step(`^Bob no longer belongs to "Research"$`, s.bobIsNotMember)
	sc.Step(`^he can no longer read or change its pages or take part in its discussions$`, s.bobCannotEditOrRead)
	sc.Step(`^"Teaching" remains his main workspace$`, s.teachingRemainsMain)
	sc.Step(`^"Research" is Bob's only workspace and his main workspace$`, s.openOnlyResearch)
	sc.Step(`^Bob leaves "Research"$`, s.leaveResearch)
	sc.Step(`^Gotion clears his main workspace$`, s.bobMainCleared)
	sc.Step(`^he can no longer read its pages or take part in its discussions$`, s.bobCannotRead)
	sc.Step(`^Alice remains its Admin$`, s.aliceIsAdmin)
	sc.Step(`^Alice is the only Admin of "Research"$`, s.onlyAdmin)
	sc.Step(`^Alice has the (\w+) role in "Research"$`, s.nonAdmin)
	sc.Step(`^she tries to (.+)$`, s.tryAdministration)
	sc.Step(`^Gotion refuses the action$`, s.checkRefusal)
	sc.Step(`^Alice remains an Admin of "Research"$`, s.adminRemains)
	sc.Step(`^the workspace membership stays unchanged$`, s.checkUnchanged)
}

func (s system) register(ctx context.Context, address string) (actor, error) {
	local, domain, ok := strings.Cut(address, "@")
	if !ok {
		return actor{}, fmt.Errorf("invalid fixture email %q", address)
	}
	email := local + "-" + strings.ToLower(rand.Text()) + "@" + domain
	credentials := map[string]string{"email": email, "password": "a long enough password"}
	registered, err := s.call(ctx, actor{}, http.MethodPost, "/v1/users", credentials)
	if err != nil {
		return actor{}, err
	}
	var user struct {
		ID string `json:"userId"`
	}
	if err := registered.json(http.StatusCreated, &user); err != nil {
		return actor{}, err
	}
	signedIn, err := s.call(ctx, actor{}, http.MethodPost, "/v1/sessions", credentials)
	if err != nil {
		return actor{}, err
	}
	if err := signedIn.expect(http.StatusNoContent); err != nil {
		return actor{}, err
	}
	if user.ID == "" || len(signedIn.cookies) != 1 {
		return actor{}, fmt.Errorf("register and sign in %s: missing user ID or sign-in cookie", address)
	}
	return actor{id: user.ID, email: email, cookie: signedIn.cookies[0]}, nil
}

type workspace struct {
	ID   string `json:"workspaceId"`
	Name string `json:"name"`
	Role string `json:"role"`
}

func (s system) directory(ctx context.Context, who actor) ([]workspace, error) {
	var result struct{ Workspaces []workspace }
	err := s.query(ctx, who, "/v1/directory", &result)
	if err == nil && result.Workspaces == nil {
		err = fmt.Errorf("directory for %s has no workspaces array", who.email)
	}
	return result.Workspaces, err
}

func (s system) firstWorkspace(ctx context.Context, who actor) (string, error) {
	var id string
	err := waitFor(ctx, "the first workspace of "+who.email, func(ctx context.Context) error {
		entries, err := s.directory(ctx, who)
		if err != nil {
			return err
		}
		for _, entry := range entries {
			if entry.Name == "My workspace" && entry.Role == "Admin" && entry.ID != "" {
				id = entry.ID
				return nil
			}
		}
		return fmt.Errorf("workspace created on registration missing from %+v", entries)
	})
	return id, err
}

func (s *membershipScenario) setupResearch(ctx context.Context, owner string) error {
	var err error
	if s.admin, err = s.register(ctx, owner+"@example.com"); err != nil {
		return err
	}
	if s.research, err = s.firstWorkspace(ctx, s.admin); err != nil {
		return err
	}
	return s.command(ctx, s.admin, http.MethodPatch, s.workspacePath(""), map[string]string{"name": "Research"}, http.StatusNoContent)
}

func (s *membershipScenario) researchAdmin(ctx context.Context) error {
	if err := s.setupResearch(ctx, "alice"); err != nil {
		return err
	}
	s.alice = s.admin
	return s.aliceIsAdmin(ctx)
}

func (s *membershipScenario) registerBob(ctx context.Context, address string) error {
	if s.bob.id != "" {
		return fmt.Errorf("Bob is already registered for this scenario")
	}
	var err error
	s.bobAddress = address
	s.bob, err = s.register(ctx, address)
	return err
}

func (s *membershipScenario) workspacePath(suffix string) string {
	return "/v1/workspaces/" + s.research + suffix
}

func (s *membershipScenario) invite(ctx context.Context, who actor, role string) error {
	return s.command(ctx, s.admin, http.MethodPost, s.workspacePath("/invitations"), map[string]string{"email": who.email, "role": role}, http.StatusCreated)
}

func (s *membershipScenario) answer(ctx context.Context, who actor, action string) error {
	return s.command(ctx, who, http.MethodPost, s.workspacePath("/invitations/"+who.id+"/"+action), nil, http.StatusNoContent)
}

func (s *membershipScenario) join(ctx context.Context, who actor, role string) error {
	if err := s.invite(ctx, who, role); err != nil {
		return err
	}
	if err := s.answer(ctx, who, "accept"); err != nil {
		return err
	}
	return s.checkRole(ctx, who, role)
}

func (s *membershipScenario) bobJoins(ctx context.Context, role string) error {
	if err := s.registerBob(ctx, "bob@example.com"); err != nil {
		return err
	}
	return s.join(ctx, s.bob, role)
}

func (s *membershipScenario) inviteBob(ctx context.Context, address, role string) error {
	if address != s.bobAddress || s.bob.id == "" {
		return fmt.Errorf("invited %q, want Bob's registered address %q", address, s.bobAddress)
	}
	s.invitedRole = role
	return s.invite(ctx, s.bob, role)
}

func (s *membershipScenario) pendingBob(ctx context.Context) error {
	if err := s.registerBob(ctx, "bob@example.com"); err != nil {
		return err
	}
	return s.pendingBobWithRole(ctx, "Viewer")
}

func (s *membershipScenario) pendingBobWithRole(ctx context.Context, role string) error {
	if err := s.researchAdmin(ctx); err != nil {
		return err
	}
	if err := s.inviteBob(ctx, s.bobAddress, role); err != nil {
		return err
	}
	if err := s.checkInvitedRole(ctx); err != nil {
		return err
	}
	return s.bobIsNotMember(ctx)
}

func (s *membershipScenario) acceptBob(ctx context.Context) error {
	return s.answer(ctx, s.bob, "accept")
}

func (s *membershipScenario) declineBob(ctx context.Context) error {
	return s.answer(ctx, s.bob, "decline")
}

type member struct {
	ID   string `json:"userId"`
	Role string `json:"role"`
}

type invitation struct {
	ID        string `json:"inviteeId"`
	Role      string `json:"role"`
	InvitedBy string `json:"invitedBy"`
}

func (s *membershipScenario) members(ctx context.Context) ([]member, error) {
	var result struct{ Members []member }
	err := s.query(ctx, s.admin, s.workspacePath("/members"), &result)
	if err == nil && result.Members == nil {
		err = fmt.Errorf("Research response has no members array")
	}
	return result.Members, err
}

func (s *membershipScenario) invitations(ctx context.Context) ([]invitation, error) {
	var result struct{ Invitations []invitation }
	err := s.query(ctx, s.admin, s.workspacePath("/invitations"), &result)
	if err == nil && result.Invitations == nil {
		err = fmt.Errorf("Research response has no invitations array")
	}
	return result.Invitations, err
}

func (s *membershipScenario) checkRole(ctx context.Context, who actor, want string) error {
	members, err := s.members(ctx)
	if err != nil {
		return err
	}
	var role string
	for _, member := range members {
		if member.ID == who.id {
			role = member.Role
			break
		}
	}
	if role != want {
		return fmt.Errorf("role of %s in Research: got %q, want %q", who.email, role, want)
	}
	return nil
}

func (s *membershipScenario) bobHasRole(ctx context.Context, role string) error {
	return s.checkRole(ctx, s.bob, role)
}

func (s *membershipScenario) bobIsNotMember(ctx context.Context) error {
	members, err := s.members(ctx)
	if err != nil {
		return err
	}
	if slices.ContainsFunc(members, func(member member) bool { return member.ID == s.bob.id }) {
		return fmt.Errorf("Bob still appears in the members of Research: %+v", members)
	}
	return nil
}

func (s *membershipScenario) checkInvitedRole(ctx context.Context) error {
	items, err := s.invitations(ctx)
	if err != nil {
		return err
	}
	want := invitation{ID: s.bob.id, Role: s.invitedRole, InvitedBy: s.admin.id}
	if !slices.Contains(items, want) {
		return fmt.Errorf("pending invitations in Research: got %+v, want an invitation %+v", items, want)
	}
	return nil
}

func (s *membershipScenario) bobHasNoInvitation(ctx context.Context) error {
	items, err := s.invitations(ctx)
	if err != nil {
		return err
	}
	if slices.ContainsFunc(items, func(i invitation) bool { return i.ID == s.bob.id }) {
		return fmt.Errorf("Bob still has a pending invitation: %+v", items)
	}
	return nil
}

func (s *membershipScenario) bobHasNoAccess(ctx context.Context) error {
	if err := s.bobIsNotMember(ctx); err != nil {
		return err
	}
	return s.bobHasNoInvitation(ctx)
}

func (s *membershipScenario) registerBobWithoutWorkspace(ctx context.Context) error {
	if err := s.registerBob(ctx, "bob@example.com"); err != nil {
		return err
	}
	if err := s.deleteBobsFirstWorkspace(ctx); err != nil {
		return err
	}
	return s.bobHasNoWorkspace(ctx)
}

func (s *membershipScenario) bobHasNoWorkspace(ctx context.Context) error {
	entries, err := s.directory(ctx, s.bob)
	if err == nil && len(entries) != 0 {
		err = fmt.Errorf("Bob's directory should be empty, got %+v", entries)
	}
	return err
}

func (s *membershipScenario) deleteBobsFirstWorkspace(ctx context.Context) error {
	id, err := s.firstWorkspace(ctx, s.bob)
	if err != nil {
		return err
	}
	path := "/v1/workspaces/" + id
	if err := s.command(ctx, s.bob, http.MethodDelete, path, nil, http.StatusNoContent); err != nil {
		return err
	}
	return waitFor(ctx, "Membership to remove Bob's deleted workspace", func(ctx context.Context) error {
		return s.command(ctx, s.bob, http.MethodGet, path+"/members", nil, http.StatusNotFound)
	})
}

func (s *membershipScenario) aliceIsAdmin(ctx context.Context) error {
	return s.checkRole(ctx, s.alice, "Admin")
}

type membershipState struct {
	members     []member
	invitations []invitation
}

func (s *membershipScenario) snapshot(ctx context.Context) (membershipState, error) {
	members, err := s.members(ctx)
	if err != nil {
		return membershipState{}, err
	}
	invitations, err := s.invitations(ctx)
	slices.SortFunc(members, func(a, b member) int { return cmp.Compare(a.ID, b.ID) })
	slices.SortFunc(invitations, func(a, b invitation) int { return cmp.Compare(a.ID, b.ID) })
	return membershipState{members, invitations}, err
}

func (s *membershipScenario) onlyAdmin(ctx context.Context) error {
	if err := s.researchAdmin(ctx); err != nil {
		return err
	}
	members, err := s.members(ctx)
	if err != nil {
		return err
	}
	if len(members) != 1 || members[0] != (member{ID: s.alice.id, Role: "Admin"}) {
		return fmt.Errorf("expected Alice as the only member and Admin, got %+v", members)
	}
	if err := s.registerBob(ctx, "bob@example.com"); err != nil {
		return err
	}
	if err := s.invite(ctx, s.bob, "Viewer"); err != nil {
		return err
	}
	s.wantRefusal = http.StatusConflict
	return nil
}

func (s *membershipScenario) nonAdmin(ctx context.Context, role string) error {
	if err := s.setupResearch(ctx, "owner"); err != nil {
		return err
	}
	var err error
	if s.alice, err = s.register(ctx, "alice@example.com"); err != nil {
		return err
	}
	if err := s.join(ctx, s.alice, role); err != nil {
		return err
	}
	if err := s.bobJoins(ctx, "Viewer"); err != nil {
		return err
	}
	carol, err := s.register(ctx, "carol@example.com")
	if err != nil {
		return err
	}
	if err := s.invite(ctx, carol, "Viewer"); err != nil {
		return err
	}
	s.wantRefusal = http.StatusForbidden
	return nil
}

func (s *membershipScenario) tryAdministration(ctx context.Context, action string) error {
	var method, path string
	var body map[string]string
	switch action {
	case "change her own role to Editor", "change her own role to Viewer":
		method, path = http.MethodPut, "/members/"+s.alice.id+"/role"
		body = map[string]string{"role": strings.TrimPrefix(action, "change her own role to ")}
	case "remove herself":
		method, path = http.MethodDelete, "/members/"+s.alice.id
	case "leave the workspace":
		method, path = http.MethodPost, "/leave"
	case "invite a user":
		invitee, err := s.register(ctx, "invitee@example.com")
		if err != nil {
			return err
		}
		method, path = http.MethodPost, "/invitations"
		body = map[string]string{"email": invitee.email, "role": "Viewer"}
	case "change a member's role":
		method, path = http.MethodPut, "/members/"+s.bob.id+"/role"
		body = map[string]string{"role": "Editor"}
	case "remove a member":
		method, path = http.MethodDelete, "/members/"+s.bob.id
	default:
		return fmt.Errorf("unknown membership action %q", action)
	}
	var err error
	if s.before, err = s.snapshot(ctx); err != nil {
		return err
	}
	s.refusal, err = s.call(ctx, s.alice, method, s.workspacePath(path), body)
	return err
}

func (s *membershipScenario) checkRefusal() error {
	return s.refusal.expect(s.wantRefusal)
}

func (s *membershipScenario) checkUnchanged(ctx context.Context) error {
	after, err := s.snapshot(ctx)
	if err != nil {
		return err
	}
	if !slices.Equal(s.before.members, after.members) || !slices.Equal(s.before.invitations, after.invitations) {
		return fmt.Errorf("membership changed after refusal: before %+v, after %+v", s.before, after)
	}
	return nil
}

func (s *membershipScenario) adminRemains(ctx context.Context) error {
	if err := s.aliceIsAdmin(ctx); err != nil {
		return err
	}
	return s.checkUnchanged(ctx)
}
