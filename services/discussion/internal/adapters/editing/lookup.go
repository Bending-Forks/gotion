// Package editing asks Editing for the workspace of a page, through the client that oapi-codegen generates from the OpenAPI specification of Editing and the query client of the chassis.
package editing

//go:generate go tool oapi-codegen -config oapi-codegen.yaml ../../../../editing/api/openapi.yaml

import (
	"context"
	"fmt"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/Bending-Forks/gotion/services/discussion/internal/app"
	"github.com/Bending-Forks/gotion/services/discussion/internal/domain"
)

type Lookup struct {
	client *ClientWithResponses
}

var _ app.PageLookupService = (*Lookup)(nil)

// NewLookup returns the lookup of the Editing at server, which it reaches through doer, the queryclient.Client of Editing.
func NewLookup(server string, doer HttpRequestDoer) (*Lookup, error) {
	client, err := NewClientWithResponses(server, WithHTTPClient(doer))
	if err != nil {
		return nil, err
	}
	return &Lookup{client: client}, nil
}

// WorkspaceOf returns domain.ErrPageNotFound when Editing has no such page, and app.ErrUnavailable for any other failure, so the command is refused.
func (l *Lookup) WorkspaceOf(ctx context.Context, page domain.PageID) (domain.WorkspaceID, error) {
	id, err := uuid.Parse(string(page))
	if err != nil {
		return "", fmt.Errorf("page %q: %w", page, err)
	}
	resp, err := l.client.GetPageWorkspaceWithResponse(ctx, id)
	if err != nil {
		return "", fmt.Errorf("%w: get the workspace of page %s: %w", app.ErrUnavailable, page, err)
	}
	switch {
	case resp.StatusCode() == http.StatusOK && resp.JSON200 != nil && resp.JSON200.WorkspaceId != uuid.Nil:
		return domain.WorkspaceID(resp.JSON200.WorkspaceId.String()), nil
	// Only the problem of the specification is an answer about the page: a 404 of a route Editing does not serve is not, nor a problem without its status.
	case resp.StatusCode() == http.StatusNotFound && strings.HasPrefix(resp.HTTPResponse.Header.Get("Content-Type"), "application/problem+json") &&
		resp.ApplicationproblemJSON404 != nil && resp.ApplicationproblemJSON404.Status == http.StatusNotFound:
		return "", domain.ErrPageNotFound
	default:
		return "", fmt.Errorf("%w: get the workspace of page %s: Editing answered %s %q", app.ErrUnavailable, page, resp.Status(), resp.Body)
	}
}
