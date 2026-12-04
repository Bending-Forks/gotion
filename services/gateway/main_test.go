package main

import (
	"crypto/ed25519"
	"crypto/x509"
	"encoding/pem"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"testing"
	"time"

	"github.com/Bending-Forks/gotion/packages/chassis/metrics"
	"github.com/Bending-Forks/gotion/packages/chassis/token"
	"github.com/Bending-Forks/gotion/services/gateway/internal/auth"
	"github.com/Bending-Forks/gotion/services/gateway/internal/proxy"
)

const (
	alice  = "a11ce000-0000-4000-8000-000000000001"
	mallet = "3a11e700-0000-4000-8000-000000000666"
)

// received holds the X-User-Id values of each request that reached the fake service, on its own goroutine.
type received struct {
	mu      sync.Mutex
	userIDs [][]string
}

func (r *received) all() [][]string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([][]string(nil), r.userIDs...)
}

// gateway starts the gateway as main wires it, in front of one fake service that records the X-User-Id values it gets, and returns its URL and a token of Alice.
func gateway(t *testing.T) (string, string, *received) {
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
	signed, err := signer.Sign(alice, time.Now())
	if err != nil {
		t.Fatal(err)
	}

	got := &received{}
	service := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got.mu.Lock()
		got.userIDs = append(got.userIDs, r.Header.Values("X-User-Id"))
		got.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(service.Close)
	u, err := url.Parse(service.URL)
	if err != nil {
		t.Fatal(err)
	}
	api := proxy.New(proxy.Services{Account: u, Membership: u, Editing: u, Discussion: u, Notification: u, EditingInstances: []*url.URL{u}}, time.Second, slog.New(slog.DiscardHandler))
	srv := httptest.NewServer(routes(verifier, "https://gotion.example", api, metrics.New()))
	t.Cleanup(srv.Close)
	return srv.URL, signed, got
}

func send(t *testing.T, req *http.Request) *http.Response {
	t.Helper()
	// A redirect is an answer of the gateway, not something to follow
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	return resp
}

func TestServiceGetsOnlyTheUserOfTheToken(t *testing.T) {
	base, signed, got := gateway(t)
	req := httptest.NewRequest(http.MethodGet, base+"/v1/workspaces/0b4f3c1e-0000-4000-8000-000000000001/members", nil)
	req.RequestURI = ""
	req.AddCookie(&http.Cookie{Name: auth.Cookie, Value: signed})
	req.Header.Add("X-User-Id", mallet)
	req.Header.Set("Connection", "X-User-Id")

	resp := send(t, req)

	if all := got.all(); resp.StatusCode != http.StatusNoContent || len(all) != 1 || len(all[0]) != 1 || all[0][0] != alice {
		t.Fatalf("status %d, the service got X-User-Id %q", resp.StatusCode, all)
	}
}

func TestRequestWithoutTokenNeverReachesAService(t *testing.T) {
	base, _, got := gateway(t)
	req := httptest.NewRequest(http.MethodGet, base+"/v1/workspaces/0b4f3c1e-0000-4000-8000-000000000001/members", nil)
	req.RequestURI = ""
	req.Header.Set("X-User-Id", alice)

	if resp := send(t, req); resp.StatusCode != http.StatusUnauthorized || len(got.all()) != 0 {
		t.Fatalf("status %d, the service got %q", resp.StatusCode, got.all())
	}
}

func TestBareAPIPathIsNotFound(t *testing.T) {
	base, signed, got := gateway(t)
	req := httptest.NewRequest(http.MethodGet, base+"/v1", nil)
	req.RequestURI = ""
	req.AddCookie(&http.Cookie{Name: auth.Cookie, Value: signed})

	if resp := send(t, req); resp.StatusCode != http.StatusNotFound || len(got.all()) != 0 {
		t.Fatalf("status %d, the service got %q", resp.StatusCode, got.all())
	}
}
