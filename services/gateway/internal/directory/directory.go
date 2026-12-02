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
	"github.com/Bending-Forks/gotion/services/gateway/internal/problem"
)

// batch is the most workspaces whose names Account gives in one query.
const batch = 100

// Doer sends a query to a service, as the queryclient.Client of the chassis does.
type Doer interface {
	Do(*http.Request) (*http.Response, error)
}

// Composer answers the Workspace directory of the user in X-User-Id, which the gateway sets from the sign-in token.
type Composer struct {
	membership *membership.ClientWithResponses
	account    *account.ClientWithResponses
	logger     *slog.Logger
}

// New asks Membership at membershipURL and Account at accountURL, each through its own Doer, and logs on logger why a directory failed.
func New(membershipURL string, toMembership Doer, accountURL string, toAccount Doer, logger *slog.Logger) (*Composer, error) {
	m, err := membership.NewClientWithResponses(membershipURL, membership.WithHTTPClient(toMembership))
	if err != nil {
		return nil, fmt.Errorf("client of Membership: %w", err)
	}
	a, err := account.NewClientWithResponses(accountURL, account.WithHTTPClient(toAccount))
	if err != nil {
		return nil, fmt.Errorf("client of Account: %w", err)
	}
	return &Composer{membership: m, account: a, logger: logger}, nil
}

func (d *Composer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	user, err := uuid.Parse(r.Header.Get("X-User-Id"))
	if err != nil {
		problem.Write(w, http.StatusUnauthorized, "Sign in again")
		return
	}
	entries, err := d.compose(r.Context(), user)
	if err != nil {
		// Either service failing fails the directory, rather than give an incomplete one.
		d.logger.Error("compose the Workspace directory", "error", err)
		problem.Write(w, http.StatusServiceUnavailable, "The directory is not available now")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	// The status is sent: a failed write leaves nothing to answer.
	_ = json.NewEncoder(w).Encode(Directory{Workspaces: entries})
}

// compose joins the memberships of user with the names of their workspaces by WorkspaceId, leaving out a workspace deleted in Account, and marks the main workspace if it is among them.
func (d *Composer) compose(ctx context.Context, user uuid.UUID) ([]DirectoryEntry, error) {
	memberships, err := d.membership.GetUserWorkspacesWithResponse(ctx, user)
	if err != nil {
		return nil, fmt.Errorf("ask Membership the workspaces of %s: %w", user, err)
	}
	if memberships.JSON200 == nil || memberships.JSON200.Workspaces == nil {
		return nil, fmt.Errorf("ask Membership the workspaces of %s: answered %s %q", user, memberships.Status(), memberships.Body)
	}
	entries := []DirectoryEntry{}
	if len(memberships.JSON200.Workspaces) == 0 {
		return entries, nil
	}

	ids := make([]uuid.UUID, len(memberships.JSON200.Workspaces))
	for i, m := range memberships.JSON200.Workspaces {
		if m.WorkspaceId == uuid.Nil || !DirectoryEntryRole(m.Role).Valid() {
			return nil, fmt.Errorf("ask Membership the workspaces of %s: role %q in %s", user, m.Role, m.WorkspaceId)
		}
		ids[i] = m.WorkspaceId
	}
	names := map[uuid.UUID]string{}
	for chunk := range slices.Chunk(ids, batch) {
		resp, err := d.account.GetWorkspaceNamesWithResponse(ctx, &account.GetWorkspaceNamesParams{Id: chunk})
		if err != nil {
			return nil, fmt.Errorf("ask Account the names of workspaces: %w", err)
		}
		if resp.JSON200 == nil || resp.JSON200.Workspaces == nil {
			return nil, fmt.Errorf("ask Account the names of workspaces: answered %s %q", resp.Status(), resp.Body)
		}
		for _, w := range resp.JSON200.Workspaces {
			if w.WorkspaceId == uuid.Nil || w.Name == "" {
				return nil, fmt.Errorf("ask Account the names of workspaces: no name for %s", w.WorkspaceId)
			}
			names[w.WorkspaceId] = w.Name
		}
	}
	main, err := d.account.GetMainWorkspaceWithResponse(ctx, user)
	if err != nil {
		return nil, fmt.Errorf("ask Account the main workspace of %s: %w", user, err)
	}
	// The 404 of the contract is a user Account does not know, who has no main workspace.
	if main.JSON200 == nil && main.ApplicationproblemJSON404 == nil {
		return nil, fmt.Errorf("ask Account the main workspace of %s: answered %s %q", user, main.Status(), main.Body)
	}

	for _, m := range memberships.JSON200.Workspaces {
		if name, ok := names[m.WorkspaceId]; ok {
			isMain := main.JSON200 != nil && main.JSON200.WorkspaceId != nil && *main.JSON200.WorkspaceId == m.WorkspaceId
			entries = append(entries, DirectoryEntry{WorkspaceId: m.WorkspaceId, Name: name, Role: DirectoryEntryRole(m.Role), Main: isMain})
		}
	}
	return entries, nil
}
