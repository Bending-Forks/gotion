// Package membership asks Membership which users are members of a workspace, through the client that oapi-codegen generates from the OpenAPI specification of Membership and the query client of the chassis.
package membership

//go:generate go tool oapi-codegen -config oapi-codegen.yaml ../../../../membership/api/openapi.yaml

import (
	"context"
	"fmt"
	"net/http"

	"github.com/google/uuid"

	"github.com/Bending-Forks/gotion/services/discussion/internal/app"
	"github.com/Bending-Forks/gotion/services/discussion/internal/domain"
)

type Lookup struct {
	client *ClientWithResponses
}

var _ app.MembershipLookupService = (*Lookup)(nil)

// NewLookup returns the lookup of the Membership at server, which it reaches through doer, the queryclient.Client of Membership.
func NewLookup(server string, doer HttpRequestDoer) (*Lookup, error) {
	client, err := NewClientWithResponses(server, WithHTTPClient(doer))
	if err != nil {
		return nil, err
	}
	return &Lookup{client: client}, nil
}

// Members returns the users that are members of the workspace; any failure of the query is app.ErrUnavailable, so the command is refused.
func (l *Lookup) Members(ctx context.Context, workspace domain.WorkspaceID, users []domain.UserID) ([]domain.UserID, error) {
	ws, err := uuid.Parse(string(workspace))
	if err != nil {
		return nil, fmt.Errorf("workspace %q: %w", workspace, err)
	}
	ids := make([]uuid.UUID, len(users))
	for i, user := range users {
		if ids[i], err = uuid.Parse(string(user)); err != nil {
			return nil, fmt.Errorf("user %q: %w", user, err)
		}
	}
	resp, err := l.client.FindMembersWithResponse(ctx, ws, &FindMembersParams{UserId: ids})
	if err != nil {
		return nil, fmt.Errorf("%w: find members of %s: %w", app.ErrUnavailable, workspace, err)
	}
	if resp.StatusCode() != http.StatusOK || resp.JSON200 == nil {
		return nil, fmt.Errorf("%w: find members of %s: Membership answered %s", app.ErrUnavailable, workspace, resp.Status())
	}
	members := make([]domain.UserID, len(resp.JSON200.Members))
	for i, m := range resp.JSON200.Members {
		members[i] = domain.UserID(m.UserId.String())
	}
	return members, nil
}
