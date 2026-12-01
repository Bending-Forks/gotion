package directory

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"slices"

	"github.com/google/uuid"

	"github.com/Bending-Forks/gotion/services/gateway/internal/directory/account"
	"github.com/Bending-Forks/gotion/services/gateway/internal/directory/membership"
)

// batch is the most workspaces whose names Account gives in one query.
const batch = 100

// Doer sends a query to a service, as the queryclient.Client of the chassis does.
type Doer interface {
	Do(*http.Request) (*http.Response, error)
}

// Directory answers the Workspace directory of the user in X-User-Id, which the gateway sets from the sign-in token.
type Directory struct {
	membership *membership.ClientWithResponses
	account    *account.ClientWithResponses
	logger     *slog.Logger
}

// New asks Membership at membershipURL and Account at accountURL, each through its own Doer, and logs on logger why a directory failed.
func New(membershipURL string, toMembership Doer, accountURL string, toAccount Doer, logger *slog.Logger) (*Directory, error) {
	m, err := membership.NewClientWithResponses(membershipURL, membership.WithHTTPClient(toMembership))
	if err != nil {
		return nil, fmt.Errorf("client of Membership: %w", err)
	}
	a, err := account.NewClientWithResponses(accountURL, account.WithHTTPClient(toAccount))
	if err != nil {
		return nil, fmt.Errorf("client of Account: %w", err)
	}
	return &Directory{membership: m, account: a, logger: logger}, nil
}

// Entry is a workspace of the directory, as the client reads it.
type Entry struct {
	WorkspaceID uuid.UUID       `json:"workspaceId"`
	Name        string          `json:"name"`
	Role        membership.Role `json:"role"`
	Main        bool            `json:"main"`
}

func (d *Directory) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	user, err := uuid.Parse(r.Header.Get("X-User-Id"))
	if err != nil {
		problem(w, http.StatusUnauthorized, "Sign in again")
		return
	}
	entries, err := d.compose(r.Context(), user)
	if err != nil {
		// Either service failing fails the directory, rather than give an incomplete one.
		d.logger.Error("compose the Workspace directory", "error", err)
		problem(w, http.StatusServiceUnavailable, "The directory is not available now")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	// The status is sent: a failed write leaves nothing to answer.
	_ = json.NewEncoder(w).Encode(struct {
		Workspaces []Entry `json:"workspaces"`
	}{entries})
}

// compose joins the memberships of user with the names of their workspaces by WorkspaceId, leaving out a workspace deleted in Account, and marks the main workspace if it is among them.
func (d *Directory) compose(ctx context.Context, user uuid.UUID) ([]Entry, error) {
	memberships, err := d.membership.GetUserWorkspacesWithResponse(ctx, user)
	if err != nil {
		return nil, fmt.Errorf("ask Membership the workspaces of %s: %w", user, err)
	}
	if memberships.JSON200 == nil {
		return nil, fmt.Errorf("ask Membership the workspaces of %s: answered %s", user, memberships.Status())
	}
	entries := []Entry{}
	if len(memberships.JSON200.Workspaces) == 0 {
		return entries, nil
	}

	ids := make([]uuid.UUID, len(memberships.JSON200.Workspaces))
	for i, m := range memberships.JSON200.Workspaces {
		ids[i] = m.WorkspaceId
	}
	names := map[uuid.UUID]string{}
	for chunk := range slices.Chunk(ids, batch) {
		resp, err := d.account.GetWorkspaceNamesWithResponse(ctx, &account.GetWorkspaceNamesParams{Id: chunk})
		if err != nil {
			return nil, fmt.Errorf("ask Account the names of workspaces: %w", err)
		}
		if resp.JSON200 == nil {
			return nil, fmt.Errorf("ask Account the names of workspaces: answered %s", resp.Status())
		}
		for _, w := range resp.JSON200.Workspaces {
			names[w.WorkspaceId] = w.Name
		}
	}
	main, err := d.account.GetMainWorkspaceWithResponse(ctx, user)
	if err != nil {
		return nil, fmt.Errorf("ask Account the main workspace of %s: %w", user, err)
	}
	// A 404 is a user Account does not know, who has no main workspace.
	if main.JSON200 == nil && main.StatusCode() != http.StatusNotFound {
		return nil, fmt.Errorf("ask Account the main workspace of %s: answered %s", user, main.Status())
	}

	for _, m := range memberships.JSON200.Workspaces {
		if name, ok := names[m.WorkspaceId]; ok {
			isMain := main.JSON200 != nil && main.JSON200.WorkspaceId != nil && *main.JSON200.WorkspaceId == m.WorkspaceId
			entries = append(entries, Entry{WorkspaceID: m.WorkspaceId, Name: name, Role: m.Role, Main: isMain})
		}
	}
	return entries, nil
}

// problem answers with the error body of every service, as in RFC 9457.
func problem(w http.ResponseWriter, status int, title string) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	fmt.Fprintf(w, `{"title":%q,"status":%d}`, title, status)
}
