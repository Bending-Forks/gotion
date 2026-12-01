package proxy_test

import (
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/Bending-Forks/gotion/services/gateway/internal/proxy"
)

const alice = "a11ce000-0000-4000-8000-000000000001"

// arrival is what a fake service saw of a request.
type arrival struct {
	service, method, uri, userID string
}

// fakeServices starts one fake service per name; each records the requests that reach it.
func fakeServices(t *testing.T, names ...string) (map[string]*url.URL, *[]arrival) {
	t.Helper()
	arrivals := &[]arrival{}
	urls := map[string]*url.URL{}
	for _, name := range names {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			*arrivals = append(*arrivals, arrival{name, r.Method, r.URL.RequestURI(), r.Header.Get("X-User-Id")})
			w.WriteHeader(http.StatusNoContent)
		}))
		t.Cleanup(srv.Close)
		u, err := url.Parse(srv.URL)
		if err != nil {
			t.Fatal(err)
		}
		urls[name] = u
	}
	return urls, arrivals
}

func newProxy(t *testing.T) (http.Handler, *[]arrival) {
	t.Helper()
	urls, arrivals := fakeServices(t, "account", "membership", "editing", "discussion")
	return proxy.New(proxy.Services{
		Account:    urls["account"],
		Membership: urls["membership"],
		Editing:    urls["editing"],
		Discussion: urls["discussion"],
	}, slog.New(slog.DiscardHandler)), arrivals
}

func TestEachRequestReachesTheServiceOfItsResource(t *testing.T) {
	const w = "/v1/workspaces/0b4f3c1e-0000-4000-8000-000000000001"
	const p = "/v1/pages/7a9e0000-0000-4000-8000-000000000001"
	const th = "/v1/threads/7d000000-0000-4000-8000-000000000001"
	for _, tt := range []struct{ method, uri, service string }{
		{http.MethodPost, "/v1/users", "account"},
		{http.MethodPost, "/v1/sessions", "account"},
		{http.MethodPost, "/v1/workspaces", "account"},
		{http.MethodPatch, w, "account"},
		{http.MethodDelete, w, "account"},
		{http.MethodPost, w + "/open", "account"},
		{http.MethodGet, w + "/members", "membership"},
		{http.MethodDelete, w + "/members/" + alice, "membership"},
		{http.MethodPut, w + "/members/" + alice + "/role", "membership"},
		{http.MethodPost, w + "/leave", "membership"},
		{http.MethodGet, w + "/invitations?status=pending", "membership"},
		{http.MethodPost, w + "/invitations/" + alice + "/accept", "membership"},
		{http.MethodPost, w + "/invitations/" + alice + "/decline", "membership"},
		{http.MethodPatch, p + "/metadata", "editing"},
		{http.MethodPost, p + "/threads", "discussion"},
		{http.MethodGet, p + "/threads", "discussion"},
		{http.MethodPost, th + "/comments", "discussion"},
		{http.MethodPost, th + "/resolve", "discussion"},
	} {
		t.Run(tt.method+" "+tt.uri, func(t *testing.T) {
			handler, arrivals := newProxy(t)
			req := httptest.NewRequest(tt.method, tt.uri, nil)
			req.Header.Set("X-User-Id", alice)
			rec := httptest.NewRecorder()

			handler.ServeHTTP(rec, req)

			want := []arrival{{tt.service, tt.method, tt.uri, alice}}
			if rec.Code != http.StatusNoContent || len(*arrivals) != 1 || (*arrivals)[0] != want[0] {
				t.Fatalf("status %d, arrivals %+v, want %+v", rec.Code, *arrivals, want)
			}
		})
	}
}

func TestPathsOfNoClientAPIAreNotForwarded(t *testing.T) {
	for _, uri := range []string{
		"/internal/v1/users?email=alice@example.com",
		"/internal/v1/users/" + alice + "/workspaces",
		"/v1/notifications",
		"/v1",
	} {
		t.Run(uri, func(t *testing.T) {
			handler, arrivals := newProxy(t)
			rec := httptest.NewRecorder()

			handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, uri, nil))

			if rec.Code != http.StatusNotFound || len(*arrivals) != 0 {
				t.Fatalf("status %d, arrivals %+v", rec.Code, *arrivals)
			}
		})
	}
}

func TestServiceThatDoesNotAnswerGetsABadGateway(t *testing.T) {
	down, err := url.Parse("http://127.0.0.1:1")
	if err != nil {
		t.Fatal(err)
	}
	handler := proxy.New(proxy.Services{Account: down, Membership: down, Editing: down, Discussion: down}, slog.New(slog.DiscardHandler))
	rec := httptest.NewRecorder()

	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/sessions", nil))

	if rec.Code != http.StatusBadGateway {
		t.Fatalf("status %d", rec.Code)
	}
}
