// Package membership asks Membership for the role of a user in a workspace and for the fellows of a user, through the client that oapi-codegen generates from the OpenAPI specification of Membership and the query client of the chassis.
package membership

//go:generate go tool oapi-codegen -config oapi-codegen.yaml ../../../../membership/api/openapi.yaml

import (
	"context"
	"fmt"
	"net/http"

	"github.com/google/uuid"

	"github.com/Bending-Forks/gotion/services/account/internal/app"
	"github.com/Bending-Forks/gotion/services/account/internal/domain"
)

type Lookup struct {
	client *ClientWithResponses
}

var (
	_ app.MembershipLookupService = (*Lookup)(nil)
	_ app.FellowLookup            = (*Lookup)(nil)
)

// NewLookup returns the lookup of the Membership at server, which it reaches through doer, the queryclient.Client of Membership.
func NewLookup(server string, doer HttpRequestDoer) (*Lookup, error) {
	client, err := NewClientWithResponses(server, WithHTTPClient(doer))
	if err != nil {
		return nil, err
	}
	return &Lookup{client: client}, nil
}

// RoleOf returns the role of user in workspace, or domain.ErrWorkspaceNotFound when Membership answers that the user is not a member; any failure of the query, or an answer outside the specification, is app.ErrUnavailable, so the command is refused.
func (l *Lookup) RoleOf(ctx context.Context, workspace domain.WorkspaceID, user domain.UserID) (domain.Role, error) {
	ws, err := uuid.Parse(string(workspace))
	if err != nil {
		return "", fmt.Errorf("workspace %q: %w", workspace, err)
	}
	member, err := uuid.Parse(string(user))
	if err != nil {
		return "", fmt.Errorf("user %q: %w", user, err)
	}
	resp, err := l.client.GetRoleWithResponse(ctx, ws, member)
	if err != nil {
		return "", fmt.Errorf("%w: role of %s in %s: %w", app.ErrUnavailable, user, workspace, err)
	}
	switch {
	// Only the problem of Membership says the user is not a member: a bare 404 may come from a wrong MEMBERSHIP_URL.
	case resp.StatusCode() == http.StatusNotFound && resp.ApplicationproblemJSON404 != nil && resp.ApplicationproblemJSON404.Status == http.StatusNotFound:
		return "", domain.ErrWorkspaceNotFound
	case resp.StatusCode() != http.StatusOK || resp.JSON200 == nil || !resp.JSON200.Role.Valid():
		return "", fmt.Errorf("%w: role of %s in %s: Membership answered %s %q", app.ErrUnavailable, user, workspace, resp.Status(), resp.Body)
	}
	return domain.Role(resp.JSON200.Role), nil
}

// FellowsAmong returns the users among those asked who share a workspace with user; any failure of the query, or an answer outside the specification, is app.ErrUnavailable.
func (l *Lookup) FellowsAmong(ctx context.Context, user domain.UserID, among []domain.UserID) ([]domain.UserID, error) {
	id, err := uuid.Parse(string(user))
	if err != nil {
		return nil, fmt.Errorf("user %q: %w", user, err)
	}
	asked := make([]Id, len(among))
	for i, a := range among {
		if asked[i], err = uuid.Parse(string(a)); err != nil {
			return nil, fmt.Errorf("user %q: %w", a, err)
		}
	}
	resp, err := l.client.FindFellowsWithResponse(ctx, id, &FindFellowsParams{UserId: asked})
	if err != nil {
		return nil, fmt.Errorf("%w: fellows of %s: %w", app.ErrUnavailable, user, err)
	}
	if resp.StatusCode() != http.StatusOK || resp.JSON200 == nil || resp.JSON200.Fellows == nil {
		return nil, fmt.Errorf("%w: fellows of %s: Membership answered %s %q", app.ErrUnavailable, user, resp.Status(), resp.Body)
	}
	fellows := make([]domain.UserID, len(resp.JSON200.Fellows))
	for i, f := range resp.JSON200.Fellows {
		fellows[i] = domain.UserID(f.UserId.String())
	}
	return fellows, nil
}
