package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/google/uuid"
)

// queries asks the API of Account on a database of its own, seeded as newAccount says.
func queries(t *testing.T) func(t *testing.T, path string) response {
	t.Helper()
	a := newAccount(t)
	return func(t *testing.T, path string) response {
		t.Helper()
		return a.do(t, http.MethodGet, path, "", "")
	}
}

func TestQueriesOfTheOtherServices(t *testing.T) {
	t.Parallel()
	get := queries(t)
	for _, tc := range []struct {
		name, path string
		status     int
		want       string
	}{
		{"the user registered with an email address", "/internal/v1/users?email=alice@example.com", http.StatusOK, fmt.Sprintf(`{"userId":%q}`, alice)},
		{"the same user for the address in capitals", "/internal/v1/users?email=Alice@Example.com", http.StatusOK, fmt.Sprintf(`{"userId":%q}`, alice)},
		{"the names of a batch of workspaces", "/internal/v1/workspaces?id=" + teaching + "&id=" + research, http.StatusOK, fmt.Sprintf(`{"workspaces":[{"workspaceId":%q,"name":"Teaching"},{"workspaceId":%q,"name":"Research"}]}`, teaching, research)},
		{"no name for a deleted workspace or one that does not exist", "/internal/v1/workspaces?id=" + archive + "&id=" + missing, http.StatusOK, `{"workspaces":[]}`},
		{"the main workspace of a user", "/internal/v1/users/" + alice + "/main-workspace", http.StatusOK, fmt.Sprintf(`{"workspaceId":%q}`, research)},
		{"no main workspace for a user who has opened none", "/internal/v1/users/" + bob + "/main-workspace", http.StatusOK, `{}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var want map[string]any
			if err := json.Unmarshal([]byte(tc.want), &want); err != nil {
				t.Fatal(err)
			}
			if r := get(t, tc.path); r.status != tc.status || !reflect.DeepEqual(r.body, want) {
				t.Errorf("status %d with %v, want %d with %v", r.status, r.body, tc.status, want)
			}
		})
	}
}

func TestQueriesOfWhatAccountDoesNotKnow(t *testing.T) {
	t.Parallel()
	get := queries(t)
	for _, tc := range []struct{ name, path string }{
		{"an email address no user registered", "/internal/v1/users?email=carol@example.com"},
		{"an email address no user can register", "/internal/v1/users?email=Alice%20%3Calice@example.com%3E"},
		{"the main workspace of a user Account does not know", "/internal/v1/users/" + carol + "/main-workspace"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if r := get(t, tc.path); r.status != http.StatusNotFound || r.body["status"] != float64(http.StatusNotFound) {
				t.Errorf("status %d with %v, want 404 with a problem", r.status, r.body)
			}
		})
	}
}

func TestQueriesOutsideTheSpecificationAreRefused(t *testing.T) {
	t.Parallel()
	get := queries(t)
	many := make([]string, 101)
	for i := range many {
		many[i] = "id=" + uuid.NewString()
	}
	for _, tc := range []struct{ name, path string }{
		{"more than 100 workspaces", "/internal/v1/workspaces?" + strings.Join(many, "&")},
		{"no workspace", "/internal/v1/workspaces"},
		{"a workspace that is not a UUID", "/internal/v1/workspaces?id=research"},
		{"no email address", "/internal/v1/users"},
		{"a user that is not a UUID", "/internal/v1/users/alice/main-workspace"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if r := get(t, tc.path); r.status != http.StatusBadRequest {
				t.Errorf("status %d with %v, want 400", r.status, r.body)
			}
		})
	}
}
