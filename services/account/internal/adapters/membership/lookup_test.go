package membership_test

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"slices"
	"testing"
	"time"

	"github.com/Bending-Forks/gotion/packages/chassis/contracttest"
	"github.com/Bending-Forks/gotion/packages/chassis/queryclient"
	"github.com/Bending-Forks/gotion/services/account/internal/adapters/membership"
	"github.com/Bending-Forks/gotion/services/account/internal/app"
	"github.com/Bending-Forks/gotion/services/account/internal/domain"
)

const (
	workspace domain.WorkspaceID = "7c1e2d3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f"
	alice     domain.UserID      = "0b9a6c1e-6f0d-4c7a-9a43-2f1d5e8b7c10"
)

// roleOf asks the Membership at server through the query client that main gives the adapter, with a short timeout.
func roleOf(t *testing.T, server string) (domain.Role, error) {
	t.Helper()
	lookup, err := membership.NewLookup(server, queryclient.New(100*time.Millisecond, "membership"))
	if err != nil {
		t.Fatal(err)
	}
	return lookup.RoleOf(t.Context(), workspace, alice)
}

// answering is a Membership that answers the role of alice in workspace with status and body, of type contentType.
func answering(t *testing.T, status int, contentType, body string) string {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/v1/workspaces/"+string(workspace)+"/members/"+string(alice)+"/role" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", contentType)
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(server.Close)
	return server.URL
}

func TestTheRoleOfAMember(t *testing.T) {
	t.Parallel()
	if role, err := roleOf(t, answering(t, http.StatusOK, "application/json", `{"role":"Admin"}`)); err != nil || role != domain.Admin {
		t.Errorf("RoleOf = %q, %v; want Admin", role, err)
	}
}

func TestNoRoleOfANonMemberAnswersAsAWorkspaceThatDoesNotExist(t *testing.T) {
	t.Parallel()
	if role, err := roleOf(t, answering(t, http.StatusNotFound, "application/problem+json", `{"title":"Not Found","status":404}`)); !errors.Is(err, domain.ErrWorkspaceNotFound) {
		t.Errorf("RoleOf = %q, %v; want ErrWorkspaceNotFound", role, err)
	}
}

func TestMembershipThatDoesNotAnswerIsUnavailable(t *testing.T) {
	t.Parallel()
	slow := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-time.After(5 * time.Second):
		}
	}))
	t.Cleanup(slow.Close)
	unreachable := httptest.NewServer(http.NotFoundHandler())
	unreachable.Close()

	for _, tc := range []struct{ name, server string }{
		{"a failing Membership", answering(t, http.StatusInternalServerError, "text/plain", "down")},
		{"a slow Membership", slow.URL},
		{"an unreachable Membership", unreachable.URL},
		{"an answer without a role", answering(t, http.StatusOK, "application/json", `{}`)},
		{"a role Membership does not have", answering(t, http.StatusOK, "application/json", `{"role":"Owner"}`)},
		{"a 404 that is not a problem, as from a wrong MEMBERSHIP_URL", answering(t, http.StatusNotFound, "text/plain", "404 page not found")},
		{"a 404 whose JSON is not the problem of the specification", answering(t, http.StatusNotFound, "application/json", `{}`)},
		{"an answer outside the specification", answering(t, http.StatusConflict, "application/problem+json", `{"title":"Conflict","status":409}`)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if role, err := roleOf(t, tc.server); !errors.Is(err, app.ErrUnavailable) {
				t.Errorf("RoleOf = %q, %v; want ErrUnavailable", role, err)
			}
		})
	}
}

// The answers Account expects of Membership, in its api/contracts/account/: the role of a member, and the 404 of a user who is not one.
func TestTheContractWithMembership(t *testing.T) {
	t.Parallel()
	path := regexp.MustCompile(`^/internal/v1/workspaces/([^/]+)/members/([^/]+)/role$`)
	for _, example := range contracttest.Examples(t, "../../../../membership/api/contracts/account/get-role*.json") {
		t.Run(example.Name, func(t *testing.T) {
			t.Parallel()
			ids := path.FindStringSubmatch(example.Query.Request.Path)
			if ids == nil {
				t.Fatalf("the example asks %s, not the role of a member", example.Query.Request.Path)
			}
			lookup, err := membership.NewLookup(contracttest.Stub(t, example).URL, queryclient.New(time.Second, "membership"))
			if err != nil {
				t.Fatal(err)
			}
			role, err := lookup.RoleOf(t.Context(), domain.WorkspaceID(ids[1]), domain.UserID(ids[2]))
			if example.Query.Response.Status == http.StatusNotFound {
				if !errors.Is(err, domain.ErrWorkspaceNotFound) {
					t.Errorf("RoleOf = %q, %v; want %v", role, err, domain.ErrWorkspaceNotFound)
				}
				return
			}
			if want := example.Query.Response.Body.(map[string]any)["role"]; err != nil || string(role) != want {
				t.Errorf("RoleOf = %q, %v; want %v", role, err, want)
			}
		})
	}
}

// The fellows Account expects of Membership, in its api/contracts/account/: those among the users asked.
func TestTheContractOfTheFellowsWithMembership(t *testing.T) {
	t.Parallel()
	path := regexp.MustCompile(`^/internal/v1/users/([^/?]+)/fellows\?(.+)$`)
	for _, example := range contracttest.Examples(t, "../../../../membership/api/contracts/account/find-fellows*.json") {
		t.Run(example.Name, func(t *testing.T) {
			t.Parallel()
			parts := path.FindStringSubmatch(example.Query.Request.Path)
			if parts == nil {
				t.Fatalf("the example asks %s, not the fellows of a user", example.Query.Request.Path)
			}
			query, err := url.ParseQuery(parts[2])
			if err != nil {
				t.Fatal(err)
			}
			var among []domain.UserID
			for _, id := range query["userId"] {
				among = append(among, domain.UserID(id))
			}
			lookup, err := membership.NewLookup(contracttest.Stub(t, example).URL, queryclient.New(time.Second, "membership"))
			if err != nil {
				t.Fatal(err)
			}
			got, err := lookup.FellowsAmong(t.Context(), domain.UserID(parts[1]), among)
			var want []domain.UserID
			for _, f := range example.Query.Response.Body.(map[string]any)["fellows"].([]any) {
				want = append(want, domain.UserID(f.(map[string]any)["userId"].(string)))
			}
			if err != nil || !slices.Equal(got, want) {
				t.Errorf("FellowsAmong = %v, %v; want %v", got, err, want)
			}
		})
	}
}

func TestFellowsOfAMembershipThatDoesNotAnswerAreUnavailable(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct{ name, status, body string }{
		{"a failing Membership", "500", `down`},
		{"an answer without the fellows", "200", `{}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				if tc.status == "500" {
					w.WriteHeader(http.StatusInternalServerError)
				}
				_, _ = w.Write([]byte(tc.body))
			}))
			t.Cleanup(server.Close)
			lookup, err := membership.NewLookup(server.URL, queryclient.New(100*time.Millisecond, "membership"))
			if err != nil {
				t.Fatal(err)
			}
			if got, err := lookup.FellowsAmong(t.Context(), alice, []domain.UserID{"5d2f8e4a-1c3b-4e6f-8a9d-7b0c2e4f6a81"}); !errors.Is(err, app.ErrUnavailable) {
				t.Errorf("FellowsAmong = %v, %v; want ErrUnavailable", got, err)
			}
		})
	}
}
