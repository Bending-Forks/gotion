package main

import (
	"net/http"
	"strings"
	"testing"
)

func invitations(workspace string) string { return "/v1/workspaces/" + workspace + "/invitations" }

func invite(t *testing.T, h http.Handler, admin, email, role string) response {
	t.Helper()
	return call(t, h, http.MethodPost, invitations(research), admin, `{"email":"`+email+`","role":"`+role+`"}`)
}

// answerInvitation sends the answer, accept or decline, of user to the invitation of invitee to research.
func answerInvitation(t *testing.T, h http.Handler, user, invitee, answer string) response {
	t.Helper()
	return call(t, h, http.MethodPost, invitations(research)+"/"+invitee+"/"+answer, user, "")
}

func pendingInvitations(t *testing.T, h http.Handler) string {
	t.Helper()
	return call(t, h, http.MethodGet, invitations(research), alice, "").raw
}

const noneInvited = "{\"invitations\":[]}\n"

func TestInviteARegisteredUserWithARole(t *testing.T) {
	t.Parallel()
	for _, role := range []string{"Admin", "Editor", "Viewer"} {
		t.Run(role, func(t *testing.T) {
			t.Parallel()
			h := team(t)
			invitation := `{"invitedBy":"` + alice + `","inviteeId":"` + dave + `","role":"` + role + `"}`

			if r := invite(t, h, alice, "dave@example.com", role); r.status != http.StatusCreated || r.raw != invitation+"\n" {
				t.Fatalf("invite: %d with %s, want 201 with %s", r.status, r.raw, invitation)
			}
			if got := pendingInvitations(t, h); got != `{"invitations":[`+invitation+"]}\n" {
				t.Errorf("pending invitations: %s, want the one of Dave", got)
			}
			if r := roleOf(t, h, dave); r.status != http.StatusNotFound {
				t.Errorf("Dave before accepting: %d with %s, want 404", r.status, r.raw)
			}

			if r := answerInvitation(t, h, dave, dave, "accept"); r.status != http.StatusNoContent {
				t.Fatalf("accept: %d with %s, want 204", r.status, r.raw)
			}
			if r := roleOf(t, h, dave); r.body["role"] != role {
				t.Errorf("Dave after accepting: %d with %s, want %s", r.status, r.raw, role)
			}
			if got := pendingInvitations(t, h); got != noneInvited {
				t.Errorf("pending invitations: %s, want none", got)
			}
		})
	}
}

func TestDeclineAnInvitation(t *testing.T) {
	t.Parallel()
	h := team(t)
	if r := invite(t, h, alice, "dave@example.com", "Editor"); r.status != http.StatusCreated {
		t.Fatalf("invite: %d with %s, want 201", r.status, r.raw)
	}
	if r := answerInvitation(t, h, dave, dave, "decline"); r.status != http.StatusNoContent {
		t.Fatalf("decline: %d with %s, want 204", r.status, r.raw)
	}
	if got := pendingInvitations(t, h); got != noneInvited {
		t.Errorf("pending invitations: %s, want none", got)
	}
	if r := roleOf(t, h, dave); r.status != http.StatusNotFound {
		t.Errorf("Dave after declining: %d with %s, want 404", r.status, r.raw)
	}
}

func TestAcceptAnInvitationWithNoWorkspace(t *testing.T) {
	t.Parallel()
	h := team(t)
	workspacesOfDave := "/internal/v1/users/" + dave + "/workspaces"
	if r := call(t, h, http.MethodGet, workspacesOfDave, "", ""); r.raw != "{\"workspaces\":[]}\n" {
		t.Fatalf("workspaces of Dave: %s, want none", r.raw)
	}
	if r := invite(t, h, alice, "dave@example.com", "Viewer"); r.status != http.StatusCreated {
		t.Fatalf("invite: %d with %s, want 201", r.status, r.raw)
	}
	if r := call(t, h, http.MethodGet, workspacesOfDave, "", ""); strings.TrimSpace(r.raw) != `{"invitations":[{"role":"Viewer","workspaceId":"`+research+`"}],"workspaces":[]}` {
		t.Fatalf("pending invitation should not grant membership: %s", r.raw)
	}
	if r := answerInvitation(t, h, dave, dave, "accept"); r.status != http.StatusNoContent {
		t.Fatalf("accept: %d with %s, want 204", r.status, r.raw)
	}
	if r := call(t, h, http.MethodGet, workspacesOfDave, "", ""); r.raw != `{"workspaces":[{"role":"Viewer","workspaceId":"`+research+"\"}]}\n" {
		t.Errorf("workspaces of Dave: %s, want research as a Viewer", r.raw)
	}
	if got := pendingInvitations(t, h); got != noneInvited {
		t.Errorf("pending invitations: %s, want none", got)
	}
}

