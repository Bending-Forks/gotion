package main

import (
	"encoding/json"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/Bending-Forks/gotion/services/membership/internal/domain"
)

// dave is a member of no workspace.
const dave = "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f"

// team is the API where Alice is the only Admin of research, Bob a Viewer and Carol an Editor.
func team(t *testing.T) http.Handler {
	t.Helper()
	return api(t, domain.RestoreWorkspaceMembership(research, []domain.Member{{User: alice, Role: domain.Admin}, {User: bob, Role: domain.Viewer}, {User: carol, Role: domain.Editor}}))
}

func roleOf(t *testing.T, h http.Handler, user string) response {
	t.Helper()
	return call(t, h, http.MethodGet, "/internal/v1/workspaces/"+research+"/members/"+user+"/role", "", "")
}

func TestChangeAMembersRole(t *testing.T) {
	t.Parallel()
	h := team(t)
	if r := call(t, h, http.MethodPut, "/v1/workspaces/"+research+"/members/"+bob+"/role", alice, `{"role":"Editor"}`); r.status != http.StatusNoContent {
		t.Fatalf("status %d with %s, want 204", r.status, r.raw)
	}
	if r := roleOf(t, h, bob); r.status != http.StatusOK || r.body["role"] != "Editor" {
		t.Errorf("role of Bob: %d with %s, want Editor", r.status, r.raw)
	}
}

func TestRemoveAMember(t *testing.T) {
	t.Parallel()
	h := team(t)
	if r := call(t, h, http.MethodDelete, "/v1/workspaces/"+research+"/members/"+carol, alice, ""); r.status != http.StatusNoContent {
		t.Fatalf("status %d with %s, want 204", r.status, r.raw)
	}
	if r := roleOf(t, h, carol); r.status != http.StatusNotFound {
		t.Errorf("role of Carol: %d with %s, want 404", r.status, r.raw)
	}
}

func TestLeaveTheOnlyWorkspaceAsAViewer(t *testing.T) {
	t.Parallel()
	h := team(t)
	if r := call(t, h, http.MethodPost, "/v1/workspaces/"+research+"/leave", bob, ""); r.status != http.StatusNoContent {
		t.Fatalf("status %d with %s, want 204", r.status, r.raw)
	}
	if r := call(t, h, http.MethodGet, "/internal/v1/users/"+bob+"/workspaces", "", ""); r.raw != "{\"workspaces\":[]}\n" {
		t.Errorf("workspaces of Bob: %d with %s, want none", r.status, r.raw)
	}
	if r := roleOf(t, h, alice); r.body["role"] != "Admin" {
		t.Errorf("role of Alice: %d with %s, want Admin", r.status, r.raw)
	}
}

func TestKeepAtLeastOneAdmin(t *testing.T) {
	t.Parallel()
	h := team(t)
	for _, tc := range []struct{ name, method, path, body string }{
		{"change her own role to Editor", http.MethodPut, "/v1/workspaces/" + research + "/members/" + alice + "/role", `{"role":"Editor"}`},
		{"change her own role to Viewer", http.MethodPut, "/v1/workspaces/" + research + "/members/" + alice + "/role", `{"role":"Viewer"}`},
		{"remove herself", http.MethodDelete, "/v1/workspaces/" + research + "/members/" + alice, ""},
		{"leave the workspace", http.MethodPost, "/v1/workspaces/" + research + "/leave", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if r := call(t, h, tc.method, tc.path, alice, tc.body); r.status != http.StatusConflict || r.contentType != "application/problem+json" {
				t.Errorf("status %d %s with %s, want 409 with a problem", r.status, r.contentType, r.raw)
			}
		})
	}
	if r := roleOf(t, h, alice); r.body["role"] != "Admin" {
		t.Errorf("role of Alice: %d with %s, want Admin", r.status, r.raw)
	}
}

