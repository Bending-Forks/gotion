package proxy

import (
	"log/slog"
	"net/http"
	"net/http/httputil"
	"net/url"
)

// Services are the base URLs of the services whose client API the gateway forwards.
type Services struct {
	Account, Membership, Editing, Discussion *url.URL
}

// New routes the client API of each service by the resource at the start of its path; any other path, /internal/ included, gets a 404. A service that does not answer gets a 502, logged on logger.
func New(s Services, logger *slog.Logger) *http.ServeMux {
	mux := http.NewServeMux()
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
			Rewrite:  func(r *httputil.ProxyRequest) { r.SetURL(route.target) },
			ErrorLog: slog.NewLogLogger(logger.Handler(), slog.LevelError),
		}
		for _, pattern := range route.patterns {
			mux.Handle(pattern, forward)
		}
	}
	return mux
}
