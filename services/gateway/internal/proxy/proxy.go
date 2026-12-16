package proxy

import (
	"context"
	"hash/fnv"
	"log/slog"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"time"

	"github.com/Bending-Forks/gotion/services/gateway/internal/problem"
)

// Services are the base URLs of the services whose client API the gateway forwards.
type Services struct {
	Account, Membership, Editing, Discussion, Notification *url.URL
	// EditingInstances are the instances of Editing in the order of their ordinals, each the one relay of its pages.
	EditingInstances []*url.URL
}

// New routes the client API of each service by the resource at the start of its path; any other path, /internal/ included, gets a 404. A service that refuses the connection, or does not answer within timeout, gets a 502, logged on logger; the gateway writes its own 404 and 502 as problem bodies.
func New(s Services, timeout time.Duration, logger *slog.Logger) *http.ServeMux {
	if len(s.EditingInstances) == 0 {
		panic("proxy: Editing has no instance")
	}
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
		{s.Account, []string{"/v1/users", "/v1/users/", "/v1/sessions", "/v1/workspaces", "/v1/workspaces/"}},
		{s.Membership, []string{
			"/v1/workspaces/{workspaceId}/members", "/v1/workspaces/{workspaceId}/members/",
			"/v1/workspaces/{workspaceId}/invitations", "/v1/workspaces/{workspaceId}/invitations/",
			"/v1/workspaces/{workspaceId}/leave",
		}},
		{s.Editing, []string{"/v1/pages/", "/v1/workspaces/{workspaceId}/pages"}},
		{s.Discussion, []string{"/v1/pages/{pageId}/threads", "/v1/pages/{pageId}/threads/", "/v1/threads/"}},
		{s.Notification, []string{"/v1/notifications", "/v1/notifications/"}},
	} {
		forward := bounded(forwarder(func(*http.Request) *url.URL { return route.target }, transport, logger), timeout)
		for _, pattern := range route.patterns {
			mux.Handle(pattern, forward)
		}
	}
	// ponytail: the transfer limit is fixed after testing 1,000 pages. Measure larger workspaces
	// and slow readers before tuning it. The transport still bounds connection and header waits.
	export := forwarder(func(*http.Request) *url.URL { return s.Editing }, transport, logger)
	mux.Handle("GET /v1/workspaces/{workspaceId}/export", bounded(export, 2*time.Minute))

	// The session of page P goes to the instance hash(P) mod N, the one relay of P. Editing reads P in lower case, so the hash does too: another spelling of P is the same page.
	session := forwarder(func(r *http.Request) *url.URL {
		h := fnv.New32a()
		h.Write([]byte(strings.ToLower(r.PathValue("pageId"))))
		return s.EditingInstances[h.Sum32()%uint32(len(s.EditingInstances))]
	}, transport, logger)
	plain := bounded(session, timeout)
	mux.Handle("/v1/pages/{pageId}/session", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// No deadline on a WebSocket, which lasts as long as its page stays open; the transport still bounds its handshake.
		if r.Header.Get("Upgrade") != "" {
			session.ServeHTTP(w, r)
			return
		}
		plain.ServeHTTP(w, r)
	}))
	return mux
}

// bounded puts a deadline of timeout on the whole exchange, so a service that stops reading the body is cut off too.
func bounded(forward http.Handler, timeout time.Duration) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), timeout)
		defer cancel()
		forward.ServeHTTP(w, r.WithContext(ctx))
	})
}

// forwarder forwards each request to the base URL that target picks for it.
func forwarder(target func(*http.Request) *url.URL, transport http.RoundTripper, logger *slog.Logger) *httputil.ReverseProxy {
	return &httputil.ReverseProxy{
		Rewrite: func(r *httputil.ProxyRequest) {
			r.SetURL(target(r.In))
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
}
