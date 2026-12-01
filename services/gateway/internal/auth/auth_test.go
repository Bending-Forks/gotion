package auth_test

import (
	"crypto/ed25519"
	"crypto/x509"
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"testing"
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
		req.AddCookie(&http.Cookie{Name: auth.Cookie, Value: signed})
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

func TestRequestWithoutAValidTokenIsRefused(t *testing.T) {
	signer, verifier := keys(t)
	other, _ := keys(t)
	for name, signed := range map[string]string{
		"no token":          "",
		"a malformed token": "not-a-jwt",
		"another key":       sign(t, other, alice, time.Now()),
		"an expired token":  sign(t, signer, alice, time.Now().Add(-token.TTL-time.Minute)),
	} {
		t.Run(name, func(t *testing.T) {
			for _, req := range []*http.Request{
				httptest.NewRequest(http.MethodGet, "/v1/directory", nil),
				// Only POST is Register and Sign in
				httptest.NewRequest(http.MethodGet, "/v1/users", nil),
				httptest.NewRequest(http.MethodPost, "/v1/sessions/", nil),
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

// upgrade is the request with which a browser opens a WebSocket from a page of from.
func upgrade(from string) *http.Request {
	req := httptest.NewRequest(http.MethodGet, "/v1/pages/7a9e0000-0000-4000-8000-000000000001/session", nil)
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

	rec, svc := send(t, verifier, upgrade(origin), signed)
	if !svc.reached || len(svc.userIDs) != 1 || svc.userIDs[0] != alice {
		t.Fatalf("from Gotion: status %d, the service got X-User-Id %q", rec.Code, svc.userIDs)
	}

	for _, from := range []string{"", "https://evil.example", "http://gotion.example", "https://gotion.example.evil.example"} {
		t.Run("refused from "+from, func(t *testing.T) {
			rec, svc := send(t, verifier, upgrade(from), signed)
			if rec.Code != http.StatusForbidden || svc.reached {
				t.Fatalf("status %d, reached the service %v", rec.Code, svc.reached)
			}
		})
	}
}

func TestWebSocketNeedsAValidToken(t *testing.T) {
	_, verifier := keys(t)

	rec, svc := send(t, verifier, upgrade(origin), "")

	if rec.Code != http.StatusUnauthorized || svc.reached {
		t.Fatalf("status %d, reached the service %v", rec.Code, svc.reached)
	}
}
