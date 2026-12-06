package main

import (
	"net/http"
	"reflect"
	"strings"
	"testing"
)

func TestCreateAWorkspace(t *testing.T) {
	t.Parallel()
	a := newAccount(t)
	r := a.do(t, http.MethodPost, "/v1/workspaces", bob, `{"name":"Lab"}`)
	id, _ := r.body["workspaceId"].(string)
	if r.status != http.StatusCreated || id == "" || r.body["name"] != "Lab" {
		t.Fatalf("status %d with %v, want 201 with the workspace Lab", r.status, r.body)
	}
	if name, deleted := a.workspace(t, id); name != "Lab" || deleted {
		t.Errorf("stored as %q, deleted %v, want Lab", name, deleted)
	}
	// Membership makes the creator its first Admin, and Editing gives it its root page, on Workspace Created.
	want := []event{{Type: "WorkspaceCreated", Version: 1, AggregateID: id, Data: map[string]any{"workspaceId": id, "creatorId": bob}}}
	if got := a.events(t); !reflect.DeepEqual(got, want) {
		t.Errorf("outbox %+v, want %+v", got, want)
	}
}

func TestRenameAWorkspace(t *testing.T) {
	t.Parallel()
	a := newAccount(t)
	if r := a.do(t, http.MethodPatch, "/v1/workspaces/"+research, alice, `{"name":"Lab notes"}`); r.status != http.StatusNoContent {
		t.Fatalf("status %d with %v, want 204", r.status, r.body)
	}
	if name, deleted := a.workspace(t, research); name != "Lab notes" || deleted {
		t.Errorf("Research is now %q, deleted %v, want Lab notes", name, deleted)
	}
	if events := a.events(t); len(events) != 0 {
		t.Errorf("outbox %+v, want nothing for the other contexts", events)
	}
}

func TestDeleteAWorkspace(t *testing.T) {
	t.Parallel()
	a := newAccount(t)
	if r := a.do(t, http.MethodDelete, "/v1/workspaces/"+research, alice, ""); r.status != http.StatusNoContent {
		t.Fatalf("status %d with %v, want 204", r.status, r.body)
	}
	if _, deleted := a.workspace(t, research); !deleted {
		t.Error("Research is not deleted")
	}
	// Membership deletes its membership, and Editing its pages, on Workspace Deleted.
	want := []event{{Type: "WorkspaceDeleted", Version: 1, AggregateID: research, Data: map[string]any{"workspaceId": research}}}
	if got := a.events(t); !reflect.DeepEqual(got, want) {
		t.Errorf("outbox %+v, want %+v", got, want)
	}

	t.Run("a deleted workspace accepts no further command", func(t *testing.T) {
		for _, tc := range []struct{ method, body string }{{http.MethodPatch, `{"name":"Lab notes"}`}, {http.MethodDelete, ""}} {
			if r := a.do(t, tc.method, "/v1/workspaces/"+research, alice, tc.body); r.status != http.StatusNotFound {
				t.Errorf("%s: status %d with %v, want 404", tc.method, r.status, r.body)
			}
		}
		if name, _ := a.workspace(t, research); name != "Research" || len(a.events(t)) != 1 {
			t.Errorf("Research is now %q with %d events, want it unchanged", name, len(a.events(t)))
		}
	})
}

func TestRefuseWorkspaceAdministrationByOtherRoles(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		role, user, method, body string
	}{
		{"Editor", bob, http.MethodPatch, `{"name":"Lab notes"}`},
		{"Editor", bob, http.MethodDelete, ""},
		{"Viewer", carol, http.MethodPatch, `{"name":"Lab notes"}`},
		{"Viewer", carol, http.MethodDelete, ""},
	} {
		t.Run(tc.role+" "+tc.method, func(t *testing.T) {
			t.Parallel()
			a := newAccount(t)
			if r := a.do(t, tc.method, "/v1/workspaces/"+research, tc.user, tc.body); r.status != http.StatusForbidden {
				t.Errorf("status %d with %v, want 403", r.status, r.body)
			}
			assertUnchanged(t, a)
		})
	}
}

func TestAWorkspaceTheUserDoesNotBelongToAnswersAsOneThatDoesNotExist(t *testing.T) {
	t.Parallel()
	a := newAccount(t)
	for _, tc := range []struct{ name, user, workspace string }{
		{"not a member", bob, teaching},
		{"a workspace Account does not know", alice, missing},
		{"a deleted workspace", alice, archive},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for _, req := range []struct{ method, body string }{{http.MethodPatch, `{"name":"Lab notes"}`}, {http.MethodDelete, ""}} {
				if r := a.do(t, req.method, "/v1/workspaces/"+tc.workspace, tc.user, req.body); r.status != http.StatusNotFound {
					t.Errorf("%s: status %d with %v, want 404", req.method, r.status, r.body)
				}
			}
		})
	}
	assertUnchanged(t, a)
}