func TestRefuseMembershipAdministrationByOtherRoles(t *testing.T) {
	t.Parallel()
	h := team(t)
	members := "/v1/workspaces/" + research + "/members"
	before := call(t, h, http.MethodGet, members, alice, "")
	for _, tc := range []struct{ name, user, method, path, body string }{
		{"an Editor changes a member's role", carol, http.MethodPut, members + "/" + bob + "/role", `{"role":"Editor"}`},
		{"an Editor removes a member", carol, http.MethodDelete, members + "/" + bob, ""},
		{"a Viewer changes a member's role", bob, http.MethodPut, members + "/" + carol + "/role", `{"role":"Viewer"}`},
		{"a Viewer removes a member", bob, http.MethodDelete, members + "/" + carol, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if r := call(t, h, tc.method, tc.path, tc.user, tc.body); r.status != http.StatusForbidden || r.contentType != "application/problem+json" {
				t.Errorf("status %d %s with %s, want 403 with a problem", r.status, r.contentType, r.raw)
			}
		})
	}
	if after := call(t, h, http.MethodGet, members, alice, ""); after.raw != before.raw {
		t.Errorf("members changed from %s to %s", before.raw, after.raw)
	}
}

func TestTheMembersOfAWorkspace(t *testing.T) {
	t.Parallel()
	h := team(t)
	var want map[string]any
	if err := json.Unmarshal([]byte(`{"members":[{"userId":"`+alice+`","role":"Admin"},{"userId":"`+bob+`","role":"Viewer"},{"userId":"`+carol+`","role":"Editor"}]}`), &want); err != nil {
		t.Fatal(err)
	}
	if r := call(t, h, http.MethodGet, "/v1/workspaces/"+research+"/members", bob, ""); r.status != http.StatusOK || !reflect.DeepEqual(r.body, want) {
		t.Errorf("status %d with %v, want 200 with %v", r.status, r.body, want)
	}
}

func TestAUserOutsideTheWorkspaceGetsTheAnswerOfAWorkspaceThatDoesNotExist(t *testing.T) {
	t.Parallel()
	h := team(t)
	for _, tc := range []struct{ name, method, path, body string }{
		{"the members", http.MethodGet, "/v1/workspaces/%s/members", ""},
		{"change a member's role", http.MethodPut, "/v1/workspaces/%s/members/" + bob + "/role", `{"role":"Editor"}`},
		{"remove a member", http.MethodDelete, "/v1/workspaces/%s/members/" + bob, ""},
		{"leave", http.MethodPost, "/v1/workspaces/%s/leave", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			notMember := call(t, h, tc.method, strings.Replace(tc.path, "%s", research, 1), dave, tc.body)
			missing := call(t, h, tc.method, strings.Replace(tc.path, "%s", missing, 1), dave, tc.body)
			if notMember.status != http.StatusNotFound || notMember.status != missing.status || notMember.contentType != missing.contentType || notMember.raw != missing.raw {
				t.Errorf("not a member: %d %s %s, no workspace: %d %s %s, want the same 404, byte for byte", notMember.status, notMember.contentType, notMember.raw, missing.status, missing.contentType, missing.raw)
			}
		})
	}
	if r := call(t, h, http.MethodPut, "/v1/workspaces/"+research+"/members/"+dave+"/role", alice, `{"role":"Editor"}`); r.status != http.StatusNotFound {
		t.Errorf("role of a user outside the workspace: status %d with %s, want 404", r.status, r.raw)
	}
}

func TestClientRequestsOutsideTheSpecificationAreRefused(t *testing.T) {
	t.Parallel()
	h := team(t)
	role := "/v1/workspaces/" + research + "/members/" + bob + "/role"
	for _, tc := range []struct{ name, user, body string }{
		{"a role that is not Admin, Editor or Viewer", alice, `{"role":"Owner"}`},
		{"no role", alice, ""},
		{"no signed-in user", "", `{"role":"Editor"}`},
		{"a signed-in user that is not a UUID", "alice", `{"role":"Editor"}`},
		{"a body larger than 4 KiB", alice, `{"role":"Editor","padding":"` + strings.Repeat("x", 4<<10) + `"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if r := call(t, h, http.MethodPut, role, tc.user, tc.body); r.status != http.StatusBadRequest {
				t.Errorf("status %d with %s, want 400", r.status, r.raw)
			}
		})
	}
	if r := roleOf(t, h, bob); r.body["role"] != "Viewer" {
		t.Errorf("role of Bob: %d with %s, want Viewer", r.status, r.raw)
	}
}