func TestRefuseAnInvitation(t *testing.T) {
	t.Parallel()
	h := team(t)
	if r := invite(t, h, alice, "dave@example.com", "Editor"); r.status != http.StatusCreated {
		t.Fatalf("invite Dave: %d with %s, want 201", r.status, r.raw)
	}
	before := pendingInvitations(t, h)
	for _, tc := range []struct {
		name, admin, email string
		status             int
	}{
		{"an Editor invites", carol, "alice@example.com", http.StatusForbidden},
		{"a Viewer invites", bob, "alice@example.com", http.StatusForbidden},
		{"a member is invited", alice, "bob@example.com", http.StatusConflict},
		{"a user already invited is invited again", alice, "dave@example.com", http.StatusConflict},
		{"nobody registered the address", alice, "frank@example.com", http.StatusUnprocessableEntity},
		{"Account does not answer", alice, "down@example.com", http.StatusServiceUnavailable},
		{"the address is not an email address", alice, "dave", http.StatusBadRequest},
		{"the address is longer than an email address", alice, strings.Repeat("a", 243) + "@example.com", http.StatusBadRequest},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if r := invite(t, h, tc.admin, tc.email, "Viewer"); r.status != tc.status || r.contentType != "application/problem+json" {
				t.Errorf("status %d %s with %s, want %d with a problem", r.status, r.contentType, r.raw, tc.status)
			}
		})
	}
	if r := invite(t, h, alice, "carol@example.com", "Owner"); r.status != http.StatusBadRequest {
		t.Errorf("a role that does not exist: %d with %s, want 400", r.status, r.raw)
	}
	// The stub of Account answers an empty address with 404, so a 400 means Account was not asked.
	if r := call(t, h, http.MethodPost, invitations(research), alice, `{"role":"Viewer"}`); r.status != http.StatusBadRequest {
		t.Errorf("no email address: %d with %s, want 400", r.status, r.raw)
	}
	if after := pendingInvitations(t, h); after != before {
		t.Errorf("pending invitations changed from %s to %s", before, after)
	}
}

func TestOnlyTheInviteeAnswersTheirInvitation(t *testing.T) {
	t.Parallel()
	h := team(t)
	if r := invite(t, h, alice, "dave@example.com", "Editor"); r.status != http.StatusCreated {
		t.Fatalf("invite Dave: %d with %s, want 201", r.status, r.raw)
	}
	before := pendingInvitations(t, h)
	for _, answer := range []string{"accept", "decline"} {
		for _, tc := range []struct{ name, user, invitee, workspace string }{
			{"an Admin answers for the invitee", alice, dave, research},
			{"the invitee answers as someone else", dave, carol, research},
			{"a member with no invitation answers", bob, bob, research},
			{"the invitee answers about a workspace that does not exist", dave, dave, missing},
		} {
			t.Run(answer+": "+tc.name, func(t *testing.T) {
				if r := call(t, h, http.MethodPost, invitations(tc.workspace)+"/"+tc.invitee+"/"+answer, tc.user, ""); r.status != http.StatusNotFound || r.contentType != "application/problem+json" {
					t.Errorf("status %d %s with %s, want 404 with a problem", r.status, r.contentType, r.raw)
				}
			})
		}
	}
	if after := pendingInvitations(t, h); after != before {
		t.Errorf("pending invitations changed from %s to %s", before, after)
	}
}

func TestTheInvitationsOfAWorkspaceAreForItsMembers(t *testing.T) {
	t.Parallel()
	h := team(t)
	if r := invite(t, h, alice, "dave@example.com", "Editor"); r.status != http.StatusCreated {
		t.Fatalf("invite Dave: %d with %s, want 201", r.status, r.raw)
	}
	if r := call(t, h, http.MethodGet, invitations(research), bob, ""); r.status != http.StatusOK || r.raw != pendingInvitations(t, h) {
		t.Errorf("Bob, a Viewer: %d with %s, want what Alice sees", r.status, r.raw)
	}
	notMember := call(t, h, http.MethodGet, invitations(research), dave, "")
	noWorkspace := call(t, h, http.MethodGet, invitations(missing), dave, "")
	if notMember.status != http.StatusNotFound || notMember.raw != noWorkspace.raw {
		t.Errorf("not a member: %d %s, no workspace: %d %s, want the same 404", notMember.status, notMember.raw, noWorkspace.status, noWorkspace.raw)
	}
}
