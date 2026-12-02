package postgres_test

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/Bending-Forks/gotion/services/account/internal/adapters/postgres"
	"github.com/Bending-Forks/gotion/services/account/internal/app"
	"github.com/Bending-Forks/gotion/services/account/internal/domain"
	"github.com/Bending-Forks/gotion/services/account/internal/testdb"
)

const alice = "0b9a6c1e-6f0d-4c7a-9a43-2f1d5e8b7c10"

func TestFirstWorkspace(t *testing.T) {
	t.Parallel()

	t.Run("a failure after the outbox write leaves no row and lets the event be applied again", func(t *testing.T) {
		t.Parallel()
		pool, users, workspaces, registered := registerAlice(t)
		broken := app.NewCreateFirstWorkspace(users, workspaces, failingPublisher{workspaces})

		if err := applyOnce(t.Context(), workspaces, broken, registered); !errors.Is(err, errBroken) {
			t.Fatalf("got %v, want the failure of the publisher", err)
		}
		assertRows(t, pool, 0)

		if err := applyOnce(t.Context(), workspaces, app.NewCreateFirstWorkspace(users, workspaces, workspaces), registered); err != nil {
			t.Fatal(err)
		}
		assertRows(t, pool, 1)
	})

	t.Run("an event applied again leaves one first workspace and one Workspace Created", func(t *testing.T) {
		t.Parallel()
		pool, users, workspaces, registered := registerAlice(t)
		policy := app.NewCreateFirstWorkspace(users, workspaces, workspaces)

		for range 2 {
			if err := applyOnce(t.Context(), workspaces, policy, registered); err != nil {
				t.Fatal(err)
			}
		}
		assertRows(t, pool, 1)

		var row []byte
		if err := pool.QueryRow(t.Context(), "SELECT payload FROM watermill_outbox").Scan(&row); err != nil {
			t.Fatal(err)
		}
		// The Forwarder of Watermill wraps the message with the topic it goes to.
		var forwarded struct {
			Topic   string `json:"destination_topic"`
			Payload []byte `json:"payload"`
		}
		if err := json.Unmarshal(row, &forwarded); err != nil {
			t.Fatal(err)
		}
		var envelope struct {
			Type        string
			Version     int
			AggregateID string `json:"aggregateId"`
			Data        postgres.WorkspaceCreatedV1
		}
		if err := json.Unmarshal(forwarded.Payload, &envelope); err != nil {
			t.Fatal(err)
		}
		if forwarded.Topic != postgres.Topic {
			t.Errorf("the event goes to %q, want %q", forwarded.Topic, postgres.Topic)
		}
		var workspace string
		if err := pool.QueryRow(t.Context(), "SELECT workspace_id FROM workspaces").Scan(&workspace); err != nil {
			t.Fatal(err)
		}
		if envelope.Type != "WorkspaceCreated" || envelope.Version != 1 || envelope.AggregateID != workspace ||
			envelope.Data.WorkspaceId != workspace || envelope.Data.CreatorId != alice {
			t.Errorf("event %+v, want Workspace Created of %s by Alice", envelope, workspace)
		}
	})
}

func registerAlice(t *testing.T) (*pgxpool.Pool, *postgres.Users, *postgres.Workspaces, domain.UserRegistered) {
	t.Helper()
	pool := testdb.Open(t)
	users := postgres.NewUsers(pool)
	email, err := domain.NewEmail("alice@example.com")
	if err != nil {
		t.Fatal(err)
	}
	hash, err := domain.NewPasswordHash("encoded-hash")
	if err != nil {
		t.Fatal(err)
	}
	user, registered, err := domain.RegisterUser(alice, email, hash)
	if err != nil {
		t.Fatal(err)
	}
	if err := users.Save(t.Context(), user); err != nil {
		t.Fatal(err)
	}
	return pool, users, postgres.NewWorkspaces(pool), registered
}

func applyOnce(ctx context.Context, workspaces *postgres.Workspaces, policy *app.CreateFirstWorkspace, registered domain.UserRegistered) error {
	return workspaces.ApplyOnce(ctx, registered, func(ctx context.Context) error { return policy.Handle(ctx, registered) })
}

// assertRows checks that the workspaces, the outbox and the record of the applied event each hold want rows.
func assertRows(t *testing.T, pool *pgxpool.Pool, want int) {
	t.Helper()
	for _, table := range []string{"workspaces", "watermill_outbox", "user_registered_applied"} {
		var n int
		if err := pool.QueryRow(t.Context(), "SELECT count(*) FROM "+table).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n != want {
			t.Errorf("%d rows in %s, want %d", n, table, want)
		}
	}
}

var errBroken = errors.New("broken after the outbox write")

// failingPublisher writes the event into the outbox, then fails, as a crash before the commit would.
type failingPublisher struct {
	app.WorkspaceCreatedPublisher
}

func (p failingPublisher) Publish(ctx context.Context, e domain.WorkspaceCreated) error {
	if err := p.WorkspaceCreatedPublisher.Publish(ctx, e); err != nil {
		return err
	}
	return errBroken
}
