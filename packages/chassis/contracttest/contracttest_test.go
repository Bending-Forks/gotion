package contracttest

import (
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
)

func TestMismatches(t *testing.T) {
	t.Parallel()
	const (
		event     = "9f8e7d6c-5b4a-4392-8170-6e5d4c3b2a19"
		workspace = "4d5e6f70-8192-4a3b-8c4d-5e6f708192a3"
		other     = "2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f"
		alice     = "0b9a6c1e-6f0d-4c7a-9a43-2f1d5e8b7c10"
		bob       = "5d2f8e4a-1c3b-4e6f-8a9d-7b0c2e4f6a81"
		at        = "2026-12-01T09:30:00Z"
		message   = `{"eventId":%q,"aggregateId":%q,"occurredAt":%q,"type":"MemberRoleChanged","data":{"workspaceId":%q,"userId":%q,"role":%q,"ids":[{"n":1}]}}`
	)
	example := fmt.Sprintf(message, event, workspace, at, workspace, bob, "Editor")
	for _, tc := range []struct {
		name, got string
		want      []string
	}{
		{"other drawn identities, another time and fields the consumer does not read pass",
			`{"eventId":"` + other + `","aggregateId":"7E6D5C4B-3A29-4817-9F6E-5D4C3B2A1908","occurredAt":"2026-12-08T10:00:00.123+01:00","type":"MemberRoleChanged","extra":true,"data":{"workspaceId":"7e6d5c4b-3a29-4817-9f6e-5d4c3b2a1908","userId":"5D2F8E4A-1C3B-4E6F-8A9D-7B0C2E4F6A81","role":"Editor","ids":[{"n":1,"m":2}]}}`, nil},
		{"another seeded identity", fmt.Sprintf(message, event, workspace, at, workspace, alice, "Editor"), []string{`/data/userId: "` + alice + `", want "` + bob + `"`}},
		{"an aggregate that is not the one of the body", fmt.Sprintf(message, event, workspace, at, other, bob, "Editor"), []string{`/data/workspaceId: "` + other + `", want "` + workspace + `"`}},
		{"a drawn identity that is a seeded one", fmt.Sprintf(message, event, alice, at, alice, bob, "Editor"), []string{`/aggregateId: "` + alice + `", which the example has as another identity`, `/data/workspaceId: "` + alice + `", which the example has as another identity`}},
		{"two drawn identities that are one", fmt.Sprintf(message, workspace, workspace, at, workspace, bob, "Editor"), []string{`/eventId: "` + workspace + `", which the example has as another identity`}},
		{"a field renamed", strings.Replace(example, `"role"`, `"newRole"`, 1), []string{"/data/role: missing"}},
		{"another value", fmt.Sprintf(message, event, workspace, at, workspace, bob, "Writer"), []string{`/data/role: "Writer", want "Editor"`}},
		{"another type", strings.Replace(example, `{"n":1}`, `{"n":"1"}`, 1), []string{`/data/ids/0/n: "1", want 1`}},
		{"an identity that is no longer a UUID", fmt.Sprintf(message, "7", workspace, at, workspace, bob, "Editor"), []string{`/eventId: "7", want "` + event + `"`}},
		{"a time that is no longer a date-time", fmt.Sprintf(message, event, workspace, "2026-99-99T99:99:99Z", workspace, bob, "Editor"), []string{`/occurredAt: "2026-99-99T99:99:99Z", want "` + at + `"`}},
		{"another number of items", strings.Replace(example, `[{"n":1}]`, `[]`, 1), []string{"/data/ids: [], want 1 items"}},
		{"an object turned into a value", `{"eventId":"` + event + `","aggregateId":"` + workspace + `","occurredAt":"` + at + `","type":"MemberRoleChanged","data":"Editor"}`, []string{`/data: "Editor", want an object`}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := mismatches("", decode(t, example), decode(t, tc.got), newBinding()); !slices.Equal(got, tc.want) {
				t.Errorf("mismatches %q, want %q", got, tc.want)
			}
		})
	}
}

func TestKebab(t *testing.T) {
	t.Parallel()
	for name, want := range map[string]string{"MemberRoleChanged": "member-role-changed", "PageDeleted": "page-deleted"} {
		if got := kebab(name); got != want {
			t.Errorf("kebab(%q) = %q, want %q", name, got, want)
		}
	}
}

func TestStubAnswersTheRequestOfAnExampleOnly(t *testing.T) {
	t.Parallel()
	var q Query
	if err := json.Unmarshal([]byte(`{"request":{"method":"GET","path":"/members?userId=a&workspace=w"},"response":{"status":200,"body":{"members":[]}}}`), &q); err != nil {
		t.Fatal(err)
	}
	server := Stub(t, Example{Name: "members.json", Query: &q})
	for _, tc := range []struct {
		method, path string
		status       int
	}{
		{http.MethodGet, "/members?workspace=w&userId=a", http.StatusOK},
		{http.MethodGet, "/members?userId=a", http.StatusNotFound},
		{http.MethodPost, "/members?userId=a&workspace=w", http.StatusNotFound},
	} {
		req, err := http.NewRequestWithContext(t.Context(), tc.method, server.URL+tc.path, nil)
		if err != nil {
			t.Fatal(err)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = res.Body.Close()
		if res.StatusCode != tc.status {
			t.Errorf("%s %s: status %d, want %d", tc.method, tc.path, res.StatusCode, tc.status)
		}
	}
}

func TestAnsweredWantsTheMediaTypeAndTheSchemaOfTheStatus(t *testing.T) {
	t.Parallel()
	var q Query
	if err := json.Unmarshal([]byte(`{"request":{"method":"GET","path":"/role"},"response":{"status":404,"body":{"status":404}}}`), &q); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, kind, body string
		fails            bool
	}{
		{"a Problem", "application/problem+json", `{"title":"Not Found","status":404}`, false},
		{"a Problem with a charset", "application/problem+json; charset=utf-8", `{"title":"Not Found","status":404}`, false},
		{"plain JSON", "application/json", `{"title":"Not Found","status":404}`, true},
		{"text", "text/plain", `{"title":"Not Found","status":404}`, true},
		{"a Problem without the title the specification requires", "application/problem+json", `{"status":404}`, true},
		{"a Problem with a title of another type", "application/problem+json", `{"title":404,"status":404}`, true},
	} {
		handler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", tc.kind)
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(tc.body))
		})
		if got := answered(t.Context(), "testdata/openapi.yaml", handler, &q); (len(got) > 0) != tc.fails {
			t.Errorf("%s: %q, want a failure %v", tc.name, got, tc.fails)
		}
	}
}

func TestServes(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		path string
		want bool
	}{
		{"/users/a/workspaces", true},
		{"/users//workspaces", false},
		{"/users/a/workspaces/b", false},
		{"/users/a/names", false},
	} {
		if got := serves("/users/{userId}/workspaces", tc.path); got != tc.want {
			t.Errorf("serves(%q) = %v, want %v", tc.path, got, tc.want)
		}
	}
}

func decode(t *testing.T, s string) any {
	t.Helper()
	var v any
	if err := json.Unmarshal([]byte(s), &v); err != nil {
		t.Fatal(err)
	}
	return v
}
