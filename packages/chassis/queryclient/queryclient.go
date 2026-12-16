package queryclient

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"

	"github.com/sony/gobreaker/v2"
)

// Client sends the queries of one service to another. It is the HttpRequestDoer of the client that oapi-codegen generates from the OpenAPI specification of the callee: pass it with WithHTTPClient.
type Client struct {
	http    *http.Client
	timeout time.Duration
	breaker *gobreaker.CircuitBreaker[*http.Response]
}

// errCallerGaveUp marks a call that ended because its caller canceled it or reached its own deadline, not because of the callee.
var errCallerGaveUp = errors.New("the caller gave up")

// openPeriod is how long the circuit stays open before it lets a trial call through.
const openPeriod = 5 * time.Second

// New returns a Client named name whose calls each take at most timeout, retry included, behind a circuit breaker with the defaults of gobreaker, which opens after more than 5 consecutive failed calls, except that it stays open for openPeriod and that a call the caller gives up on, canceled or past its own deadline, counts neither as a failure nor as a success.
func New(timeout time.Duration, name string) *Client {
	breaker := gobreaker.Settings{Name: name, Timeout: openPeriod, IsExcluded: func(err error) bool { return errors.Is(err, errCallerGaveUp) }}
	return &Client{http: &http.Client{}, timeout: timeout, breaker: gobreaker.NewCircuitBreaker[*http.Response](breaker)}
}

// Do sends req and returns the answer of the callee, a 4xx included. Any error means the callee did not answer: the call failed, timed out, got a 5xx twice or found the circuit open, and the adapter refuses the command (fail closed).
func (c *Client) Do(req *http.Request) (*http.Response, error) {
	ctx, cancel := context.WithTimeout(req.Context(), c.timeout)
	defer cancel()
	attempted := false
	resp, err := c.breaker.Execute(func() (*http.Response, error) {
		attempted = true
		resp, err := c.send(ctx, req)
		// The queries only read, so one retry is safe; a body that cannot be read again is not resent.
		if err != nil && ctx.Err() == nil && (req.Body == nil || req.GetBody != nil) {
			resp, err = c.send(ctx, req)
		}
		// Only the timeout of the client, not the context of the caller, says that the callee is too slow.
		if err != nil && req.Context().Err() != nil {
			err = fmt.Errorf("%w: %w", errCallerGaveUp, err)
		}
		return resp, err
	})
	// The transport closes the body of the caller only if an attempt sends it: not when the circuit refuses the call, nor when each attempt sends a copy from GetBody.
	if req.Body != nil && (!attempted || req.GetBody != nil) {
		req.Body.Close()
	}
	if err != nil {
		return nil, fmt.Errorf("query %s: %w", c.breaker.Name(), err)
	}
	return resp, nil
}

// send makes one attempt. It reads the whole body, so that the timeout covers it and the cancel of Do does not cut it.
func (c *Client) send(ctx context.Context, req *http.Request) (*http.Response, error) {
	attempt := req.Clone(ctx)
	if req.GetBody != nil {
		body, err := req.GetBody()
		if err != nil {
			return nil, err
		}
		attempt.Body = body
	}
	resp, err := c.http.Do(attempt)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	// Checked before the body is read, so that a slow body of a 5xx does not take the time of the retry.
	if resp.StatusCode >= http.StatusInternalServerError {
		return nil, fmt.Errorf("%s %s answered %s", req.Method, req.URL, resp.Status)
	}
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	resp.Body = io.NopCloser(bytes.NewReader(body))
	return resp, nil
}
