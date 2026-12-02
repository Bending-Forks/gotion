package proxy

import (
	"context"
	"log/slog"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"time"

	"github.com/Bending-Forks/gotion/services/gateway/internal/problem"
)

// Services are the base URLs of the services whose client API the gateway forwards.
type Services struct {
	Account, Membership, Editing, Discussion *url.URL
}

// New routes the client API of each service by the resource at the start of its path; any other path, /internal/ included, gets a 404. A service that refuses the connection, or does not answer within timeout, gets a 502, logged on logger; the gateway writes its own 404 and 502 as problem bodies.
func New(s Services, timeout time.Duration, logger *slog.Logger) *http.ServeMux {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.DialContext = (&net.Dialer{Timeout: timeout, KeepAlive: 30 * time.Second}).DialContext
	transport.ResponseHeaderTimeout = timeout
	mux := http.NewServeMux()
	mux.Handle("/", problem.NotFound)
	// Without these, the subtrees below would redirect the bare collection to its subtree.
	mux.Handle("/v1/pages", problem.NotFound)
	mux.Handle("/v1/threads", problem.NotFound)
	for _, route := range []struct {
		target   *url.URL
		patterns []string
	}{
		{s.Account, []string{"/v1/users", "/v1/sessions", "/v1/workspaces", "/v1/workspaces/"}},
		{s.Membership, []string{
			"/v1/workspaces/{workspaceId}/members", "/v1/workspaces/{workspaceId}/members/",
			"/v1/workspaces/{workspaceId}/invitations", "/v1/workspaces/{workspaceId}/invitations/",
			"/v1/workspaces/{workspaceId}/leave",
		}},
		{s.Editing, []string{"/v1/pages/"}},
		{s.Discussion, []string{"/v1/pages/{pageId}/threads", "/v1/pages/{pageId}/threads/", "/v1/threads/"}},
	} {
		forward := &httputil.ReverseProxy{
			Rewrite: func(r *httputil.ProxyRequest) {
				r.SetURL(route.target)
				// The proxy drops the headers that the Connection header of the client names, the identity included.
				if user := r.In.Header.Get("X-User-Id"); user != "" {
					r.Out.Header.Set("X-User-Id", user)
				}
			},
			Transport: transport,
			ErrorLog:  slog.NewLogLogger(logger.Handler(), slog.LevelError),
			ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
				logger.Error("forward to a service", "path", r.URL.Path, "error", err)
				problem.Write(w, http.StatusBadGateway, "The service did not answer")
			},
		}
		// A deadline on the whole exchange, so a service that stops reading the body is cut off too.
		bounded := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ctx, cancel := context.WithTimeout(r.Context(), timeout)
			defer cancel()
			forward.ServeHTTP(w, r.WithContext(ctx))
		})
		for _, pattern := range route.patterns {
			mux.Handle(pattern, bounded)
		}
	}
	return mux
}
