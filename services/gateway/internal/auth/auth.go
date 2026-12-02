// Package auth checks the sign-in token of each request of the client before the gateway lets it through, with the token package of the chassis.
package auth

import (
	"net/http"

	"github.com/Bending-Forks/gotion/packages/chassis/token"
	"github.com/Bending-Forks/gotion/services/gateway/internal/problem"
)

// Cookie carries the sign-in token that Account sets after Sign in.
const Cookie = "__Host-gotion-token"

// Require lets a request through to next only as the user of a valid sign-in token, in X-User-Id, except Register and Sign in, which get no X-User-Id at all. The upgrade of a WebSocket also needs the Origin of Gotion, origin.
func Require(verifier *token.Verifier, origin string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Header.Del("X-User-Id")
		// Any Upgrade header, not only websocket: httputil.ReverseProxy forwards every kind of upgrade.
		upgrade := r.Header.Get("Upgrade") != ""
		if !upgrade && r.Method == http.MethodPost && (r.URL.Path == "/v1/users" || r.URL.Path == "/v1/sessions") {
			next.ServeHTTP(w, r)
			return
		}
		cookie, err := r.Cookie(Cookie)
		if err != nil {
			problem.Write(w, http.StatusUnauthorized, "Sign in first")
			return
		}
		user, err := verifier.Verify(cookie.Value)
		if err != nil {
			problem.Write(w, http.StatusUnauthorized, "Sign in again")
			return
		}
		if origins := r.Header.Values("Origin"); upgrade && (len(origins) != 1 || origins[0] != origin) {
			problem.Write(w, http.StatusForbidden, "The WebSocket opens only from the origin of Gotion")
			return
		}
		r.Header.Set("X-User-Id", user)
		next.ServeHTTP(w, r)
	})
}
