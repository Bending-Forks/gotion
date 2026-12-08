package account_test

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

	"github.com/Bending-Forks/gotion/packages/chassis/contracttest"
	"github.com/Bending-Forks/gotion/packages/chassis/queryclient"
	"github.com/Bending-Forks/gotion/services/membership/internal/adapters/account"
	"github.com/Bending-Forks/gotion/services/membership/internal/app"
	"github.com/Bending-Forks/gotion/services/membership/internal/domain"
)

const (
	bob   domain.UserID = "5d2f8e4a-1c3b-4e6f-8a9d-7b0c2e4f6a81"
	email string        = "bob@example.com"
)

// findByEmail asks the Account at server through the query client that main gives the adapter, with a short timeout.
func findByEmail(t *testing.T, server string) (domain.UserID, error) {
	t.Helper()
	lookup, err := account.NewLookup(server, queryclient.New(100*time.Millisecond, "account"))
	if err != nil {
		t.Fatal(err)
	}
	return lookup.FindByEmail(t.Context(), email)
}

// answering is an Account that answers the user of email with status and body, of type contentType.
func answering(t *testing.T, status int, contentType, body string) string {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/v1/users" || r.URL.Query().Get("email") != email {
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

func TestTheUserOfARegisteredAddress(t *testing.T) {
	t.Parallel()
	if user, err := findByEmail(t, answering(t, http.StatusOK, "application/json", `{"userId":"`+string(bob)+`"}`)); err != nil || user != bob {
		t.Errorf("FindByEmail = %q, %v; want Bob", user, err)
	}
}

func TestAnAddressNobodyRegistered(t *testing.T) {
	t.Parallel()
	if user, err := findByEmail(t, answering(t, http.StatusNotFound, "application/problem+json", `{"title":"Not Found","status":404}`)); !errors.Is(err, app.ErrNotRegistered) {
		t.Errorf("FindByEmail = %q, %v; want ErrNotRegistered", user, err)
	}
}

func TestAccountThatDoesNotAnswerIsUnavailable(t *testing.T) {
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
		{"a failing Account", answering(t, http.StatusInternalServerError, "text/plain", "down")},
		{"a slow Account", slow.URL},
		{"an unreachable Account", unreachable.URL},
		{"an answer without a user", answering(t, http.StatusOK, "application/json", `{}`)},
		{"a user that is not a UUID", answering(t, http.StatusOK, "application/json", `{"userId":"bob"}`)},
		{"a 404 that is not a problem, as from a wrong ACCOUNT_URL", answering(t, http.StatusNotFound, "text/plain", "404 page not found")},
		{"a 404 whose JSON is not the problem of the specification", answering(t, http.StatusNotFound, "application/json", `{}`)},
		{"a 404 problem without its title", answering(t, http.StatusNotFound, "application/problem+json", `{"status":404}`)},
		{"an answer outside the specification", answering(t, http.StatusConflict, "application/problem+json", `{"title":"Conflict","status":409}`)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if user, err := findByEmail(t, tc.server); !errors.Is(err, app.ErrUnavailable) {
				t.Errorf("FindByEmail = %q, %v; want ErrUnavailable", user, err)
			}
		})
	}
}

// The answers Membership expects of Account, in its api/contracts/membership/: the user of a registered address, and the 404 of an address nobody registered.
func TestTheContractWithAccount(t *testing.T) {
	t.Parallel()
	for _, example := range contracttest.Examples(t, "../../../../account/api/contracts/membership/find-user-by-email*.json") {
		t.Run(example.Name, func(t *testing.T) {
			t.Parallel()
			path, err := url.Parse(example.Query.Request.Path)
			if err != nil || path.Path != "/internal/v1/users" {
				t.Fatalf("the example asks %s, not the user of an address", example.Query.Request.Path)
			}
			lookup, err := account.NewLookup(contracttest.Stub(t, example).URL, queryclient.New(time.Second, "account"))
			if err != nil {
				t.Fatal(err)
			}
			user, err := lookup.FindByEmail(t.Context(), path.Query().Get("email"))
			if example.Query.Response.Status == http.StatusNotFound {
				if !errors.Is(err, app.ErrNotRegistered) {
					t.Errorf("FindByEmail = %q, %v; want ErrNotRegistered", user, err)
				}
				return
			}
			if want := example.Query.Response.Body.(map[string]any)["userId"]; err != nil || string(user) != want {
				t.Errorf("FindByEmail = %q, %v; want %v", user, err, want)
			}
		})
	}
}
