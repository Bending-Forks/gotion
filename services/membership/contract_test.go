package main

import (
	"context"
	"log/slog"
	"net/http"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/Bending-Forks/gotion/packages/chassis/contracttest"
	"github.com/Bending-Forks/gotion/packages/chassis/postgres/postgrestest"
	pg "github.com/Bending-Forks/gotion/services/membership/internal/adapters/postgres"
	"github.com/Bending-Forks/gotion/services/membership/internal/adapters/rest"
	"github.com/Bending-Forks/gotion/services/membership/internal/app"
	"github.com/Bending-Forks/gotion/services/membership/internal/domain"
	"github.com/Bending-Forks/gotion/services/membership/migrations"
)

// Every example a consumer keeps in api/contracts/ must be in what Membership publishes or answers.
func TestTheContractsOfTheConsumers(t *testing.T) {
	t.Parallel()
	published := scenario(t)
	// The queries are asked of a Membership where Alice is an Admin and Bob an Editor of research.
	queries := api(t, domain.RestoreWorkspaceMembership(research, []domain.Member{{User: alice, Role: domain.Admin}, {User: bob, Role: domain.Editor}, {User: carol, Role: domain.Viewer}}))

	for _, example := range contracttest.Examples(t, "api/contracts/*/*.json") {
		t.Run(example.Name, func(t *testing.T) {
			if example.Query != nil {
				contracttest.Answered(t, "api", queries, example)
				return
			}
			contracttest.Published(t, "api", published, example)
		})
	}
}

// scenario returns the events of Membership when Alice creates archive and Account deletes it, and Alice, the Admin of research, makes Bob a Viewer, removes him and invites him back as an Editor, and Carol leaves.
func scenario(t *testing.T) [][]byte {
	t.Helper()
	pool := postgrestest.Open(t, migrations.FS)
	store := pg.NewStore(pool)
	policy := func(workspace domain.WorkspaceID, apply func(ctx context.Context) error) {
		t.Helper()
		if err := pgx.BeginFunc(t.Context(), pool, func(tx pgx.Tx) error {
			ctx, err := pg.WithTransaction(t.Context(), tx, workspace)
			if err != nil {
				return err
			}
			return apply(ctx)
		}); err != nil {
			t.Fatal(err)
		}
	}
	policy(archive, func(ctx context.Context) error {
		return app.NewCreateWorkspaceMembership(store, store).Handle(ctx, archive, alice)
	})
	policy(archive, func(ctx context.Context) error {
		return app.NewDeleteWorkspaceMembership(store, store).Handle(ctx, archive)
	})
	policy(research, func(ctx context.Context) error {
		return store.Save(ctx, domain.RestoreWorkspaceMembership(research, []domain.Member{{User: alice, Role: domain.Admin}, {User: bob, Role: domain.Editor}, {User: carol, Role: domain.Editor}}))
	})
	handlers, err := newAPI(pool, accountStub(t))
	if err != nil {
		t.Fatal(err)
	}
	h := rest.NewHandler(handlers, slog.New(slog.DiscardHandler))
	for _, c := range []struct {
		method, path, user, body string
		status                   int
	}{
		{http.MethodPut, "/v1/workspaces/" + research + "/members/" + bob + "/role", alice, `{"role":"Viewer"}`, http.StatusNoContent},
		{http.MethodDelete, "/v1/workspaces/" + research + "/members/" + bob, alice, "", http.StatusNoContent},
		{http.MethodPost, invitations(research), alice, `{"email":"bob@example.com","role":"Editor"}`, http.StatusCreated},
		{http.MethodPost, "/v1/workspaces/" + research + "/leave", carol, "", http.StatusNoContent},
	} {
		if r := call(t, h, c.method, c.path, c.user, c.body); r.status != c.status {
			t.Fatalf("%s %s: status %d with %s", c.method, c.path, r.status, r.raw)
		}
	}
	return contracttest.Outbox(t, pool)
}
