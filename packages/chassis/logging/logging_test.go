package logging_test

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"

	"github.com/Bending-Forks/gotion/packages/chassis/logging"
)

func TestNewWritesJSONToStdout(t *testing.T) {
	reader, writer, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	defer writer.Close()
	stdout := os.Stdout
	os.Stdout = writer
	defer func() { os.Stdout = stdout }()

	logging.New("example").Info("listening", "addr", ":8080")
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}

	var record map[string]any
	if err := json.NewDecoder(reader).Decode(&record); err != nil {
		t.Fatal(err)
	}
	for key, want := range map[string]string{"service": "example", "level": "INFO", "msg": "listening", "addr": ":8080"} {
		if record[key] != want {
			t.Errorf("%s = %v; want %q", key, record[key], want)
		}
	}
}

// sentry starts a server that takes the envelopes of the Sentry SDK in place of Sentry, and points SENTRY_DSN at it
func sentry(t *testing.T) func() []string {
	t.Helper()
	var mu sync.Mutex
	var envelopes []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		envelopes = append(envelopes, string(body))
		mu.Unlock()
	}))
	t.Cleanup(srv.Close)
	t.Setenv("SENTRY_DSN", "http://key@"+strings.TrimPrefix(srv.URL, "http://")+"/1")
	return func() []string {
		logging.Flush()
		mu.Lock()
		defer mu.Unlock()
		return envelopes
	}
}

func TestErrorRecordsReachSentry(t *testing.T) {
	sent := sentry(t)

	logging.New("example").Error("request failed", "path", "/v1/pages", "error", errors.New("database unreachable"))

	envelopes := sent()
	if len(envelopes) != 1 {
		t.Fatalf("Sentry got %d envelopes; want 1", len(envelopes))
	}
	for _, want := range []string{"request failed", "database unreachable", "/v1/pages", `"server_name":"example"`} {
		if !strings.Contains(envelopes[0], want) {
			t.Errorf("the event lacks %s: %s", want, envelopes[0])
		}
	}
}

func TestOnlyErrorRecordsReachSentry(t *testing.T) {
	sent := sentry(t)

	logger := logging.New("example")
	logger.Info("listening", "addr", ":8080")
	logger.Warn("Kafka does not answer", "err", errors.New("timeout"))

	if envelopes := sent(); len(envelopes) != 0 {
		t.Fatalf("Sentry got %d envelopes; want none: %v", len(envelopes), envelopes)
	}
}