func TestRefuseTheCommandWhenMembershipDoesNotAnswer(t *testing.T) {
	t.Parallel()
	a := newAccount(t)
	a.membership.fail()
	for _, req := range []struct{ method, body string }{{http.MethodPatch, `{"name":"Lab notes"}`}, {http.MethodDelete, ""}} {
		if r := a.do(t, req.method, "/v1/workspaces/"+research, alice, req.body); r.status != http.StatusServiceUnavailable {
			t.Errorf("%s: status %d with %v, want 503", req.method, r.status, r.body)
		}
	}
	assertUnchanged(t, a)
}

func TestWorkspaceCommandsOutsideTheSpecificationAreRefused(t *testing.T) {
	t.Parallel()
	a := newAccount(t)
	for _, tc := range []struct{ name, method, path, user, body string }{
		{"create with a blank name", http.MethodPost, "/v1/workspaces", alice, `{"name":" \t"}`},
		{"create with a name of 101 characters", http.MethodPost, "/v1/workspaces", alice, `{"name":"` + strings.Repeat("a", 101) + `"}`},
		{"create without a user", http.MethodPost, "/v1/workspaces", "", `{"name":"Lab"}`},
		{"rename to an empty name", http.MethodPatch, "/v1/workspaces/" + research, alice, `{"name":""}`},
		{"rename to a name with NUL", http.MethodPatch, "/v1/workspaces/" + research, alice, `{"name":"Lab\u0000notes"}`},
		{"rename a workspace that is not a UUID", http.MethodPatch, "/v1/workspaces/research", alice, `{"name":"Lab notes"}`},
		{"delete without a user", http.MethodDelete, "/v1/workspaces/" + research, "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if r := a.do(t, tc.method, tc.path, tc.user, tc.body); r.status != http.StatusBadRequest {
				t.Errorf("status %d with %v, want 400", r.status, r.body)
			}
		})
	}
	assertUnchanged(t, a)
}

// assertUnchanged checks that Research keeps its name, that no workspace was added or deleted and that no event was written.
func assertUnchanged(t *testing.T, a *account) {
	t.Helper()
	var workspaces, deleted int
	if err := a.pool.QueryRow(t.Context(), "SELECT count(*), count(*) FILTER (WHERE deleted) FROM workspaces").Scan(&workspaces, &deleted); err != nil {
		t.Fatal(err)
	}
	if name, _ := a.workspace(t, research); name != "Research" || workspaces != 3 || deleted != 1 || len(a.events(t)) != 0 {
		t.Errorf("Research is %q, %d workspaces of which %d deleted, %d events; want everything as seeded", name, workspaces, deleted, len(a.events(t)))
	}
}

func TestUpdateTheMainWorkspaceWhenSwitching(t *testing.T) {
	t.Parallel()
	a := newAccount(t)
	if r := a.do(t, http.MethodPost, "/v1/workspaces/"+teaching+"/open", alice, ""); r.status != http.StatusNoContent {
		t.Fatalf("status %d with %v, want 204", r.status, r.body)
	}
	if main := mainWorkspace(t, a.pool, alice); main != teaching {
		t.Errorf("Alice's main workspace is %q, want Teaching", main)
	}
	// No other context follows the main workspace, so Account publishes nothing.
	assertUnchanged(t, a)
}

func TestRefuseOpeningAWorkspaceTheUserDoesNotBelongTo(t *testing.T) {
	t.Parallel()
	a := newAccount(t)
	// Bob, an Editor of Research, makes it his main workspace before he tries Teaching.
	if r := a.do(t, http.MethodPost, "/v1/workspaces/"+research+"/open", bob, ""); r.status != http.StatusNoContent {
		t.Fatalf("Bob opening Research: status %d with %v, want 204", r.status, r.body)
	}
	for _, tc := range []struct{ name, user, workspace string }{
		{"not a member", bob, teaching},
		{"a workspace Account does not know", alice, missing},
		{"a deleted workspace", alice, archive},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if r := a.do(t, http.MethodPost, "/v1/workspaces/"+tc.workspace+"/open", tc.user, ""); r.status != http.StatusNotFound {
				t.Errorf("status %d with %v, want 404", r.status, r.body)
			}
		})
	}
	if alice, bob := mainWorkspace(t, a.pool, alice), mainWorkspace(t, a.pool, bob); alice != research || bob != research {
		t.Errorf("main workspaces of Alice %q and Bob %q, want Research for both", alice, bob)
	}
	assertUnchanged(t, a)
}

func TestOpeningAWorkspaceWhenMembershipDoesNotAnswerKeepsTheMainWorkspace(t *testing.T) {
	t.Parallel()
	a := newAccount(t)
	a.membership.fail()
	if r := a.do(t, http.MethodPost, "/v1/workspaces/"+teaching+"/open", alice, ""); r.status != http.StatusServiceUnavailable {
		t.Errorf("status %d with %v, want 503", r.status, r.body)
	}
	if main := mainWorkspace(t, a.pool, alice); main != research {
		t.Errorf("Alice's main workspace is %q, want Research", main)
	}
}
