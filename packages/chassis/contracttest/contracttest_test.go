package contracttest

import (
	"encoding/json"
	"net/http"
	"slices"
	"testing"
)

func TestMismatches(t *testing.T) {
	t.Parallel()
	const example = `{"eventId":"0b9a6c1e-6f0d-4c7a-9a43-2f1d5e8b7c10","occurredAt":"2026-12-01T09:30:00Z","type":"MemberRoleChanged","data":{"role":"Editor","ids":[{"n":1}]}}`
	for _, tc := range []struct {
		name, got string
		want      []string
	}{
		{"another identity, another time and a field the consumer does not read pass", `{"eventId":"5D2F8E4A-1C3B-4E6F-8A9D-7B0C2E4F6A81","occurredAt":"2026-12-08T10:00:00.123+01:00","type":"MemberRoleChanged","extra":true,"data":{"role":"Editor","ids":[{"n":1,"m":2}]}}`, nil},
		{"a field renamed", `{"eventId":"0b9a6c1e-6f0d-4c7a-9a43-2f1d5e8b7c10","occurredAt":"2026-12-01T09:30:00Z","type":"MemberRoleChanged","data":{"newRole":"Editor","ids":[{"n":1}]}}`, []string{"/data/role: missing"}},
		{"another value", `{"eventId":"0b9a6c1e-6f0d-4c7a-9a43-2f1d5e8b7c10","occurredAt":"2026-12-01T09:30:00Z","type":"MemberRoleChanged","data":{"role":"Writer","ids":[{"n":1}]}}`, []string{`/data/role: "Writer", want "Editor"`}},
		{"another type", `{"eventId":"0b9a6c1e-6f0d-4c7a-9a43-2f1d5e8b7c10","occurredAt":"2026-12-01T09:30:00Z","type":"MemberRoleChanged","data":{"role":"Editor","ids":[{"n":"1"}]}}`, []string{`/data/ids/0/n: "1", want 1`}},
		{"an identity that is no longer a UUID", `{"eventId":"7","occurredAt":"2026-12-01T09:30:00Z","type":"MemberRoleChanged","data":{"role":"Editor","ids":[{"n":1}]}}`, []string{`/eventId: "7", want "0b9a6c1e-6f0d-4c7a-9a43-2f1d5e8b7c10"`}},
		{"a time that is no longer a date-time", `{"eventId":"0b9a6c1e-6f0d-4c7a-9a43-2f1d5e8b7c10","occurredAt":"2026-12-01","type":"MemberRoleChanged","data":{"role":"Editor","ids":[{"n":1}]}}`, []string{`/occurredAt: "2026-12-01", want "2026-12-01T09:30:00Z"`}},
		{"another number of items", `{"eventId":"0b9a6c1e-6f0d-4c7a-9a43-2f1d5e8b7c10","occurredAt":"2026-12-01T09:30:00Z","type":"MemberRoleChanged","data":{"role":"Editor","ids":[]}}`, []string{"/data/ids: [], want 1 items"}},
		{"an object turned into a value", `{"eventId":"0b9a6c1e-6f0d-4c7a-9a43-2f1d5e8b7c10","occurredAt":"2026-12-01T09:30:00Z","type":"MemberRoleChanged","data":"Editor"}`, []string{`/data: "Editor", want an object`}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := mismatches("", decode(t, example), decode(t, tc.got)); !slices.Equal(got, tc.want) {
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

func decode(t *testing.T, s string) any {
	t.Helper()
	var v any
	if err := json.Unmarshal([]byte(s), &v); err != nil {
		t.Fatal(err)
	}
	return v
}
