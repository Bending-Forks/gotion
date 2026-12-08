package main

import (
	"net/http"
	"testing"

	"github.com/Bending-Forks/gotion/packages/chassis/contracttest"
)

// Every example a consumer keeps in api/contracts/ must be in what Account publishes or answers.
func TestTheContractsOfTheConsumers(t *testing.T) {
	t.Parallel()
	// The scenario of the events: Bob creates a workspace and Alice deletes Research.
	scenario := newAccount(t)
	if r := scenario.do(t, http.MethodPost, "/v1/workspaces", bob, `{"name":"Lab"}`); r.status != http.StatusCreated {
		t.Fatalf("create a workspace: status %d with %v", r.status, r.body)
	}
	if r := scenario.do(t, http.MethodDelete, "/v1/workspaces/"+research, alice, ""); r.status != http.StatusNoContent {
		t.Fatalf("delete Research: status %d with %v", r.status, r.body)
	}
	published := contracttest.Outbox(t, scenario.pool)
	// The queries are asked of an Account as newAccount seeds it.
	queries := newAccount(t)

	for _, example := range contracttest.Examples(t, "api/contracts/*/*.json") {
		t.Run(example.Name, func(t *testing.T) {
			if example.Query != nil {
				contracttest.Answered(t, queries.api, example)
				return
			}
			contracttest.Published(t, "api", published, example)
		})
	}
}
