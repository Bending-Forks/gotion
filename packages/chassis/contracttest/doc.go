// Package contracttest runs the consumer-driven contract tests of the Go services, on encoding/json, net/http/httptest and jackc/pgx/v5, which reads the outbox, with santhosh-tekuri/jsonschema to check an event against the schemas of its producer and an answer against the OpenAPI specification of its provider, which goccy/go-yaml reads.
// A consumer writes each interaction it expects, in the api/contracts/<consumer>/ folder of its provider, as an example: an event as it reads it, or a query with the answer it expects.
// The provider checks that what it publishes or answers contains each example, and the consumer reads each one with its real adapter.
package contracttest
