package main

import (
	"context"
	"crypto/ed25519"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/Bending-Forks/gotion/packages/chassis/postgres/postgrestest"
	"github.com/Bending-Forks/gotion/packages/chassis/token"
	"github.com/Bending-Forks/gotion/services/account/internal/adapters/password"
	"github.com/Bending-Forks/gotion/services/account/internal/adapters/rest"
	"github.com/Bending-Forks/gotion/services/account/internal/app"
	"github.com/Bending-Forks/gotion/services/account/internal/domain"
	"github.com/Bending-Forks/gotion/services/account/migrations"
)

const aliceCredentials = `{"email":"alice@example.com","password":"Alice's password"}`

// service is Account on a database of its own.
type service struct {
	t        *testing.T
	pool     *pgxpool.Pool
	api      http.Handler
	verifier *token.Verifier
	metrics  *prometheus.Registry
}

func newService(t *testing.T, hasher app.PasswordHasher) *service {
	t.Helper()
	pool := postgrestest.Open(t, migrations.FS)
	return newServiceOn(t, pool, hasher, newFirstWorkspace(pool))
}

func newServiceOn(t *testing.T, pool *pgxpool.Pool, hasher app.PasswordHasher, firstWorkspace func(context.Context, domain.UserRegistered) error) *service {
	t.Helper()
	logger := slog.New(slog.DiscardHandler)
	// Registration and Sign in ask Membership nothing.
	signer, verifier := tokenKeys(t)
	registry := prometheus.NewRegistry()
	api := newAPI(pool, hasher, firstWorkspace, nil, signer, registry, logger)
	return &service{t: t, pool: pool, api: rest.NewHandler(api, logger), verifier: verifier, metrics: registry}
}

// tokenKeys gives a signer and a verifier of the sign-in token on a new key pair.
func tokenKeys(t *testing.T) (*token.Signer, *token.Verifier) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	privDER, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	pubDER, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := token.NewSigner(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: privDER}))
	if err != nil {
		t.Fatal(err)
	}
	verifier, err := token.NewVerifier(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: pubDER}))
	if err != nil {
		t.Fatal(err)
	}
	return signer, verifier
}

