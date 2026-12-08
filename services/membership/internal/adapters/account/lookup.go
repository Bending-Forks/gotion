// Package account asks Account for the user registered with an email address, through the client that oapi-codegen generates from the OpenAPI specification of Account and the query client of the chassis.
package account

//go:generate go tool oapi-codegen -config oapi-codegen.yaml ../../../../account/api/openapi.yaml

import (
	"context"
	"fmt"
	"net/http"

	"github.com/google/uuid"

	"github.com/Bending-Forks/gotion/services/membership/internal/app"
	"github.com/Bending-Forks/gotion/services/membership/internal/domain"
)

type Lookup struct {
	client *ClientWithResponses
}

var _ app.UserLookupService = (*Lookup)(nil)

// NewLookup returns the lookup of the Account at server, which it reaches through doer, the queryclient.Client of Account.
func NewLookup(server string, doer HttpRequestDoer) (*Lookup, error) {
	client, err := NewClientWithResponses(server, WithHTTPClient(doer))
	if err != nil {
		return nil, err
	}
	return &Lookup{client: client}, nil
}

// FindByEmail returns the user registered with email, or app.ErrNotRegistered when Account answers that nobody is; any failure of the query, or an answer outside the specification, is app.ErrUnavailable, so the command is refused.
func (l *Lookup) FindByEmail(ctx context.Context, email string) (domain.UserID, error) {
	resp, err := l.client.FindUserByEmailWithResponse(ctx, &FindUserByEmailParams{Email: Email(email)})
	if err != nil {
		return "", fmt.Errorf("%w: user of %q: %w", app.ErrUnavailable, email, err)
	}
	switch {
	// Only the problem of Account says nobody registered the address: a bare 404 may come from a wrong ACCOUNT_URL.
	case resp.StatusCode() == http.StatusNotFound && resp.ApplicationproblemJSON404 != nil && resp.ApplicationproblemJSON404.Status == http.StatusNotFound && resp.ApplicationproblemJSON404.Title != "":
		return "", app.ErrNotRegistered
	// A body without userId decodes to the nil UUID, which no user has.
	case resp.StatusCode() != http.StatusOK || resp.JSON200 == nil || resp.JSON200.UserId == uuid.Nil:
		return "", fmt.Errorf("%w: user of %q: Account answered %s %q", app.ErrUnavailable, email, resp.Status(), resp.Body)
	}
	return domain.UserID(resp.JSON200.UserId.String()), nil
}
