package server_test

import (
	"bytes"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/Bending-Forks/gotion/packages/chassis/server"
)

func TestBadRequestAnswersTheErrorAsAProblem(t *testing.T) {
	t.Parallel()
	rec := httptest.NewRecorder()
	server.BadRequest(rec, httptest.NewRequest(http.MethodGet, "/", nil), errors.New("missing X-User-Id"))
	if rec.Code != http.StatusBadRequest || rec.Header().Get("Content-Type") != "application/problem+json" {
		t.Errorf("status %d, Content-Type %q; want 400 as application/problem+json", rec.Code, rec.Header().Get("Content-Type"))
	}
	if body := strings.TrimSpace(rec.Body.String()); body != `{"detail":"missing X-User-Id","status":400,"title":"Bad Request"}` {
		t.Errorf("body %s; want the problem with the error as detail", body)
	}
}

func TestFailedLogsTheErrorAndAnswersAProblemWithoutIt(t *testing.T) {
	t.Parallel()
	var logs bytes.Buffer
	rec := httptest.NewRecorder()
	server.Failed(slog.New(slog.NewTextHandler(&logs, nil)))(rec, httptest.NewRequest(http.MethodPost, "/v1/things", nil), errors.New("connection refused"))
	if rec.Code != http.StatusInternalServerError || rec.Header().Get("Content-Type") != "application/problem+json" {
		t.Errorf("status %d, Content-Type %q; want 500 as application/problem+json", rec.Code, rec.Header().Get("Content-Type"))
	}
	if body := strings.TrimSpace(rec.Body.String()); body != `{"detail":"the request failed","status":500,"title":"Internal Server Error"}` {
		t.Errorf("body %s; want a problem that tells nothing of the cause", body)
	}
	if !strings.Contains(logs.String(), "connection refused") || !strings.Contains(logs.String(), "/v1/things") {
		t.Errorf("log %q; want the error and the path", logs.String())
	}
}
