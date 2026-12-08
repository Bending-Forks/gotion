package contracttest

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"mime"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/Bending-Forks/gotion/packages/chassis/event"
)

// Example is one interaction of a consumer with its provider: Event is set for an event, Query for a query.
type Example struct {
	// Name is the path of the file of the example.
	Name  string
	Event map[string]any
	Query *Query
	// Raw is the JSON of the file, an event as a record of Kafka holds it.
	Raw []byte
}

// Query is a request with the answer the consumer expects.
type Query struct {
	Request struct {
		Method string `json:"method"`
		// Path holds the query string too.
		Path string `json:"path"`
	} `json:"request"`
	Response struct {
		Status int `json:"status"`
		Body   any `json:"body"`
	} `json:"response"`
}

// Examples reads the examples in the files that match pattern: "api/contracts/*/*.json" for every consumer of a provider, "../account/api/contracts/membership/*.json" for one consumer.
// It fails the test if there is none, so a folder moved or misspelt does not pass with nothing to check.
func Examples(t testing.TB, pattern string) []Example {
	t.Helper()
	files, err := filepath.Glob(pattern)
	if err != nil || len(files) == 0 {
		t.Fatalf("no example in %s (%v)", pattern, err)
	}
	examples := make([]Example, len(files))
	for i, file := range files {
		raw, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		examples[i] = Example{Name: file, Raw: raw}
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(raw, &fields); err != nil {
			t.Fatalf("%s: %v", file, err)
		}
		if _, ok := fields["request"]; ok {
			examples[i].Query = &Query{}
			err = json.Unmarshal(raw, examples[i].Query)
		} else {
			err = json.Unmarshal(raw, &examples[i].Event)
		}
		if err != nil {
			t.Fatalf("%s: %v", file, err)
		}
	}
	return examples
}

// Envelope reads an event example as the router of the chassis reads a record.
func (e Example) Envelope(t testing.TB) event.EventEnvelope {
	t.Helper()
	envelope, err := event.Decode(e.Raw)
	if err != nil {
		t.Fatalf("%s: %v", e.Name, err)
	}
	return envelope
}

// Published checks the example against the events the provider published in its scenario, each as the JSON of its envelope:
// every one of the type and version of the example must validate against the schemas of the provider, whose specifications are in api, and one of them must contain the example.
func Published(t *testing.T, api string, published [][]byte, example Example) {
	t.Helper()
	var found []string
	matched := false
	for _, raw := range published {
		var e map[string]any
		if err := json.Unmarshal(raw, &e); err != nil {
			t.Fatal(err)
		}
		if e["type"] != example.Event["type"] || e["version"] != example.Event["version"] {
			continue
		}
		validate(t, api, raw, e)
		m := mismatches("", example.Event, e, newBinding())
		matched = matched || len(m) == 0
		found = append(found, strings.Join(m, "; "))
	}
	if found == nil {
		t.Errorf("the scenario publishes no %v of version %v", example.Event["type"], example.Event["version"])
	}
	for _, m := range found {
		if !matched {
			t.Errorf("an event of the scenario does not contain the example: %s", m)
		}
	}
}

// Outbox returns the events in the outbox of the database, each as the JSON of its envelope, in the order they were written.
func Outbox(t testing.TB, pool *pgxpool.Pool) [][]byte {
	t.Helper()
	rows, err := pool.Query(t.Context(), `SELECT payload FROM watermill_outbox ORDER BY transaction_id, "offset"`)
	if err != nil {
		t.Fatal(err)
	}
	payloads, err := pgx.CollectRows(rows, pgx.RowTo[[]byte])
	if err != nil {
		t.Fatal(err)
	}
	for i, payload := range payloads {
		// The Forwarder of Watermill wraps the message with the topic it goes to.
		var forwarded struct {
			Payload []byte `json:"payload"`
		}
		if err := json.Unmarshal(payload, &forwarded); err != nil {
			t.Fatal(err)
		}
		payloads[i] = forwarded.Payload
	}
	return payloads
}

// validate checks an envelope against api/envelope.schema.json at the root of the repository, and its body against the schema of its type and version in api/events/.
func validate(t *testing.T, api string, raw []byte, e map[string]any) {
	t.Helper()
	body := fmt.Sprintf("%s.v%v.json", kebab(e["type"].(string)), e["version"])
	for _, check := range []struct {
		schema string
		value  func(any) any
	}{
		{filepath.Join(api, "..", "..", "..", "api", "envelope.schema.json"), func(v any) any { return v }},
		{filepath.Join(api, "events", body), func(v any) any { return v.(map[string]any)["data"] }},
	} {
		compiler := jsonschema.NewCompiler()
		compiler.AssertFormat()
		schema, err := compiler.Compile(check.schema)
		if err != nil {
			t.Fatal(err)
		}
		value, err := jsonschema.UnmarshalJSON(bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		if err := schema.Validate(check.value(value)); err != nil {
			t.Errorf("%s does not validate against %s: %v", raw, check.schema, err)
		}
	}
}

var capital = regexp.MustCompile(`[A-Z]`)

// kebab turns the name of an event into the name of its schema: MemberRoleChanged into member-role-changed.
func kebab(name string) string {
	return strings.TrimPrefix(capital.ReplaceAllStringFunc(name, func(c string) string { return "-" + strings.ToLower(c) }), "-")
}

// Answered checks that the answer of handler to the request of the example has its status, and contains its body as JSON of the media type of that status.
func Answered(t *testing.T, handler http.Handler, example Example) {
	t.Helper()
	for _, m := range answered(t.Context(), handler, example.Query) {
		t.Error(m)
	}
}

func answered(ctx context.Context, handler http.Handler, q *Query) []string {
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequestWithContext(ctx, q.Request.Method, q.Request.Path, nil))
	asked := q.Request.Method + " " + q.Request.Path
	if rec.Code != q.Response.Status {
		return []string{fmt.Sprintf("%s: status %d with %s, want %d", asked, rec.Code, rec.Body, q.Response.Status)}
	}
	if q.Response.Body == nil {
		return nil
	}
	var found []string
	if kind, _, _ := mime.ParseMediaType(rec.Header().Get("Content-Type")); kind != mediaType(q.Response.Status) {
		found = append(found, fmt.Sprintf("%s: Content-Type %q, want %s", asked, rec.Header().Get("Content-Type"), mediaType(q.Response.Status)))
	}
	var body any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		return append(found, fmt.Sprintf("%s: %v in %s", asked, err, rec.Body))
	}
	return append(found, mismatches("", q.Response.Body, body, newBinding())...)
}

