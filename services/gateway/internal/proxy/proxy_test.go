package proxy_test

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"testing"
	"time"

	"github.com/Bending-Forks/gotion/services/gateway/internal/proxy"
)

const (
	alice   = "a11ce000-0000-4000-8000-000000000001"
	timeout = 5 * time.Second
)

// arrival is what a fake service saw of a request.
type arrival struct {
	service, method, uri, userID string
}

// arrivals records the requests that reach the fake services, each served on its own goroutine.
type arrivals struct {
	mu   sync.Mutex
	list []arrival
}

func (a *arrivals) add(x arrival) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.list = append(a.list, x)
}

func (a *arrivals) all() []arrival {
	a.mu.Lock()
	defer a.mu.Unlock()
	return append([]arrival(nil), a.list...)
}

// fakeService starts a service that records each request in got and answers it with handle.
func fakeService(t *testing.T, name string, got *arrivals, handle http.HandlerFunc) *url.URL {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got.add(arrival{name, r.Method, r.URL.RequestURI(), r.Header.Get("X-User-Id")})
		handle(w, r)
	}))
	t.Cleanup(srv.Close)
	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	return u
}

func noContent(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }

func newProxy(t *testing.T) (http.Handler, *arrivals) {
	t.Helper()
	got := &arrivals{}
	editing := fakeService(t, "editing", got, noContent)
	return proxy.New(proxy.Services{
		Account:          fakeService(t, "account", got, noContent),
		Membership:       fakeService(t, "membership", got, noContent),
		Editing:          editing,
		Discussion:       fakeService(t, "discussion", got, noContent),
		Notification:     fakeService(t, "notification", got, noContent),
		EditingInstances: []*url.URL{editing},
	}, timeout, slog.New(slog.DiscardHandler)), got
}

func TestEachRequestReachesTheServiceOfItsResource(t *testing.T) {
	const w = "/v1/workspaces/0b4f3c1e-0000-4000-8000-000000000001"
	const p = "/v1/pages/7a9e0000-0000-4000-8000-000000000001"
	const th = "/v1/threads/7d000000-0000-4000-8000-000000000001"
	for _, tt := range []struct{ method, uri, service string }{
		{http.MethodPost, "/v1/users", "account"},
		{http.MethodGet, "/v1/users?userId=" + alice, "account"},
		{http.MethodPut, "/v1/users/me", "account"},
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
		{http.MethodGet, w + "/pages", "editing"},
		{http.MethodGet, w + "/export", "editing"},
		{http.MethodPut, p + "/metadata", "editing"},
		{http.MethodPost, p + "/threads", "discussion"},
		{http.MethodGet, p + "/threads", "discussion"},
		{http.MethodPost, th + "/comments", "discussion"},
		{http.MethodPost, th + "/resolve", "discussion"},
		{http.MethodGet, "/v1/notifications", "notification"},
		{http.MethodPost, "/v1/notifications/" + alice + "/read", "notification"},
	} {
		t.Run(tt.method+" "+tt.uri, func(t *testing.T) {
			t.Parallel()
			handler, got := newProxy(t)
			req := httptest.NewRequest(tt.method, tt.uri, nil)
			req.Header.Set("X-User-Id", alice)
			rec := httptest.NewRecorder()

			handler.ServeHTTP(rec, req)

			want := arrival{tt.service, tt.method, tt.uri, alice}
			if all := got.all(); rec.Code != http.StatusNoContent || len(all) != 1 || all[0] != want {
				t.Fatalf("status %d, arrivals %+v, want %+v", rec.Code, all, want)
			}
		})
	}
}

func TestUserIDSurvivesAConnectionHeaderThatNamesIt(t *testing.T) {
	handler, got := newProxy(t)
	req := httptest.NewRequest(http.MethodGet, "/v1/workspaces/0b4f3c1e-0000-4000-8000-000000000001/members", nil)
	req.Header.Set("X-User-Id", alice)
	req.Header.Set("Connection", "X-User-Id")

	handler.ServeHTTP(httptest.NewRecorder(), req)

	if all := got.all(); len(all) != 1 || all[0].userID != alice {
		t.Fatalf("arrivals %+v", all)
	}
}

