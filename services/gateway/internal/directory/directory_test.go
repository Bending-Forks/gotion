package directory_test

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"github.com/Bending-Forks/gotion/packages/chassis/contracttest"
	"github.com/Bending-Forks/gotion/services/gateway/internal/directory"
)

const alice = "a11ce000-0000-4000-8000-000000000001"

func workspaceID(n int) string { return fmt.Sprintf("0b4f3c1e-0000-4000-8000-%012d", n) }

type membership struct{ WorkspaceID, Role string }

// fakes holds what the fake Membership and Account answer about Alice, and the batches of names Account was asked.
type fakes struct {
	memberships       []membership
	invitations       []membership
	names             map[string]string // a workspace without a name is deleted in Account
	main              string
	membershipFails   bool
	namesFail         bool
	mainFails         bool
	answers           string // "no list" answers 200 with no list, "unknown user" and "plain 404" a 404 for the main workspace
	batches           [][]string
	accountWasReached bool
}

func (f *fakes) membership(t *testing.T) *httptest.Server {
	return f.serve(t, func(w http.ResponseWriter, r *http.Request) {
		if f.membershipFails || r.URL.Path != "/internal/v1/users/"+alice+"/workspaces" {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		if f.answers == "no list from Membership" {
			_, _ = w.Write([]byte("{}"))
			return
		}
		if f.answers == "no workspaceId from Membership" {
			_, _ = w.Write([]byte(`{"workspaces":[{"role":"Admin"}]}`))
			return
		}
		workspaces := []map[string]string{}
		for _, m := range f.memberships {
			workspaces = append(workspaces, map[string]string{"workspaceId": m.WorkspaceID, "role": m.Role})
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"workspaces": workspaces, "invitations": f.invitations})
	})
}

