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
	"github.com/jackc/pgx/v5"

	"github.com/Bending-Forks/gotion/packages/chassis/postgres/postgrestest"
	pg "github.com/Bending-Forks/gotion/services/membership/internal/adapters/postgres"
	"github.com/Bending-Forks/gotion/services/membership/internal/adapters/rest"
	"github.com/Bending-Forks/gotion/services/membership/internal/domain"
	"github.com/Bending-Forks/gotion/services/membership/migrations"
)

const (
	alice    = "0b9a6c1e-6f0d-4c7a-9a43-2f1d5e8b7c10"
	bob      = "5d2f8e4a-1c3b-4e6f-8a9d-7b0c2e4f6a81"
	carol    = "8e9f0a1b-2c3d-4e5f-9a6b-7c8d9e0f1a2b"
	archive  = "1f2e3d4c-5b6a-4789-8a0b-c1d2e3f4a5b6"
	research = "7c1e2d3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f"
	missing  = "9e8d7c6b-5a49-4382-9170-6f5e4d3c2b1a"
)

// api is the API of Membership on a database of its own, which holds memberships.
func api(t *testing.T, memberships ...*domain.WorkspaceMembership) http.Handler {
	t.Helper()
	pool := postgrestest.Open(t, migrations.FS)
	store := pg.NewStore(pool)
	for _, membership := range memberships {
		if err := pgx.BeginFunc(t.Context(), pool, func(tx pgx.Tx) error {
			ctx, err := pg.WithTransaction(t.Context(), tx, membership.Workspace())
			if err != nil {
				return err
			}
			return store.Save(ctx, membership)
		}); err != nil {
			t.Fatal(err)
		}
	}
	handlers, err := newAPI(pool, accountStub(t))
	if err != nil {
		t.Fatal(err)
	}
	return rest.NewHandler(handlers, slog.New(slog.DiscardHandler))
}

// accountStub is an Account where each user of queries_test.go and members_test.go registered <name>@example.com, and which fails for down@example.com; it returns its URL.
func accountStub(t *testing.T) string {
	t.Helper()
	users := map[string]string{"alice@example.com": alice, "bob@example.com": bob, "carol@example.com": carol, "dave@example.com": dave}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		email := r.URL.Query().Get("email")
		user, ok := users[email]
		switch {
		case r.URL.Path != "/internal/v1/users":
			http.NotFound(w, r)
		case email == "down@example.com":
			http.Error(w, "down", http.StatusInternalServerError)
		case !ok:
			w.Header().Set("Content-Type", "application/problem+json")
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"title":"Not Found","status":404}`))
		default:
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"userId":"` + user + `"}`))
		}
	}))
	t.Cleanup(server.Close)
	return server.URL
}

// call sends h a request as user, with body as JSON; an empty user or body is left out.
func call(t *testing.T, h http.Handler, method, path, user, body string) response {
	t.Helper()
	req := httptest.NewRequestWithContext(t.Context(), method, path, strings.NewReader(body))
	if user != "" {
		req.Header.Set("X-User-Id", user)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	r := response{status: rec.Code, contentType: rec.Header().Get("Content-Type"), raw: rec.Body.String()}
	if rec.Body.Len() > 0 {
		if err := json.Unmarshal(rec.Body.Bytes(), &r.body); err != nil {
			t.Fatalf("%s %s: %v in %s", method, path, err, rec.Body)
		}
	}
	return r
}

// queries asks the API where Alice is an Admin of both workspaces, Bob a Viewer of research and an Editor of archive.
func queries(t *testing.T) func(t *testing.T, path string) response {
	t.Helper()
	h := api(t,
		domain.RestoreWorkspaceMembership(research, []domain.Member{{User: alice, Role: domain.Admin}, {User: bob, Role: domain.Viewer}}),
		domain.RestoreWorkspaceMembership(archive, []domain.Member{{User: alice, Role: domain.Admin}, {User: bob, Role: domain.Editor}}),
	)
	return func(t *testing.T, path string) response {
		t.Helper()
		return call(t, h, http.MethodGet, path, "", "")
	}
}

type response struct {
	status           int
	contentType, raw string
	body             map[string]any
}

func TestQueriesOfTheOtherServices(t *testing.T) {
	t.Parallel()
	get := queries(t)
	for _, tc := range []struct {
		name, path string
		status     int
		want       string
	}{
		{"the role of a member", "/internal/v1/workspaces/" + research + "/members/" + bob + "/role", http.StatusOK, `{"role":"Viewer"}`},
		{"the members among a set of users", "/internal/v1/workspaces/" + research + "/members?userId=" + carol + "&userId=" + alice, http.StatusOK, fmt.Sprintf(`{"members":[{"userId":%q,"role":"Admin"}]}`, alice)},
		{"no member among users outside the workspace", "/internal/v1/workspaces/" + research + "/members?userId=" + carol, http.StatusOK, `{"members":[]}`},
		{"the workspaces of a user, with the role in each", "/internal/v1/users/" + bob + "/workspaces", http.StatusOK, fmt.Sprintf(`{"workspaces":[{"workspaceId":%q,"role":"Editor"},{"workspaceId":%q,"role":"Viewer"}]}`, archive, research)},
		{"no workspace for a user of none", "/internal/v1/users/" + carol + "/workspaces", http.StatusOK, `{"workspaces":[]}`},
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

func TestAWorkspaceThatDoesNotExistAnswersAsOneTheUserIsNotAMemberOf(t *testing.T) {
	t.Parallel()
	get := queries(t)
	for _, tc := range []struct {
		name, notMember, missing string
		status                   int
	}{
		{"the role", "/internal/v1/workspaces/" + research + "/members/" + carol + "/role", "/internal/v1/workspaces/" + missing + "/members/" + carol + "/role", http.StatusNotFound},
		{"the members", "/internal/v1/workspaces/" + research + "/members?userId=" + carol, "/internal/v1/workspaces/" + missing + "/members?userId=" + carol, http.StatusOK},
	} {
		t.Run(tc.name, func(t *testing.T) {
			notMember, missing := get(t, tc.notMember), get(t, tc.missing)
			if notMember.status != tc.status || notMember.status != missing.status || notMember.contentType != missing.contentType || notMember.raw != missing.raw {
				t.Errorf("not a member: %d %s %s, no workspace: %d %s %s, want the same answer, byte for byte, with status %d", notMember.status, notMember.contentType, notMember.raw, missing.status, missing.contentType, missing.raw, tc.status)
			}
		})
	}
}

func TestQueriesOutsideTheSpecificationAreRefused(t *testing.T) {
	t.Parallel()
	get := queries(t)
	many := make([]string, 101)
	for i := range many {
		many[i] = "userId=" + uuid.NewString()
	}
	for _, tc := range []struct{ name, path string }{
		{"more than 100 users", "/internal/v1/workspaces/" + research + "/members?" + strings.Join(many, "&")},
		{"no user", "/internal/v1/workspaces/" + research + "/members"},
		{"a user that is not a UUID", "/internal/v1/workspaces/" + research + "/members?userId=bob"},
		{"a workspace that is not a UUID", "/internal/v1/workspaces/research/members/" + bob + "/role"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if r := get(t, tc.path); r.status != http.StatusBadRequest {
				t.Errorf("status %d with %v, want 400", r.status, r.body)
			}
		})
	}
}