func TestPathsOfNoClientAPIAreNotForwarded(t *testing.T) {
	for _, uri := range []string{
		"/internal/v1/users?email=alice@example.com",
		"/internal/v1/users/" + alice + "/workspaces",
		"/v1/",
		"/v1",
		"/v1/pages",
		"/v1/threads",
	} {
		t.Run(uri, func(t *testing.T) {
			t.Parallel()
			handler, got := newProxy(t)
			rec := httptest.NewRecorder()

			handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, uri, nil))

			if all := got.all(); rec.Code != http.StatusNotFound || rec.Header().Get("Content-Type") != "application/problem+json" || len(all) != 0 {
				t.Fatalf("status %d, %s, arrivals %+v", rec.Code, rec.Header().Get("Content-Type"), all)
			}
		})
	}
}

func TestOnlyExportCanStreamPastTheOrdinaryDeadline(t *testing.T) {
	const limit = 500 * time.Millisecond
	editing := fakeService(t, "editing", &arrivals{}, func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "first")
		w.(http.Flusher).Flush()
		select {
		case <-r.Context().Done():
		case <-time.After(2 * limit):
			_, _ = io.WriteString(w, "last")
		}
	})
	// Use a real HTTP connection so aborting after headers is visible to the reader.
	gateway := httptest.NewServer(proxy.New(proxy.Services{Editing: editing, EditingInstances: []*url.URL{editing}}, limit, slog.New(slog.DiscardHandler)))
	t.Cleanup(gateway.Close)

	for _, path := range []string{"pages", "export"} {
		t.Run(path, func(t *testing.T) {
			t.Parallel()
			req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, gateway.URL+"/v1/workspaces/"+alice+"/"+path, nil)
			if err != nil {
				t.Fatal(err)
			}
			resp, err := gateway.Client().Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			body, err := io.ReadAll(resp.Body)
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("status %d, want headers before the deadline", resp.StatusCode)
			}
			if path == "export" {
				if err != nil || string(body) != "firstlast" {
					t.Fatalf("incomplete export %q, error %v", body, err)
				}
			} else if err == nil || string(body) != "first" {
				t.Fatalf("expected the ordinary transfer to break after the first chunk, got %q, error %v", body, err)
			}
		})
	}
}

func TestServiceThatDoesNotAnswerGetsABadGateway(t *testing.T) {
	got := &arrivals{}
	refused, err := url.Parse("http://127.0.0.1:1")
	if err != nil {
		t.Fatal(err)
	}
	answered := make(chan struct{})
	silent := fakeService(t, "membership", got, func(http.ResponseWriter, *http.Request) { <-answered })
	// Registered after the server, so it runs before the server closes and waits for this handler.
	t.Cleanup(func() { close(answered) })
	handler := proxy.New(proxy.Services{Account: refused, Membership: silent, Editing: refused, Discussion: refused, Notification: refused, EditingInstances: []*url.URL{silent}}, 100*time.Millisecond, slog.New(slog.DiscardHandler))

	for name, uri := range map[string]string{
		"refuses the connection": "/v1/sessions",
		"never answers":          "/v1/workspaces/0b4f3c1e-0000-4000-8000-000000000001/members",
		"never answers a session request that is no upgrade": "/v1/pages/7a9e0000-0000-4000-8000-000000000001/session",
	} {
		t.Run(name, func(t *testing.T) {
			rec := httptest.NewRecorder()

			handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, uri, nil))

			if rec.Code != http.StatusBadGateway || rec.Header().Get("Content-Type") != "application/problem+json" {
				t.Fatalf("status %d, %s", rec.Code, rec.Header().Get("Content-Type"))
			}
		})
	}
}
