package main

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/Bending-Forks/gotion/services/account/internal/adapters/password"
	pg "github.com/Bending-Forks/gotion/services/account/internal/adapters/postgres"
	"github.com/Bending-Forks/gotion/services/account/internal/adapters/rest"
	"github.com/Bending-Forks/gotion/services/account/internal/app"
	"github.com/Bending-Forks/gotion/services/account/internal/domain"
	"github.com/Bending-Forks/gotion/services/account/internal/testdb"
)

const aliceCredentials = `{"email":"alice@example.com","password":"Alice's password"}`

// service is Account on a database of its own.
type service struct {
	t    *testing.T
	pool *pgxpool.Pool
	api  http.Handler
}

func newService(t *testing.T, hasher app.PasswordHasher) *service {
	t.Helper()
	pool := testdb.Open(t)
	return newServiceOn(t, pool, hasher, newFirstWorkspace(pool))
}

func newServiceOn(t *testing.T, pool *pgxpool.Pool, hasher app.PasswordHasher, firstWorkspace func(context.Context, domain.UserRegistered) error) *service {
	t.Helper()
	logger := slog.New(slog.DiscardHandler)
	return &service{t: t, pool: pool, api: rest.NewHandler(newAPI(pool, hasher, firstWorkspace, logger), http.NewServeMux(), logger)}
}

