package membership_test

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/Bending-Forks/gotion/packages/chassis/contracttest"
	"github.com/Bending-Forks/gotion/packages/chassis/queryclient"
	"github.com/Bending-Forks/gotion/services/discussion/internal/adapters/membership"
	"github.com/Bending-Forks/gotion/services/discussion/internal/app"
	"github.com/Bending-Forks/gotion/services/discussion/internal/domain"
)

const (
	workspace domain.WorkspaceID = "7c1e2d3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f"
	alice     domain.UserID      = "0b9a6c1e-6f0d-4c7a-9a43-2f1d5e8b7c10"
	carol     domain.UserID      = "8e9f0a1b-2c3d-4e5f-9a6b-7c8d9e0f1a2b"
)

// members asks the Membership at server through the query client that main gives the adapter, with a short timeout.
func members(t *testing.T, server string) ([]domain.UserID, error) {
	t.Helper()
	lookup, err := membership.NewLookup(server, queryclient.New(100*time.Millisecond, "membership"))
	if err != nil {
		t.Fatal(err)
	}
	return lookup.Members(t.Context(), workspace, []domain.UserID{alice, carol})
}

func TestMembersOfAWorkspace(t *testing.T) {
	t.Parallel()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"members":[{"userId":%q,"role":"Viewer"}]}`, alice)
	}))
	t.Cleanup(server.Close)
	if got, err := members(t, server.URL); err != nil || !slices.Equal(got, []domain.UserID{alice}) {
		t.Errorf("Members = %v, %v; want only alice, since Membership denies carol", got, err)
	}
}

func TestMembershipThatDoesNotAnswerIsUnavailable(t *testing.T) {
	t.Parallel()
	failing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "down", http.StatusInternalServerError)
	}))
	t.Cleanup(failing.Close)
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
		{"a failing Membership", failing.URL},
		{"a slow Membership", slow.URL},
		{"an unreachable Membership", unreachable.URL},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got, err := members(t, tc.server); !errors.Is(err, app.ErrUnavailable) {
				t.Errorf("Members = %v, %v; want ErrUnavailable", got, err)
			}
		})
	}
}

func TestMembershipAnswerOutsideItsSpecificationIsUnavailable(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct{ name, body string }{
		{"no list of members", `{}`},
		{"a member without a user", `{"members":[{"role":"Viewer"}]}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_, _ = fmt.Fprint(w, tc.body)
			}))
			t.Cleanup(server.Close)
			if got, err := members(t, server.URL); !errors.Is(err, app.ErrUnavailable) {
				t.Errorf("Members = %v, %v; want ErrUnavailable", got, err)
			}
		})
	}
}

// The answer that Discussion expects of Membership, in its api/contracts/discussion/, reads as the members it lists.
func TestTheContractWithMembership(t *testing.T) {
	t.Parallel()
	example := contracttest.Examples(t, "../../../../membership/api/contracts/discussion/find-members.json")[0]
	asked, err := url.Parse(example.Query.Request.Path)
	if err != nil {
		t.Fatal(err)
	}
	asks := strings.TrimSuffix(strings.TrimPrefix(asked.Path, "/internal/v1/workspaces/"), "/members")
	var users, want []domain.UserID
	for _, u := range asked.Query()["userId"] {
		users = append(users, domain.UserID(u))
	}
	for _, m := range example.Query.Response.Body.(map[string]any)["members"].([]any) {
		want = append(want, domain.UserID(m.(map[string]any)["userId"].(string)))
	}
	lookup, err := membership.NewLookup(contracttest.Stub(t, example).URL, queryclient.New(time.Second, "membership"))
	if err != nil {
		t.Fatal(err)
	}
	if got, err := lookup.Members(t.Context(), domain.WorkspaceID(asks), users); err != nil || !slices.Equal(got, want) {
		t.Errorf("Members = %v, %v; want %v", got, err, want)
	}
}
