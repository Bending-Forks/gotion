package main

import (
	"net/http"
	"testing"

	"github.com/Bending-Forks/gotion/packages/chassis/contracttest"
)

// Every example a consumer keeps in api/contracts/ must be in what Account publishes or answers.
func TestTheContractsOfTheConsumers(t *testing.T) {
	t.Parallel()
	// The scenario of the events: Bob creates a workspace, then deletes it.
	scenario := newAccount(t)
	r := scenario.do(t, http.MethodPost, "/v1/workspaces", bob, `{"name":"Lab"}`)
	lab, _ := r.body["workspaceId"].(string)
	if r.status != http.StatusCreated {
		t.Fatalf("create a workspace: status %d with %v", r.status, r.body)
	}
	scenario.membership.mu.Lock()
	scenario.membership.roles[[2]string{lab, bob}] = "Admin"
	scenario.membership.mu.Unlock()
	if r := scenario.do(t, http.MethodDelete, "/v1/workspaces/"+lab, bob, ""); r.status != http.StatusNoContent {
		t.Fatalf("delete the workspace: status %d with %v", r.status, r.body)
	}
	published := contracttest.Outbox(t, scenario.pool)
	// The queries are asked of an Account as newAccount seeds it.
	queries := newAccount(t)

	for _, example := range contracttest.Examples(t, "api/contracts/*/*.json") {
		t.Run(example.Name, func(t *testing.T) {
			if example.Query != nil {
				contracttest.Answered(t, "api", queries.api, example)
				return
			}
			contracttest.Published(t, "api", published, example)
		})
	}
}