// register sends a registration and returns the status and the UserId of the answer, if any.
func (s *service) register(body string) (int, string) {
	req := httptest.NewRequestWithContext(s.t.Context(), http.MethodPost, "/v1/users", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	s.api.ServeHTTP(rec, req)
	var registered struct{ UserID string }
	if rec.Code == http.StatusCreated {
		if err := json.Unmarshal(rec.Body.Bytes(), &registered); err != nil {
			s.t.Errorf("answer %s: %v", rec.Body, err)
		}
	}
	return rec.Code, registered.UserID
}

// rows returns how many users, workspaces and events in the outbox the database holds.
func (s *service) rows() (users, workspaces, events int) {
	s.t.Helper()
	err := s.pool.QueryRow(s.t.Context(), `SELECT (SELECT count(*) FROM users), (SELECT count(*) FROM workspaces), (SELECT count(*) FROM watermill_outbox)`).
		Scan(&users, &workspaces, &events)
	if err != nil {
		s.t.Fatal(err)
	}
	return users, workspaces, events
}

func (s *service) passwordHash(email string) string {
	s.t.Helper()
	var hash string
	if err := s.pool.QueryRow(s.t.Context(), "SELECT password_hash FROM users WHERE email = $1", email).Scan(&hash); err != nil {
		s.t.Fatal(err)
	}
	return hash
}

func TestRegistration(t *testing.T) {
	t.Parallel()

	t.Run("Register with an unused email address", func(t *testing.T) {
		t.Parallel()
		s := newService(t, password.Argon2id{})
		code, id := s.register(aliceCredentials)
		if code != http.StatusCreated || id == "" {
			t.Fatalf("status %d with UserId %q, want 201 with one", code, id)
		}
		if hash := s.passwordHash("alice@example.com"); !strings.HasPrefix(hash, "$argon2id$") || strings.Contains(hash, "Alice's password") {
			t.Errorf("password kept as %q, want an Argon2id hash", hash)
		}
		if users, workspaces, events := s.rows(); users != 1 || workspaces != 1 || events != 1 {
			t.Errorf("%d users, %d workspaces, %d events, want Alice, her first workspace and its Workspace Created", users, workspaces, events)
		}
	})

	t.Run("Refuse an email address already in use", func(t *testing.T) {
		t.Parallel()
		s := newService(t, password.Argon2id{})
		if code, _ := s.register(aliceCredentials); code != http.StatusCreated {
			t.Fatalf("Alice's registration: status %d", code)
		}
		hash := s.passwordHash("alice@example.com")
		for _, address := range []string{"alice@example.com", "alice@EXAMPLE.com"} {
			if code, _ := s.register(`{"email":"` + address + `","password":"another password"}`); code != http.StatusConflict {
				t.Errorf("%s: status %d, want 409", address, code)
			}
		}
		if users, workspaces, events := s.rows(); users != 1 || workspaces != 1 || events != 1 || s.passwordHash("alice@example.com") != hash {
			t.Errorf("%d users, %d workspaces, %d events: the refused registration changed Alice's account", users, workspaces, events)
		}
	})

	t.Run("of two concurrent registrations with one email address, the second is refused", func(t *testing.T) {
		t.Parallel()
		// Both requests find the address available before either inserts its user, so only the database can refuse one.
		s := newService(t, &barrierHasher{waiting: 2, all: make(chan struct{})})
		codes := make([]int, 2)
		var wg sync.WaitGroup
		for i, pw := range []string{"Alice's password", "another password"} {
			wg.Go(func() { codes[i], _ = s.register(`{"email":"alice@example.com","password":"` + pw + `"}`) })
		}
		wg.Wait()
		slices.Sort(codes)
		if !slices.Equal(codes, []int{http.StatusCreated, http.StatusConflict}) {
			t.Errorf("statuses %v, want one 201 and one 409", codes)
		}
		if users, workspaces, events := s.rows(); users != 1 || workspaces != 1 || events != 1 {
			t.Errorf("%d users, %d workspaces, %d events, want one of each", users, workspaces, events)
		}
	})

	t.Run("refuse a registration that does not match the specification", func(t *testing.T) {
		t.Parallel()
		s := newService(t, password.Argon2id{})
		for _, body := range []string{
			`{"email":"not an address","password":"a valid password"}`,
			`{"email":"Alice <alice@example.com>","password":"a valid password"}`,
			`{"email":"alice@example.com","password":"short"}`,
			`{"email":"alice@example.com","password":"` + strings.Repeat("x", 129) + `"}`,
			`{"email":"alice@example.com"}`,
			`{"email":"alice@example.com","password":"a valid password","padding":"` + strings.Repeat("x", 8<<10) + `"}`,
		} {
			if code, _ := s.register(body); code != http.StatusBadRequest {
				t.Errorf("%s: status %d, want 400", body, code)
			}
		}
		if users, workspaces, events := s.rows(); users != 0 || workspaces != 0 || events != 0 {
			t.Errorf("%d users, %d workspaces, %d events, want none", users, workspaces, events)
		}
	})
}

func TestAFirstWorkspaceThatFailedIsCreatedLater(t *testing.T) {
	t.Parallel()
	pool := testdb.Open(t)
	down := func(context.Context, domain.UserRegistered) error { return errors.New("the database went away") }
	s := newServiceOn(t, pool, password.Argon2id{}, down)
	if code, _ := s.register(aliceCredentials); code != http.StatusCreated {
		t.Fatalf("status %d, want 201: Alice is registered even without her first workspace", code)
	}
	if users, workspaces, events := s.rows(); users != 1 || workspaces != 0 || events != 0 {
		t.Fatalf("%d users, %d workspaces, %d events, want Alice alone", users, workspaces, events)
	}

	for range 2 {
		if err := applyUnapplied(t.Context(), pg.NewUsers(pool), newFirstWorkspace(pool)); err != nil {
			t.Fatal(err)
		}
		if users, workspaces, events := s.rows(); users != 1 || workspaces != 1 || events != 1 {
			t.Errorf("%d users, %d workspaces, %d events, want Alice, her first workspace and its Workspace Created", users, workspaces, events)
		}
	}
}

func TestAStuckFirstWorkspaceDoesNotHoldUpTheNextOne(t *testing.T) {
	t.Parallel()
	pool := testdb.Open(t)
	down := func(context.Context, domain.UserRegistered) error { return errors.New("the database went away") }
	s := newServiceOn(t, pool, password.Argon2id{}, down)
	_, alice := s.register(aliceCredentials)
	if code, _ := s.register(`{"email":"bob@example.com","password":"Bob's password"}`); code != http.StatusCreated {
		t.Fatalf("Bob's registration: status %d", code)
	}

	// Another transaction holds the record of Alice's event, so her attempt waits until its timeout.
	blocker, err := pool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = blocker.Rollback(context.WithoutCancel(t.Context())) }()
	if _, err := blocker.Exec(t.Context(), "INSERT INTO user_registered_applied (user_id) VALUES ($1)", alice); err != nil {
		t.Fatal(err)
	}
	if err := applyUnapplied(t.Context(), pg.NewUsers(pool), newFirstWorkspace(pool)); err == nil {
		t.Error("Alice's stuck attempt returned no error")
	}
	if _, workspaces, _ := s.rows(); workspaces != 1 {
		t.Errorf("%d workspaces, want Bob's", workspaces)
	}

	if err := blocker.Rollback(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := applyUnapplied(t.Context(), pg.NewUsers(pool), newFirstWorkspace(pool)); err != nil {
		t.Fatal(err)
	}
	if _, workspaces, events := s.rows(); workspaces != 2 || events != 2 {
		t.Errorf("%d workspaces, %d events, want Alice's and Bob's", workspaces, events)
	}
}

// barrierHasher lets no hash through until waiting calls have arrived, so that every registration has passed the check of the address.
type barrierHasher struct {
	mu      sync.Mutex
	waiting int
	all     chan struct{}
}

func (h *barrierHasher) Hash(ctx context.Context, pw string) (domain.PasswordHash, error) {
	h.mu.Lock()
	if h.waiting--; h.waiting == 0 {
		close(h.all)
	}
	h.mu.Unlock()
	select {
	case <-h.all:
		return password.Argon2id{}.Hash(ctx, pw)
	case <-time.After(10 * time.Second):
		return domain.PasswordHash{}, errors.New("the other registration never reached the hasher")
	}
}
