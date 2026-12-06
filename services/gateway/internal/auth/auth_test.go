package auth_test

import (
	"crypto/ed25519"
	"crypto/x509"
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"testing"
	"testing/synctest"
	"time"

	"github.com/Bending-Forks/gotion/packages/chassis/token"
	"github.com/Bending-Forks/gotion/services/gateway/internal/auth"
)

const (
	origin = "https://gotion.example"
	alice  = "a11ce000-0000-4000-8000-000000000001"
	mallet = "3a11e700-0000-4000-8000-000000000666"
)

// keys returns a signer and the verifier of its public key, as Account and the gateway hold them.
func keys(t *testing.T) (*token.Signer, *token.Verifier) {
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

func sign(t *testing.T, signer *token.Signer, user string, now time.Time) string {
	t.Helper()
	signed, err := signer.Sign(user, now)
	if err != nil {
		t.Fatal(err)
	}
	return signed
}

// service stands for the service behind the gateway: it records the X-User-Id values of the request that reaches it.
type service struct {
	reached bool
	userIDs []string
}

func (s *service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.reached = true
	s.userIDs = r.Header.Values("X-User-Id")
	w.WriteHeader(http.StatusNoContent)
}

// send makes req go through the check of the gateway, with the token in its cookie if one is given.
func send(t *testing.T, verifier *token.Verifier, req *http.Request, signed string) (*httptest.ResponseRecorder, *service) {
	t.Helper()
	if signed != "" {
		req.AddCookie(&http.Cookie{Name: token.Cookie, Value: signed})
	}
	svc := &service{}
	rec := httptest.NewRecorder()
	auth.Require(verifier, origin, svc).ServeHTTP(rec, req)
	return rec, svc
}

func TestSignedInRequestReachesTheServiceAsTheUserOfTheToken(t *testing.T) {
	signer, verifier := keys(t)
	req := httptest.NewRequest(http.MethodPatch, "/v1/workspaces/0b4f3c1e-0000-4000-8000-000000000001", nil)
	req.Header.Add("X-User-Id", mallet)
	req.Header.Add("x-user-id", mallet)

	rec, svc := send(t, verifier, req, sign(t, signer, alice, time.Now()))

	if rec.Code != http.StatusNoContent || len(svc.userIDs) != 1 || svc.userIDs[0] != alice {
		t.Fatalf("status %d, the service got X-User-Id %q, want only %q", rec.Code, svc.userIDs, alice)
	}
}

func TestRegisterAndSignInNeedNoTokenAndGetNoUserID(t *testing.T) {
	_, verifier := keys(t)
	for _, path := range []string{"/v1/users", "/v1/sessions"} {
		t.Run(path, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, path, nil)
			req.Header.Set("X-User-Id", mallet)

			rec, svc := send(t, verifier, req, "")

			if !svc.reached || len(svc.userIDs) != 0 {
				t.Fatalf("status %d, reached %v, the service got X-User-Id %q", rec.Code, svc.reached, svc.userIDs)
			}
		})
	}
}

func TestTokenLastsItsTTL(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		signer, verifier := keys(t)
		signed := sign(t, signer, alice, time.Now())

		time.Sleep(token.TTL - time.Second)
		if rec, _ := send(t, verifier, httptest.NewRequest(http.MethodGet, "/v1/directory", nil), signed); rec.Code != http.StatusNoContent {
			t.Fatalf("before it expires: status %d", rec.Code)
		}
		time.Sleep(2 * time.Second)
		if rec, svc := send(t, verifier, httptest.NewRequest(http.MethodGet, "/v1/directory", nil), signed); rec.Code != http.StatusUnauthorized || svc.reached {
			t.Fatalf("once expired: status %d, reached the service %v", rec.Code, svc.reached)
		}
	})
}

func TestRequestWithoutAValidTokenIsRefused(t *testing.T) {
	_, verifier := keys(t)
	other, _ := keys(t)
	for name, signed := range map[string]string{
		"no token":          "",
		"a malformed token": "not-a-jwt",
		"another key":       sign(t, other, alice, time.Now()),
	} {
		t.Run(name, func(t *testing.T) {
			for _, req := range []*http.Request{
				httptest.NewRequest(http.MethodGet, "/v1/directory", nil),
				// Only POST is Register and Sign in
				httptest.NewRequest(http.MethodGet, "/v1/users", nil),
				httptest.NewRequest(http.MethodPost, "/v1/sessions/", nil),
				// Register and Sign in are REST requests, not upgrades
				upgrade("/v1/users", origin, http.MethodPost),
				upgrade("/v1/sessions", origin, http.MethodPost),
				upgrade(page, origin, http.MethodGet),
				// A missing token is answered as such, whatever the origin
				upgrade(page, "https://evil.example", http.MethodGet),
			} {
				req.Header.Set("X-User-Id", alice)

				rec, svc := send(t, verifier, req, signed)

				if rec.Code != http.StatusUnauthorized || svc.reached {
					t.Fatalf("%s %s: status %d, reached the service %v", req.Method, req.URL.Path, rec.Code, svc.reached)
				}
			}
		})
	}
}

const page = "/v1/pages/7a9e0000-0000-4000-8000-000000000001/session"

// upgrade is a request to open a WebSocket on path from the origins in from, as a browser sends it with one origin.
func upgrade(path, from, method string) *http.Request {
	req := httptest.NewRequest(method, path, nil)
	req.Header.Set("Connection", "Upgrade")
	req.Header.Set("Upgrade", "websocket")
	if from != "" {
		req.Header.Set("Origin", from)
	}
	return req
}

func TestWebSocketOpensOnlyFromTheOriginOfGotion(t *testing.T) {
	signer, verifier := keys(t)
	signed := sign(t, signer, alice, time.Now())

	rec, svc := send(t, verifier, upgrade(page, origin, http.MethodGet), signed)
	if !svc.reached || len(svc.userIDs) != 1 || svc.userIDs[0] != alice {
		t.Fatalf("from Gotion: status %d, the service got X-User-Id %q", rec.Code, svc.userIDs)
	}

	twice := upgrade(page, origin, http.MethodGet)
	twice.Header.Add("Origin", "https://evil.example")
	for name, req := range map[string]*http.Request{
		"no origin":                upgrade(page, "", http.MethodGet),
		"another site":             upgrade(page, "https://evil.example", http.MethodGet),
		"another scheme":           upgrade(page, "http://gotion.example", http.MethodGet),
		"a longer host":            upgrade(page, "https://gotion.example.evil.example", http.MethodGet),
		"a second, foreign origin": twice,
	} {
		t.Run("refused from "+name, func(t *testing.T) {
			rec, svc := send(t, verifier, req, signed)
			if rec.Code != http.StatusForbidden || svc.reached {
				t.Fatalf("status %d, reached the service %v", rec.Code, svc.reached)
			}
		})
	}
}
