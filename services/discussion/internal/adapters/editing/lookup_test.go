package editing_test

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/Bending-Forks/gotion/packages/chassis/contracttest"
	"github.com/Bending-Forks/gotion/services/discussion/internal/adapters/editing"
	"github.com/Bending-Forks/gotion/services/discussion/internal/app"
	"github.com/Bending-Forks/gotion/services/discussion/internal/domain"
)

func TestWorkspaceOfAPageEditingDoesNotKnow(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, contentType, body string
		want                    error
	}{
		{"a 404 with a problem is a page Editing does not know", "application/problem+json", `{"title":"Not Found","status":404}`, domain.ErrPageNotFound},
		{"a 404 without a problem, such as that of a route Editing does not serve, is no answer", "application/json; charset=utf-8", `{"message":"Route GET:/internal/v1/pages/x/workspace not found","error":"Not Found","statusCode":404}`, app.ErrUnavailable},
		{"a 404 whose problem lacks its status is no answer", "application/problem+json", `{}`, app.ErrUnavailable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", tc.contentType)
				w.WriteHeader(http.StatusNotFound)
				_, _ = io.WriteString(w, tc.body)
			}))
			t.Cleanup(server.Close)
			lookup, err := editing.NewLookup(server.URL, server.Client())
			if err != nil {
				t.Fatal(err)
			}
			if _, err := lookup.WorkspaceOf(t.Context(), "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"); !errors.Is(err, tc.want) {
				t.Errorf("WorkspaceOf: error = %v, want %v", err, tc.want)
			}
		})
	}
}

func TestWorkspaceOfAPageWithoutAWorkspaceIsNoAnswer(t *testing.T) {
	t.Parallel()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{}`)
	}))
	t.Cleanup(server.Close)
	lookup, err := editing.NewLookup(server.URL, server.Client())
	if err != nil {
		t.Fatal(err)
	}
	if got, err := lookup.WorkspaceOf(t.Context(), "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"); !errors.Is(err, app.ErrUnavailable) {
		t.Errorf("WorkspaceOf = %q, %v; want ErrUnavailable", got, err)
	}
}

// The answer that Discussion expects of Editing, in its api/contracts/discussion/, reads as the workspace it names.
func TestTheContractWithEditing(t *testing.T) {
	t.Parallel()
	example := contracttest.Examples(t, "../../../../editing/api/contracts/discussion/get-page-workspace.json")[0]
	stub := contracttest.Stub(t, example)
	lookup, err := editing.NewLookup(stub.URL, stub.Client())
	if err != nil {
		t.Fatal(err)
	}
	got, err := lookup.WorkspaceOf(t.Context(), "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d")
	if want := example.Query.Response.Body.(map[string]any)["workspaceId"]; err != nil || string(got) != want {
		t.Errorf("WorkspaceOf = %q, %v; want %v", got, err, want)
	}
}