func (s *service) signIn(body string) *httptest.ResponseRecorder {
	req := httptest.NewRequestWithContext(s.t.Context(), http.MethodPost, "/v1/sessions", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	s.api.ServeHTTP(rec, req)
	return rec
}

// signedIn returns the user whose token the answer of a sign-in sets, or fails the test.
func (s *service) signedIn(rec *httptest.ResponseRecorder) string {
	s.t.Helper()
	if rec.Code != http.StatusNoContent {
		s.t.Fatalf("status %d, want 204: %s", rec.Code, rec.Body)
	}
	cookie, err := http.ParseSetCookie(rec.Header().Get("Set-Cookie"))
	if err != nil {
		s.t.Fatal(err)
	}
	user, err := s.verifier.Verify(cookie.Value)
	if err != nil {
		s.t.Fatal(err)
	}
	return user
}

// counter returns the value of a counter of Account with no labels.
func (s *service) counter(name string) float64 {
	s.t.Helper()
	families, err := s.metrics.Gather()
	if err != nil {
		s.t.Fatal(err)
	}
	for _, family := range families {
		if family.GetName() == name {
			return family.GetMetric()[0].GetCounter().GetValue()
		}
	}
	return 0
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
		for _, address := range []string{"alice@example.com", "Alice@Example.com"} {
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

func TestAFailedFirstWorkspaceLeavesTheUserRegisteredWithNoWorkspace(t *testing.T) {
	t.Parallel()
	pool := postgrestest.Open(t, migrations.FS)
	down := func(context.Context, domain.UserRegistered) error { return errors.New("the database went away") }
	s := newServiceOn(t, pool, password.Argon2id{}, down)
	if code, _ := s.register(aliceCredentials); code != http.StatusCreated {
		t.Fatalf("status %d, want 201: Alice is registered even without her first workspace", code)
	}
	if users, workspaces, events := s.rows(); users != 1 || workspaces != 0 || events != 0 {
		t.Errorf("%d users, %d workspaces, %d events, want Alice alone", users, workspaces, events)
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

func TestSignIn(t *testing.T) {
	t.Parallel()

	t.Run("Sign in with the correct password", func(t *testing.T) {
		t.Parallel()
		s := newService(t, password.Argon2id{})
		_, alice := s.register(aliceCredentials)
		if user := s.signedIn(s.signIn(`{"email":"Alice@Example.com","password":"Alice's password"}`)); user != alice {
			t.Errorf("the token is of %q, want Alice, %s", user, alice)
		}
	})

	t.Run("Sign in without any workspace", func(t *testing.T) {
		t.Parallel()
		pool := postgrestest.Open(t, migrations.FS)
		down := func(context.Context, domain.UserRegistered) error { return errors.New("the database went away") }
		s := newServiceOn(t, pool, password.Argon2id{}, down)
		_, alice := s.register(aliceCredentials)
		if _, workspaces, _ := s.rows(); workspaces != 0 {
			t.Fatalf("%d workspaces, want none", workspaces)
		}
		if user := s.signedIn(s.signIn(aliceCredentials)); user != alice {
			t.Errorf("the token is of %q, want Alice, %s", user, alice)
		}
	})

	t.Run("recovers a missing first workspace once on sign-in without duplicating or recreating a deleted one", func(t *testing.T) {
		t.Parallel()
		pool := postgrestest.Open(t, migrations.FS)
		realFirst := newFirstWorkspace(pool)
		var failedOnce bool
		flaky := func(ctx context.Context, e domain.UserRegistered) error {
			if !failedOnce {
				failedOnce = true
				return errors.New("the database went away")
			}
			return realFirst(ctx, e)
		}
		s := newServiceOn(t, pool, password.Argon2id{}, flaky)
		code, alice := s.register(aliceCredentials)
		if code != http.StatusCreated {
			t.Fatalf("status %d, want 201", code)
		}
		if users, workspaces, events := s.rows(); users != 1 || workspaces != 0 || events != 0 {
			t.Fatalf("%d users, %d workspaces, %d events after failed first workspace, want 1, 0, 0", users, workspaces, events)
		}
		if user := s.signedIn(s.signIn(aliceCredentials)); user != alice {
			t.Fatalf("the token is of %q, want Alice, %s", user, alice)
		}
		if users, workspaces, events := s.rows(); users != 1 || workspaces != 1 || events != 1 {
			t.Fatalf("%d users, %d workspaces, %d events after recovery sign-in, want 1, 1, 1", users, workspaces, events)
		}
		if user := s.signedIn(s.signIn(aliceCredentials)); user != alice {
			t.Fatalf("second sign-in token is of %q, want Alice, %s", user, alice)
		}
		if users, workspaces, events := s.rows(); users != 1 || workspaces != 1 || events != 1 {
			t.Fatalf("%d users, %d workspaces, %d events after repeat sign-in, want 1, 1, 1", users, workspaces, events)
		}
		if _, err := pool.Exec(t.Context(), "UPDATE workspaces SET deleted = true"); err != nil {
			t.Fatal(err)
		}
		if user := s.signedIn(s.signIn(aliceCredentials)); user != alice {
			t.Fatalf("sign-in after deletion token is of %q, want Alice, %s", user, alice)
		}
		if users, workspaces, events := s.rows(); users != 1 || workspaces != 1 || events != 1 {
			t.Errorf("%d users, %d workspaces, %d events after sign-in with deleted workspace, want 1, 1, 1", users, workspaces, events)
		}
	})

	t.Run("Refuse an incorrect password", func(t *testing.T) {
		t.Parallel()
		s := newService(t, password.Argon2id{})
		s.register(aliceCredentials)
		wrong := s.signIn(`{"email":"alice@example.com","password":"a wrong password"}`)
		unknown := s.signIn(`{"email":"bob@example.com","password":"Alice's password"}`)
		for _, rec := range []*httptest.ResponseRecorder{wrong, unknown} {
			if rec.Code != http.StatusUnauthorized || rec.Header().Get("Set-Cookie") != "" {
				t.Errorf("status %d with cookie %q, want 401 and no cookie", rec.Code, rec.Header().Get("Set-Cookie"))
			}
		}
		if wrong.Body.String() != unknown.Body.String() {
			t.Errorf("a wrong password gets %s and an unknown address %s, want the same answer", wrong.Body, unknown.Body)
		}
		if n := s.counter("account_failed_sign_ins_total"); n != 2 {
			t.Errorf("%v failed sign-ins counted, want 2", n)
		}
	})

	t.Run("refuse credentials that do not match the specification without counting a failure", func(t *testing.T) {
		t.Parallel()
		s := newService(t, password.Argon2id{})
		s.register(aliceCredentials)
		for _, body := range []string{
			`{"email":"alice@example.com"}`,
			`{"email":"alice@example.com","password":"short"}`,
			`{"email":"not an address","password":"Alice's password"}`,
		} {
			if rec := s.signIn(body); rec.Code != http.StatusBadRequest {
				t.Errorf("%s: status %d, want 400", body, rec.Code)
			}
		}
		if n := s.counter("account_failed_sign_ins_total"); n != 0 {
			t.Errorf("%v failed sign-ins counted, want none", n)
		}
	})

	t.Run("refuse credentials that are not sent as JSON, as a form posted from another site would be", func(t *testing.T) {
		t.Parallel()
		s := newService(t, password.Argon2id{})
		s.register(aliceCredentials)
		for _, contentType := range []string{"text/plain", "application/x-www-form-urlencoded", ""} {
			req := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/v1/sessions", strings.NewReader(aliceCredentials))
			req.Header.Set("Content-Type", contentType)
			rec := httptest.NewRecorder()
			s.api.ServeHTTP(rec, req)
			if rec.Code != http.StatusBadRequest || rec.Header().Get("Set-Cookie") != "" {
				t.Errorf("Content-Type %q: status %d with cookie %q, want 400 and no cookie", contentType, rec.Code, rec.Header().Get("Set-Cookie"))
			}
		}
	})

	t.Run("the token is set in a host-only cookie that scripts cannot read and other sites cannot send, for 8 hours", func(t *testing.T) {
		t.Parallel()
		s := newService(t, password.Argon2id{})
		s.register(aliceCredentials)
		rec := s.signIn(aliceCredentials)
		cookie, err := http.ParseSetCookie(rec.Header().Get("Set-Cookie"))
		if err != nil {
			t.Fatal(err)
		}
		if cookie.Name != "__Host-gotion-token" || !cookie.HttpOnly || !cookie.Secure || cookie.SameSite != http.SameSiteStrictMode ||
			cookie.Path != "/" || cookie.Domain != "" || cookie.MaxAge != 8*60*60 {
			t.Errorf("cookie %q, want __Host-gotion-token with HttpOnly, Secure, SameSite=Strict, Path=/, no Domain and Max-Age=28800", rec.Header().Get("Set-Cookie"))
		}
	})

	t.Run("after five wrong passwords the sixth attempt gets 429, even with the right one", func(t *testing.T) {
		t.Parallel()
		s := newService(t, password.Argon2id{})
		s.register(aliceCredentials)
		for i := range 5 {
			if rec := s.signIn(`{"email":"alice@example.com","password":"a wrong password"}`); rec.Code != http.StatusUnauthorized {
				t.Fatalf("attempt %d: status %d, want 401", i+1, rec.Code)
			}
		}
		for _, body := range []string{`{"email":"alice@example.com","password":"a wrong password"}`, aliceCredentials} {
			rec := s.signIn(body)
			retryAfter, err := strconv.Atoi(rec.Header().Get("Retry-After"))
			if rec.Code != http.StatusTooManyRequests || err != nil || retryAfter < 1 || retryAfter > 15*60 || rec.Header().Get("Set-Cookie") != "" {
				t.Errorf("status %d, Retry-After %q, cookie %q: want 429 with the seconds to wait and no cookie", rec.Code, rec.Header().Get("Retry-After"), rec.Header().Get("Set-Cookie"))
			}
		}
		if failed, throttled := s.counter("account_failed_sign_ins_total"), s.counter("account_throttled_sign_ins_total"); failed != 5 || throttled != 2 {
			t.Errorf("%v failed and %v throttled sign-ins counted, want 5 and 2", failed, throttled)
		}
	})
}

func TestSignOutClearsTheSignInCookie(t *testing.T) {
	t.Parallel()
	req := httptest.NewRequestWithContext(t.Context(), http.MethodDelete, "/v1/sessions", nil)
	req.Header.Set("X-User-Id", "0b9a6c1e-6f0d-4c7a-9a43-2f1d5e8b7c10")
	rec := httptest.NewRecorder()
	rest.NewHandler(&rest.Server{}, slog.New(slog.DiscardHandler)).ServeHTTP(rec, req)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("status %d, want 204: %s", rec.Code, rec.Body)
	}
	cookie, err := http.ParseSetCookie(rec.Header().Get("Set-Cookie"))
	if err != nil {
		t.Fatal(err)
	}
	if cookie.Name != "__Host-gotion-token" || cookie.Value != "" || cookie.MaxAge >= 0 ||
		cookie.Path != "/" || cookie.Domain != "" || !cookie.Secure || !cookie.HttpOnly || cookie.SameSite != http.SameSiteStrictMode {
		t.Errorf("cookie %q does not expire the sign-in cookie", rec.Header().Get("Set-Cookie"))
	}
}
