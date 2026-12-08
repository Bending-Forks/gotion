package contracttest

import (
	"bytes"
	"encoding/json"
	"fmt"
	"maps"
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
	raw   []byte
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
		examples[i] = Example{Name: file, raw: raw}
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
	envelope, err := event.Decode(e.raw)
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
	for _, raw := range published {
		var e map[string]any
		if err := json.Unmarshal(raw, &e); err != nil {
			t.Fatal(err)
		}
		if e["type"] != example.Event["type"] || e["version"] != example.Event["version"] {
			continue
		}
		validate(t, api, raw, e)
		m := mismatches("", example.Event, e)
		if len(m) == 0 {
			return
		}
		found = append(found, strings.Join(m, "; "))
	}
	if found == nil {
		t.Errorf("the scenario publishes no %v of version %v", example.Event["type"], example.Event["version"])
	}
	for _, m := range found {
		t.Errorf("an event of the scenario does not contain the example: %s", m)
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

// Answered checks that the answer of handler to the request of the example contains the answer the example expects.
func Answered(t *testing.T, handler http.Handler, example Example) {
	t.Helper()
	q := example.Query
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), q.Request.Method, q.Request.Path, nil))
	if rec.Code != q.Response.Status {
		t.Fatalf("%s %s: status %d with %s, want %d", q.Request.Method, q.Request.Path, rec.Code, rec.Body, q.Response.Status)
	}
	if q.Response.Body == nil {
		return
	}
	var body any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("%s %s: %v in %s", q.Request.Method, q.Request.Path, err, rec.Body)
	}
	Contains(t, q.Response.Body, body)
}

// Contains fails the test where got does not contain want: an object holds every field of the example and may hold others,
// an array holds as many items as the example, each containing the item at its place, and any other value equals the one of the example,
// except that an identity or a time stands for any UUID or any date-time, since the provider draws them.
func Contains(t *testing.T, want, got any) {
	t.Helper()
	for _, m := range mismatches("", want, got) {
		t.Error(m)
	}
}

func mismatches(path string, want, got any) []string {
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
			found = append(found, mismatches(path+"/"+k, w[k], g[k])...)
		}
		return found
	case []any:
		g, ok := got.([]any)
		if !ok || len(g) != len(w) {
			return []string{fmt.Sprintf("%s: %s, want %d items", path, show(got), len(w))}
		}
		var found []string
		for i := range w {
			found = append(found, mismatches(fmt.Sprintf("%s/%d", path, i), w[i], g[i])...)
		}
		return found
	case string:
		if g, ok := got.(string); ok && (isUUID(w) && isUUID(g) || isTime(w) && isTime(g)) {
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
			kind := "application/json"
			if e.Query.Response.Status >= http.StatusBadRequest {
				kind = "application/problem+json"
			}
			w.Header().Set("Content-Type", kind)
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