func (f *fakes) account(t *testing.T) *httptest.Server {
	return f.serve(t, func(w http.ResponseWriter, r *http.Request) {
		f.accountWasReached = true
		switch {
		case r.URL.Path == "/internal/v1/workspaces" && f.answers == "no list from Account":
			_, _ = w.Write([]byte("{}"))
		case r.URL.Path == "/internal/v1/workspaces" && f.answers == "no workspaceId from Account":
			_, _ = w.Write([]byte(`{"workspaces":[{"name":"Alice"}]}`))
		case r.URL.Path == "/internal/v1/users/"+alice+"/main-workspace" && f.answers == "unknown user":
			w.Header().Set("Content-Type", "application/problem+json")
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"title":"No such user","status":404}`))
		case r.URL.Path == "/internal/v1/users/"+alice+"/main-workspace" && f.answers == "plain 404":
			http.NotFound(w, r)
		case r.URL.Path == "/internal/v1/workspaces" && !f.namesFail:
			ids := r.URL.Query()["id"]
			f.batches = append(f.batches, ids)
			workspaces := []map[string]string{}
			for _, id := range ids {
				if name, ok := f.names[id]; ok {
					workspaces = append(workspaces, map[string]string{"workspaceId": id, "name": name})
				}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"workspaces": workspaces})
		case r.URL.Path == "/internal/v1/users/"+alice+"/main-workspace" && !f.mainFails:
			main := map[string]string{}
			if f.main != "" {
				main["workspaceId"] = f.main
			}
			_ = json.NewEncoder(w).Encode(main)
		default:
			w.WriteHeader(http.StatusServiceUnavailable)
		}
	})
}

func (f *fakes) serve(t *testing.T, handle http.HandlerFunc) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		handle(w, r)
	}))
	t.Cleanup(srv.Close)
	return srv
}

type entry struct {
	WorkspaceID string `json:"workspaceId"`
	Name        string `json:"name"`
	Role        string `json:"role"`
	Main        bool   `json:"main"`
}

// get asks the directory of Alice, as the gateway does once her token is checked.
func get(t *testing.T, f *fakes) (int, []entry) {
	t.Helper()
	dir, err := directory.New(f.membership(t).URL, http.DefaultClient, f.account(t).URL, http.DefaultClient, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, "/v1/directory", nil)
	req.Header.Set("X-User-Id", alice)
	rec := httptest.NewRecorder()
	dir.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		return rec.Code, nil
	}
	var body struct{ Workspaces []entry }
	if err := json.NewDecoder(rec.Body).Decode(&body); err != nil || body.Workspaces == nil {
		t.Fatalf("body %q: %v", rec.Body, err)
	}
	return rec.Code, body.Workspaces
}

func TestDirectoryJoinsTheMembershipsWithTheirNamesAndMarksTheMain(t *testing.T) {
	f := &fakes{
		memberships: []membership{{workspaceID(1), "Admin"}, {workspaceID(2), "Editor"}},
		names:       map[string]string{workspaceID(1): "Alice", workspaceID(2): "Product"},
		main:        workspaceID(2),
	}

	_, workspaces := get(t, f)

	want := []entry{{workspaceID(1), "Alice", "Admin", false}, {workspaceID(2), "Product", "Editor", true}}
	if !slices.Equal(workspaces, want) {
		t.Fatalf("directory %+v, want %+v", workspaces, want)
	}
}

func TestInvitationsDoNotGrantMembership(t *testing.T) {
	f := &fakes{invitations: []membership{{workspaceID(1), "Viewer"}, {workspaceID(2), "Editor"}}, names: map[string]string{workspaceID(1): "Studio"}}
	dir, err := directory.New(f.membership(t).URL, http.DefaultClient, f.account(t).URL, http.DefaultClient, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, "/v1/directory", nil)
	req.Header.Set("X-User-Id", alice)
	rec := httptest.NewRecorder()
	dir.ServeHTTP(rec, req)
	var body directory.Directory
	if err := json.NewDecoder(rec.Body).Decode(&body); err != nil || len(body.Workspaces) != 0 || body.Invitations == nil || len(*body.Invitations) != 1 {
		t.Fatalf("directory %s: %v", rec.Body, err)
	}
	got := (*body.Invitations)[0]
	if got.InviteeId.String() != alice || got.WorkspaceId.String() != workspaceID(1) || got.Name != "Studio" || got.Role != "Viewer" {
		t.Errorf("invitation %+v", got)
	}
}

func TestEmptyDirectoryAsksNothingOfAccount(t *testing.T) {
	f := &fakes{main: workspaceID(1)}

	code, workspaces := get(t, f)

	if code != http.StatusOK || len(workspaces) != 0 || f.accountWasReached {
		t.Fatalf("status %d, directory %+v, Account reached %v", code, workspaces, f.accountWasReached)
	}
}

func TestMainWorkspaceTheUserNoLongerBelongsToIsNotMarked(t *testing.T) {
	f := &fakes{
		memberships: []membership{{workspaceID(1), "Viewer"}},
		names:       map[string]string{workspaceID(1): "Alice", workspaceID(2): "Lost"},
		main:        workspaceID(2),
	}

	_, workspaces := get(t, f)

	if want := []entry{{workspaceID(1), "Alice", "Viewer", false}}; !slices.Equal(workspaces, want) {
		t.Fatalf("directory %+v, want %+v", workspaces, want)
	}
}

func TestWorkspaceDeletedInAccountIsLeftOut(t *testing.T) {
	f := &fakes{
		memberships: []membership{{workspaceID(1), "Admin"}, {workspaceID(2), "Admin"}},
		names:       map[string]string{workspaceID(2): "Product"},
		main:        workspaceID(1),
	}

	_, workspaces := get(t, f)

	if want := []entry{{workspaceID(2), "Product", "Admin", false}}; !slices.Equal(workspaces, want) {
		t.Fatalf("directory %+v, want %+v", workspaces, want)
	}
}

func TestNamesAreAskedInBatchesOfAtMostAHundred(t *testing.T) {
	f := &fakes{names: map[string]string{}}
	for n := range 201 {
		f.memberships = append(f.memberships, membership{workspaceID(n), "Editor"})
		f.names[workspaceID(n)] = fmt.Sprint("W", n)
	}

	_, workspaces := get(t, f)

	sizes := []int{}
	for _, batch := range f.batches {
		sizes = append(sizes, len(batch))
	}
	if len(workspaces) != 201 || !slices.Equal(sizes, []int{100, 100, 1}) {
		t.Fatalf("%d workspaces, batches of %v", len(workspaces), sizes)
	}
}

func TestDirectoryFailsWhenAServiceDoesNotAnswer(t *testing.T) {
	for name, fail := range map[string]func(*fakes){
		"Membership":                      func(f *fakes) { f.membershipFails = true },
		"Account, for the names":          func(f *fakes) { f.namesFail = true },
		"Account, for the main workspace": func(f *fakes) { f.mainFails = true },
		"Membership, with no list":        func(f *fakes) { f.answers = "no list from Membership" },
		"Account, with no list":           func(f *fakes) { f.answers = "no list from Account" },
		"Account, with a 404 of no route": func(f *fakes) { f.answers = "plain 404" },
		"Membership, with no role":        func(f *fakes) { f.memberships[0].Role = "" },
		"Account, with no name":           func(f *fakes) { f.names[workspaceID(1)] = "" },
		"Membership, with no workspace":   func(f *fakes) { f.answers = "no workspaceId from Membership" },
		"Account, with no workspace":      func(f *fakes) { f.answers = "no workspaceId from Account" },
	} {
		t.Run(name, func(t *testing.T) {
			f := &fakes{
				memberships: []membership{{workspaceID(1), "Admin"}},
				names:       map[string]string{workspaceID(1): "Alice"},
			}
			fail(f)

			if code, workspaces := get(t, f); code != http.StatusServiceUnavailable {
				t.Fatalf("status %d, directory %+v", code, workspaces)
			}
		})
	}
}

func TestUserAccountDoesNotKnowHasNoMainWorkspace(t *testing.T) {
	f := &fakes{
		memberships: []membership{{workspaceID(1), "Admin"}},
		names:       map[string]string{workspaceID(1): "Alice"},
		answers:     "unknown user",
	}

	code, workspaces := get(t, f)

	if want := []entry{{workspaceID(1), "Alice", "Admin", false}}; code != http.StatusOK || !slices.Equal(workspaces, want) {
		t.Fatalf("status %d, directory %+v, want %+v", code, workspaces, want)
	}
}

// The answers that the gateway expects of Membership and Account, in their api/contracts/gateway/, compose the directory of the user they are about.
func TestTheContractsWithMembershipAndAccount(t *testing.T) {
	t.Parallel()
	workspaces, memberships := answer(t, "../../../membership/api/contracts/gateway/get-user-workspaces.json")
	names, named := answer(t, "../../../account/api/contracts/gateway/get-workspace-names.json")
	main, mainOne := answer(t, "../../../account/api/contracts/gateway/get-main-workspace.json")
	membershipOf := memberships["workspaces"].([]any)[0].(map[string]any)
	want := []entry{{
		WorkspaceID: membershipOf["workspaceId"].(string),
		Name:        named["workspaces"].([]any)[0].(map[string]any)["name"].(string),
		Role:        membershipOf["role"].(string),
		Main:        mainOne["workspaceId"] == membershipOf["workspaceId"],
	}}

	dir, err := directory.New(contracttest.Stub(t, workspaces).URL, http.DefaultClient, contracttest.Stub(t, names, main).URL, http.DefaultClient, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, "/v1/directory", nil)
	// The user of the examples.
	req.Header.Set("X-User-Id", "0b9a6c1e-6f0d-4c7a-9a43-2f1d5e8b7c10")
	rec := httptest.NewRecorder()
	dir.ServeHTTP(rec, req)
	var body struct{ Workspaces []entry }
	if err := json.NewDecoder(rec.Body).Decode(&body); rec.Code != http.StatusOK || err != nil || !slices.Equal(body.Workspaces, want) {
		t.Errorf("status %d with %+v (%v), want 200 with %+v", rec.Code, body.Workspaces, err, want)
	}
}

// For a member whom Account does not know: the 404 that the gateway expects of Account, for the main workspace, leaves every workspace of the directory not the main one.
func TestTheContractsOfAUserAccountDoesNotKnow(t *testing.T) {
	t.Parallel()
	workspaces, memberships := answer(t, "../../../membership/api/contracts/gateway/get-user-workspaces-viewer.json")
	names, named := answer(t, "../../../account/api/contracts/gateway/get-workspace-names.json")
	main, _ := answer(t, "../../../account/api/contracts/gateway/get-main-workspace-unknown-user.json")
	membershipOf := memberships["workspaces"].([]any)[0].(map[string]any)
	want := []entry{{
		WorkspaceID: membershipOf["workspaceId"].(string),
		Name:        named["workspaces"].([]any)[0].(map[string]any)["name"].(string),
		Role:        membershipOf["role"].(string),
		Main:        false,
	}}

	dir, err := directory.New(contracttest.Stub(t, workspaces).URL, http.DefaultClient, contracttest.Stub(t, names, main).URL, http.DefaultClient, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, "/v1/directory", nil)
	// The user of the examples.
	req.Header.Set("X-User-Id", "8e9f0a1b-2c3d-4e5f-9a6b-7c8d9e0f1a2b")
	rec := httptest.NewRecorder()
	dir.ServeHTTP(rec, req)
	var body struct{ Workspaces []entry }
	if err := json.NewDecoder(rec.Body).Decode(&body); rec.Code != http.StatusOK || err != nil || !slices.Equal(body.Workspaces, want) {
		t.Errorf("status %d with %+v (%v), want 200 with %+v", rec.Code, body.Workspaces, err, want)
	}
}

// answer reads the query example of file, with the body of its answer.
func answer(t *testing.T, file string) (contracttest.Example, map[string]any) {
	t.Helper()
	example := contracttest.Examples(t, file)[0]
	return example, example.Query.Response.Body.(map[string]any)
}
