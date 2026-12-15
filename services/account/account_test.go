package main

import (
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/Bending-Forks/gotion/packages/chassis/postgres/postgrestest"
	"github.com/Bending-Forks/gotion/packages/chassis/queryclient"
	"github.com/Bending-Forks/gotion/services/account/internal/adapters/membership"
	"github.com/Bending-Forks/gotion/services/account/internal/adapters/password"
	"github.com/Bending-Forks/gotion/services/account/internal/adapters/rest"
	"github.com/Bending-Forks/gotion/services/account/migrations"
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

// account is the API of Account on a database of its own, asking a stub of Membership.
type account struct {
	pool       *pgxpool.Pool
	api        http.Handler
	membership *membershipStub
}

// newAccount seeds the database with Research and Teaching, Archive already deleted, Alice, who has opened Research, and Bob, who has opened none.
// In Membership Alice is an Admin of every workspace, also of Missing, which Account does not know; Bob is an Editor and Carol a Viewer of Research.
func newAccount(t *testing.T) *account {
	t.Helper()
	pool := postgrestest.Open(t, migrations.FS)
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
	stub := &membershipStub{roles: map[[2]string]string{
		{research, alice}: "Admin", {teaching, alice}: "Admin", {archive, alice}: "Admin", {missing, alice}: "Admin",
		{research, bob}: "Editor", {research, carol}: "Viewer",
	}}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /internal/v1/workspaces/{workspaceId}/members/{memberId}/role", stub.role)
	mux.HandleFunc("GET /internal/v1/users/{userId}/fellows", stub.fellows)
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	members, err := membership.NewLookup(server.URL, queryclient.New(time.Second, "membership"))
	if err != nil {
		t.Fatal(err)
	}
	logger := slog.New(slog.DiscardHandler)
	// Queries and workspace commands never sign tokens.
	api := rest.NewHandler(newAPI(pool, password.Argon2id{}, newFirstWorkspace(pool), members, nil, prometheus.NewRegistry(), logger), logger)
	return &account{pool: pool, api: api, membership: stub}
}

type response struct {
	status int
	body   map[string]any
}

// do sends a request as user, when not empty, with body, when not empty, and returns the answer.
func (a *account) do(t *testing.T, method, path, user, body string) response {
	t.Helper()
	req := httptest.NewRequestWithContext(t.Context(), method, path, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if user != "" {
		req.Header.Set("X-User-Id", user)
	}
	rec := httptest.NewRecorder()
	a.api.ServeHTTP(rec, req)
	r := response{status: rec.Code}
	if rec.Body.Len() > 0 {
		if err := json.Unmarshal(rec.Body.Bytes(), &r.body); err != nil {
			t.Fatalf("%s %s: %v in %s", method, path, err, rec.Body)
		}
	}
	return r
}

type event struct {
	Type        string
	Version     int
	AggregateID string `json:"aggregateId"`
	Data        map[string]any
}

// events returns the events in the outbox, in the order they were written.
func (a *account) events(t *testing.T) []event {
	t.Helper()
	rows, err := a.pool.Query(t.Context(), `SELECT payload FROM watermill_outbox ORDER BY "offset"`)
	if err != nil {
		t.Fatal(err)
	}
	payloads, err := pgx.CollectRows(rows, pgx.RowTo[[]byte])
	if err != nil {
		t.Fatal(err)
	}
	events := make([]event, len(payloads))
	for i, payload := range payloads {
		// The Forwarder of Watermill wraps the message with the topic it goes to.
		var forwarded struct {
			Payload []byte `json:"payload"`
		}
		if err := json.Unmarshal(payload, &forwarded); err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(forwarded.Payload, &events[i]); err != nil {
			t.Fatal(err)
		}
	}
	return events
}

// workspace returns the name of the workspace and whether it is deleted.
func (a *account) workspace(t *testing.T, id string) (name string, deleted bool) {
	t.Helper()
	if err := a.pool.QueryRow(t.Context(), "SELECT name, deleted FROM workspaces WHERE workspace_id = $1", id).Scan(&name, &deleted); err != nil {
		t.Fatal(err)
	}
	return name, deleted
}

// mainWorkspace returns the main workspace of the user, empty when unset.
func mainWorkspace(t *testing.T, pool *pgxpool.Pool, user string) string {
	t.Helper()
	var main *string
	if err := pool.QueryRow(t.Context(), "SELECT main_workspace_id FROM users WHERE user_id = $1", user).Scan(&main); err != nil {
		t.Fatal(err)
	}
	if main == nil {
		return ""
	}
	return *main
}

// membershipStub answers the role query of Membership from roles, keyed by workspace and user, and 404 for anyone else; once down, it fails every call.
type membershipStub struct {
	mu    sync.Mutex
	roles map[[2]string]string
	down  bool
}

func (m *membershipStub) role(w http.ResponseWriter, r *http.Request) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.down {
		http.Error(w, "down", http.StatusInternalServerError)
		return
	}
	role, ok := m.roles[[2]string{r.PathValue("workspaceId"), r.PathValue("memberId")}]
	if !ok {
		w.Header().Set("Content-Type", "application/problem+json")
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"title":"Not Found","status":404}`))
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = w.Write([]byte(`{"role":"` + role + `"}`))
}

// fellows answers the users asked who are members of a workspace of the user, as Membership would with no invitations.
func (m *membershipStub) fellows(w http.ResponseWriter, r *http.Request) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.down {
		http.Error(w, "down", http.StatusInternalServerError)
		return
	}
	user, found := r.PathValue("userId"), []map[string]string{}
	for _, asked := range r.URL.Query()["userId"] {
		for key := range m.roles {
			if _, shared := m.roles[[2]string{key[0], asked}]; key[1] == user && shared && asked != user {
				found = append(found, map[string]string{"userId": asked})
				break
			}
		}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"fellows": found})
}

func (m *membershipStub) fail() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.down = true
}
