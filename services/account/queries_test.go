package main

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/Bending-Forks/gotion/services/account/internal/adapters/password"
	"github.com/Bending-Forks/gotion/services/account/internal/adapters/rest"
	"github.com/Bending-Forks/gotion/services/account/internal/testdb"
)

const (
	alice    = "0b9a6c1e-6f0d-4c7a-9a43-2f1d5e8b7c10"
	bob      = "5d2f8e4a-1c3b-4e6f-8a9d-7b0c2e4f6a81"
	carol    = "8e9f0a1b-2c3d-4e5f-9a6b-7c8d9e0f1a2b"
	archive  = "1f2e3d4c-5b6a-4789-8a0b-c1d2e3f4a5b6"
	research = "7c1e2d3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f"
	teaching = "3a4b5c6d-7e8f-4a0b-9c1d-2e3f4a5b6c7d"
	missing  = "9e8d7c6b-5a49-4382-9170-6f5e4d3c2b1a"
)

// queries is the API of Account on a database of its own, where Alice has opened Research, Bob has opened no workspace, and Archive is deleted.
func queries(t *testing.T) func(t *testing.T, path string) response {
	t.Helper()
	pool := testdb.Open(t)
	for _, seed := range []struct {
		sql  string
		args []any
	}{
		{"INSERT INTO workspaces (workspace_id, name, deleted) VALUES ($1, 'Research', false), ($2, 'Teaching', false), ($3, 'Archive', true)", []any{research, teaching, archive}},
		{"INSERT INTO users (user_id, email, password_hash, main_workspace_id) VALUES ($1, 'alice@example.com', 'hash', $2), ($3, 'bob@example.com', 'hash', NULL)", []any{alice, research, bob}},
	} {
		if _, err := pool.Exec(t.Context(), seed.sql, seed.args...); err != nil {
			t.Fatal(err)
		}
	}
	logger := slog.New(slog.DiscardHandler)
	api := rest.NewHandler(newAPI(pool, password.Argon2id{}, newFirstWorkspace(pool), logger), http.NewServeMux(), logger)
	return func(t *testing.T, path string) response {
		t.Helper()
		rec := httptest.NewRecorder()
		api.ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), http.MethodGet, path, nil))
		r := response{status: rec.Code}
		if err := json.Unmarshal(rec.Body.Bytes(), &r.body); err != nil {
			t.Fatalf("GET %s: %v in %s", path, err, rec.Body)
		}
		return r
	}
}

type response struct {
	status int
	body   map[string]any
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