// mediaType is the media type of an answer of a query with status: a Problem for an error.
func mediaType(status int) string {
	if status >= http.StatusBadRequest {
		return "application/problem+json"
	}
	return "application/json"
}

// Contains fails the test where got does not contain want: an object holds every field of the example and may hold others,
// an array holds as many items as the example, each containing the item at its place, and any other value equals the one of the example,
// except for the values the provider draws. A time stands for any date-time, and an identity other than those of the scenarios
// (seeded) for any UUID, the same wherever the example repeats it and another for each other identity of the example.
func Contains(t *testing.T, want, got any) {
	t.Helper()
	for _, m := range mismatches("", want, got, newBinding()) {
		t.Error(m)
	}
}

// seeded are the identities that the scenarios of the providers seed and the examples share: Alice, Bob, Carol, Research, Archive and a page.
// They match only themselves.
var seeded = []string{
	"0b9a6c1e-6f0d-4c7a-9a43-2f1d5e8b7c10",
	"5d2f8e4a-1c3b-4e6f-8a9d-7b0c2e4f6a81",
	"8e9f0a1b-2c3d-4e5f-9a6b-7c8d9e0f1a2b",
	"7c1e2d3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f",
	"1f2e3d4c-5b6a-4789-8a0b-c1d2e3f4a5b6",
	"1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
}

// binding holds, for one message, the identity of the message that each identity of the example stands for, and the way back.
type binding struct{ to, from map[string]string }

func newBinding() binding {
	b := binding{to: map[string]string{}, from: map[string]string{}}
	for _, id := range seeded {
		b.to[id], b.from[id] = id, id
	}
	return b
}

// bind returns where the identity got of the message breaks the binding of the identity want of the example, if it does, and binds them otherwise.
func (b binding) bind(path, want, got string) []string {
	want, got = strings.ToLower(want), strings.ToLower(got)
	if bound, ok := b.to[want]; ok {
		if bound == got {
			return nil
		}
		return []string{fmt.Sprintf("%s: %s, want %s", path, show(got), show(bound))}
	}
	if _, ok := b.from[got]; ok {
		return []string{fmt.Sprintf("%s: %s, which the example has as another identity", path, show(got))}
	}
	b.to[want], b.from[got] = got, want
	return nil
}

func mismatches(path string, want, got any, b binding) []string {
	switch w := want.(type) {
	case map[string]any:
		g, ok := got.(map[string]any)
		if !ok {
			return []string{fmt.Sprintf("%s: %s, want an object", path, show(got))}
		}
		var found []string
		for _, k := range slices.Sorted(maps.Keys(w)) {
			if _, ok := g[k]; !ok {
				found = append(found, fmt.Sprintf("%s/%s: missing", path, k))
				continue
			}
			found = append(found, mismatches(path+"/"+k, w[k], g[k], b)...)
		}
		return found
	case []any:
		g, ok := got.([]any)
		if !ok || len(g) != len(w) {
			return []string{fmt.Sprintf("%s: %s, want %d items", path, show(got), len(w))}
		}
		var found []string
		for i := range w {
			found = append(found, mismatches(fmt.Sprintf("%s/%d", path, i), w[i], g[i], b)...)
		}
		return found
	case string:
		g, ok := got.(string)
		if ok && isUUID(w) && isUUID(g) {
			return b.bind(path, w, g)
		}
		if ok && isTime(w) && isTime(g) {
			return nil
		}
	}
	if !reflect.DeepEqual(want, got) {
		return []string{fmt.Sprintf("%s: %s, want %s", path, show(got), show(want))}
	}
	return nil
}

// show writes a value as JSON, so "1" and 1 read apart.
func show(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

func isUUID(s string) bool {
	_, err := event.ParseUUID(s)
	return err == nil
}

func isTime(s string) bool {
	_, err := time.Parse(time.RFC3339, s)
	return err == nil
}

// Stub serves the examples to the HTTP client of a consumer, in place of its provider: it answers the request of each example with its answer, and any other request with 404.
// The query strings are compared as sets of values, so the order of their parameters does not count.
func Stub(t testing.TB, examples ...Example) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for _, e := range examples {
			if e.Query == nil || !asked(e.Query, r) {
				continue
			}
			w.Header().Set("Content-Type", mediaType(e.Query.Response.Status))
			w.WriteHeader(e.Query.Response.Status)
			if e.Query.Response.Body != nil {
				_ = json.NewEncoder(w).Encode(e.Query.Response.Body)
			}
			return
		}
		http.Error(w, "no example asks "+r.Method+" "+r.URL.String(), http.StatusNotFound)
	}))
	t.Cleanup(server.Close)
	return server
}

func asked(q *Query, r *http.Request) bool {
	want, err := url.Parse(q.Request.Path)
	return err == nil && r.Method == q.Request.Method && r.URL.Path == want.Path && reflect.DeepEqual(r.URL.Query(), want.Query())
}
