package postgres_test

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/Bending-Forks/gotion/packages/chassis/event"
	"github.com/Bending-Forks/gotion/packages/chassis/postgres/postgrestest"
	"github.com/Bending-Forks/gotion/services/membership/internal/adapters/postgres"
	"github.com/Bending-Forks/gotion/services/membership/internal/app"
	"github.com/Bending-Forks/gotion/services/membership/internal/domain"
	"github.com/Bending-Forks/gotion/services/membership/migrations"
)

const (
	alice    domain.UserID      = "0b9a6c1e-6f0d-4c7a-9a43-2f1d5e8b7c10"
	bob      domain.UserID      = "5d2f8e4a-1c3b-4e6f-8a9d-7b0c2e4f6a81"
	research domain.WorkspaceID = "7c1e2d3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f"
	unknown  domain.WorkspaceID = "9e8d7c6b-5a49-4382-9170-6f5e4d3c2b1a"
	archive  domain.WorkspaceID = "1f2e3d4c-5b6a-4789-8a0b-c1d2e3f4a5b6"
	carol    domain.UserID      = "8e9f0a1b-2c3d-4e5f-9a6b-7c8d9e0f1a2b"
)

func TestStore(t *testing.T) {
	t.Parallel()
	pool := postgrestest.Open(t, migrations.FS)
	store := postgres.NewStore(pool)
	ctx := t.Context()
	// inTransaction runs fn as the router of the consumers runs a handler: in a transaction of its own, with the lock of the workspace.
	inTransaction := func(fn func(ctx context.Context) error) error {
		return pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
			ctx, err := postgres.WithTransaction(ctx, tx, research)
			if err != nil {
				return err
			}
			return fn(ctx)
		})
	}

	created, joined, err := domain.CreateWorkspaceMembership(research, alice)
	if err != nil {
		t.Fatal(err)
	}
	if err := inTransaction(func(ctx context.Context) error {
		if err := store.Save(ctx, created); err != nil {
			return err
		}
		return store.PublishMemberJoined(ctx, joined)
	}); err != nil {
		t.Fatal(err)
	}

	t.Run("a saved membership is found with its members", func(t *testing.T) {
		found, err := store.Find(ctx, research)
		if err != nil {
			t.Fatal(err)
		}
		if want := []domain.Member{{User: alice, Role: domain.Admin}}; found.Workspace() != research || !slices.Equal(found.Members(), want) {
			t.Errorf("found %s with %+v, want %s with %+v", found.Workspace(), found.Members(), research, want)
		}
	})
	t.Run("a workspace with no membership is not found", func(t *testing.T) {
		if _, err := store.Find(ctx, unknown); !errors.Is(err, domain.ErrMembershipNotFound) {
			t.Errorf("error = %v, want ErrMembershipNotFound", err)
		}
	})
	t.Run("saving a membership again stores the members and the invitations it has now", func(t *testing.T) {
		changed := domain.RestoreWorkspaceMembership(research, []domain.Member{{User: alice, Role: domain.Admin}, {User: bob, Role: domain.Viewer}})
		invited, err := changed.Invite(alice, carol, domain.Editor)
		if err != nil {
			t.Fatal(err)
		}
		if err := inTransaction(func(ctx context.Context) error {
			if err := store.Save(ctx, changed); err != nil {
				return err
			}
			return store.PublishMemberInvited(ctx, invited)
		}); err != nil {
			t.Fatal(err)
		}
		found, err := store.Find(ctx, research)
		if err != nil {
			t.Fatal(err)
		}
		if want := changed.Members(); !slices.Equal(found.Members(), want) {
			t.Errorf("members = %+v, want %+v", found.Members(), want)
		}
		want, err := domain.NewInvitation(carol, domain.Editor, alice)
		if err != nil {
			t.Fatal(err)
		}
		if got := found.Invitations(); !slices.Equal(got, []domain.Invitation{want}) {
			t.Errorf("invitations = %+v, want %+v", got, want)
		}
	})
	t.Run("a write outside a transaction is refused", func(t *testing.T) {
		for name, write := range map[string]func() error{
			"save":    func() error { return store.Save(ctx, created) },
			"delete":  func() error { return store.Delete(ctx, research) },
			"publish": func() error { return store.PublishMemberJoined(ctx, joined) },
		} {
			if err := write(); err == nil {
				t.Errorf("%s outside a transaction: no error", name)
			}
		}
	})
	t.Run("a deleted membership is not found", func(t *testing.T) {
		if err := inTransaction(func(ctx context.Context) error {
			if err := store.Delete(ctx, research); err != nil {
				return err
			}
			return store.PublishWorkspaceMembershipDeleted(ctx, domain.WorkspaceMembershipDeleted{Workspace: research})
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := store.Find(ctx, research); !errors.Is(err, domain.ErrMembershipNotFound) {
			t.Errorf("error = %v, want ErrMembershipNotFound", err)
		}
		var invitations int
		if err := pool.QueryRow(ctx, "SELECT count(*) FROM invitations WHERE workspace_id = $1", research).Scan(&invitations); err != nil || invitations != 0 {
			t.Errorf("%d invitations left (%v), want none", invitations, err)
		}
	})
	t.Run("the events go into the outbox, keyed by their workspace", func(t *testing.T) {
		events := outbox(t, pool)
		if len(events) != 3 {
			t.Fatalf("%d events in the outbox, want Member Joined, Member Invited and Workspace Membership Deleted", len(events))
		}
		for i, want := range []struct {
			eventType string
			data      map[string]any
		}{
			{"MemberJoined", map[string]any{"workspaceId": string(research), "userId": string(alice), "role": "Admin"}},
			{"MemberInvited", map[string]any{"workspaceId": string(research), "inviteeId": string(carol), "role": "Editor", "invitedBy": string(alice)}},
			{"WorkspaceMembershipDeleted", map[string]any{"workspaceId": string(research)}},
		} {
			e := events[i]
			if e.Type != want.eventType || e.Version != 1 || e.AggregateId != string(research) || !maps.Equal(e.Data, want.data) {
				t.Errorf("event %d = %+v, want %s with %v", i, e, want.eventType, want.data)
			}
		}
	})
}

func TestStoreFindsTheWorkspacesOfAUser(t *testing.T) {
	t.Parallel()
	pool := postgrestest.Open(t, migrations.FS)
	store := postgres.NewStore(pool)
	ctx := t.Context()
	for _, membership := range []*domain.WorkspaceMembership{
		domain.RestoreWorkspaceMembership(research, []domain.Member{{User: alice, Role: domain.Admin}, {User: bob, Role: domain.Viewer}}),
		domain.RestoreWorkspaceMembership(archive, []domain.Member{{User: alice, Role: domain.Admin}, {User: bob, Role: domain.Editor}}),
	} {
		if err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
			ctx, err := postgres.WithTransaction(ctx, tx, membership.Workspace())
			if err != nil {
				return err
			}
			return store.Save(ctx, membership)
		}); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		name string
		user domain.UserID
		want []app.WorkspaceRole
	}{
		{"every workspace of the user, with the role in each, in the order of their identities", bob, []app.WorkspaceRole{{Workspace: archive, Role: domain.Editor}, {Workspace: research, Role: domain.Viewer}}},
		{"a user of no workspace has none", carol, []app.WorkspaceRole{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := store.WorkspacesOf(ctx, tc.user)
			if err != nil || !slices.Equal(got, tc.want) {
				t.Errorf("WorkspacesOf(%s) = (%+v, %v), want %+v", tc.user, got, err, tc.want)
			}
		})
	}
}

func TestStoreKeepsNothingOfAFailedTransaction(t *testing.T) {
	t.Parallel()
	pool := postgrestest.Open(t, migrations.FS)
	store := postgres.NewStore(pool)
	ctx := t.Context()
	membership, joined, err := domain.CreateWorkspaceMembership(research, alice)
	if err != nil {
		t.Fatal(err)
	}
	failure := errors.New("the handler fails after its writes")
	err = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		ctx, err := postgres.WithTransaction(ctx, tx, research)
		if err != nil {
			return err
		}
		if err := store.Save(ctx, membership); err != nil {
			return err
		}
		if err := store.PublishMemberJoined(ctx, joined); err != nil {
			return err
		}
		return failure
	})
	if !errors.Is(err, failure) {
		t.Fatalf("error = %v, want the failure", err)
	}
	if _, err := store.Find(ctx, research); !errors.Is(err, domain.ErrMembershipNotFound) {
		t.Errorf("Find = %v, want ErrMembershipNotFound", err)
	}
	if events := outbox(t, pool); len(events) != 0 {
		t.Errorf("outbox = %+v, want no event", events)
	}
}

func TestACommandLoadsTheMembershipOnlyOnceItHoldsTheLock(t *testing.T) {
	t.Parallel()
	pool := postgrestest.Open(t, migrations.FS)
	store := postgres.NewStore(pool)
	ctx := t.Context()
	twoAdmins := domain.RestoreWorkspaceMembership(research, []domain.Member{{User: alice, Role: domain.Admin}, {User: bob, Role: domain.Viewer}, {User: carol, Role: domain.Admin}})
	if err := store.InTransaction(ctx, research, func(ctx context.Context) error { return store.Save(ctx, twoAdmins) }); err != nil {
		t.Fatal(err)
	}

	// Alice leaves in a transaction that holds the lock of research while Carol tries to leave too.
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()
	held, err := postgres.WithTransaction(ctx, tx, research)
	if err != nil {
		t.Fatal(err)
	}
	carolLeaves := make(chan error, 1)
	go func() { carolLeaves <- app.NewLeaveWorkspace(store, store, store).Handle(ctx, research, carol) }()
	waitForALockWaiter(t, tx)
	membership, err := store.Find(held, research)
	if err != nil {
		t.Fatal(err)
	}
	left, err := membership.Leave(alice)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Save(held, membership); err != nil {
		t.Fatal(err)
	}
	if err := store.PublishMemberLeft(held, left); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}

	if err := <-carolLeaves; !errors.Is(err, domain.ErrLastAdmin) {
		t.Fatalf("Carol leaving after Alice: %v, want ErrLastAdmin", err)
	}
	found, err := store.Find(ctx, research)
	if want := []domain.Member{{User: bob, Role: domain.Viewer}, {User: carol, Role: domain.Admin}}; err != nil || !slices.Equal(found.Members(), want) {
		t.Fatalf("Find = (%v, %v), want %+v", found, err, want)
	}
	if events := outbox(t, pool); len(events) != 1 || events[0].Type != "MemberLeft" {
		t.Errorf("outbox = %+v, want only the Member Left of Alice", events)
	}
}

// waitForALockWaiter returns once a transaction on the database of db waits for an advisory lock; it asks through db, so it needs no connection of its own.
func waitForALockWaiter(t *testing.T, db interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	for ; ctx.Err() == nil; time.Sleep(10 * time.Millisecond) {
		var waiting bool
		if err := db.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database()))`).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		if waiting {
			return
		}
	}
	t.Fatal("no transaction waits for the lock of the workspace")
}

// outbox returns the events written into the outbox, in order, checking that each goes to the topic of Membership.
func outbox(t *testing.T, pool interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}) []event.EventEnvelope {
	t.Helper()
	rows, err := pool.Query(t.Context(), `SELECT payload FROM watermill_outbox ORDER BY "offset"`)
	if err != nil {
		t.Fatal(err)
	}
	payloads, err := pgx.CollectRows(rows, pgx.RowTo[[]byte])
	if err != nil {
		t.Fatal(err)
	}
	var events []event.EventEnvelope
	for _, payload := range payloads {
		// The Forwarder keeps each message with the topic it goes to.
		var forwarded struct {
			DestinationTopic string `json:"destination_topic"`
			Payload          []byte `json:"payload"`
		}
		if err := json.Unmarshal(payload, &forwarded); err != nil {
			t.Fatal(err)
		}
		if forwarded.DestinationTopic != postgres.Topic {
			t.Errorf("topic %q, want %q", forwarded.DestinationTopic, postgres.Topic)
		}
		e, err := event.Decode(forwarded.Payload)
		if err != nil {
			t.Fatal(err)
		}
		events = append(events, e)
	}
	return events
}

func TestStoreRunsACommandInATransactionOfItsOwn(t *testing.T) {
	t.Parallel()
	pool := postgrestest.Open(t, migrations.FS)
	store := postgres.NewStore(pool)
	ctx := t.Context()
	membership := domain.RestoreWorkspaceMembership(research, []domain.Member{{User: alice, Role: domain.Admin}, {User: bob, Role: domain.Viewer}})

	failure := errors.New("the command fails after its writes")
	err := store.InTransaction(ctx, research, func(ctx context.Context) error {
		if err := store.Save(ctx, membership); err != nil {
			return err
		}
		if err := store.PublishMemberLeft(ctx, domain.MemberLeft{Workspace: research, User: carol}); err != nil {
			return err
		}
		return failure
	})
	if !errors.Is(err, failure) {
		t.Fatalf("error = %v, want the failure", err)
	}
	if _, err := store.Find(ctx, research); !errors.Is(err, domain.ErrMembershipNotFound) {
		t.Fatalf("after a failed command Find = %v, want ErrMembershipNotFound", err)
	}

	if err := store.InTransaction(ctx, research, func(ctx context.Context) error {
		if err := store.Save(ctx, membership); err != nil {
			return err
		}
		if err := store.PublishMemberRoleChanged(ctx, domain.MemberRoleChanged{Workspace: research, User: bob, Role: domain.Editor}); err != nil {
			return err
		}
		if err := store.PublishMemberRemoved(ctx, domain.MemberRemoved{Workspace: research, User: bob}); err != nil {
			return err
		}
		return store.PublishMemberLeft(ctx, domain.MemberLeft{Workspace: research, User: carol})
	}); err != nil {
		t.Fatal(err)
	}
	if found, err := store.Find(ctx, research); err != nil || !slices.Equal(found.Members(), membership.Members()) {
		t.Fatalf("Find = (%v, %v), want the saved members", found, err)
	}
	events := outbox(t, pool)
	if len(events) != 3 {
		t.Fatalf("%d events in the outbox, want only those of the command that committed", len(events))
	}
	for i, want := range []struct {
		eventType string
		data      map[string]any
	}{
		{"MemberRoleChanged", map[string]any{"workspaceId": string(research), "userId": string(bob), "role": "Editor"}},
		{"MemberRemoved", map[string]any{"workspaceId": string(research), "userId": string(bob)}},
		{"MemberLeft", map[string]any{"workspaceId": string(research), "userId": string(carol)}},
	} {
		e := events[i]
		if e.Type != want.eventType || e.Version != 1 || e.AggregateId != string(research) || !maps.Equal(e.Data, want.data) {
			t.Errorf("event %d = %+v, want %s with %v", i, e, want.eventType, want.data)
		}
	}
}

func TestStoreFindsTheFellowsOfAUser(t *testing.T) {
	t.Parallel()
	const (
		dave  domain.UserID = "2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d"
		erin  domain.UserID = "3b4c5d6e-7f8a-4b9c-8d1e-2f3a4b5c6d7e"
		frank domain.UserID = "4c5d6e7f-8a9b-4c0d-9e2f-3a4b5c6d7e8f"
	)
	pool := postgrestest.Open(t, migrations.FS)
	store := postgres.NewStore(pool)
	ctx := t.Context()
	invitation := func(invitee, by domain.UserID) domain.Invitation {
		t.Helper()
		i, err := domain.NewInvitation(invitee, domain.Editor, by)
		if err != nil {
			t.Fatal(err)
		}
		return i
	}
	// Carol is invited to research, where Alice and Bob are members, and to archive, where Dave is a member and Erin is invited too
	for _, membership := range []*domain.WorkspaceMembership{
		domain.RestoreWorkspaceMembership(research, []domain.Member{{User: alice, Role: domain.Admin}, {User: bob, Role: domain.Editor}}, invitation(carol, alice)),
		domain.RestoreWorkspaceMembership(archive, []domain.Member{{User: dave, Role: domain.Admin}}, invitation(carol, dave), invitation(erin, dave)),
	} {
		if err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
			ctx, err := postgres.WithTransaction(ctx, tx, membership.Workspace())
			if err != nil {
				return err
			}
			return store.Save(ctx, membership)
		}); err != nil {
			t.Fatal(err)
		}
	}
	everyone := []domain.UserID{alice, bob, carol, dave, erin, frank}
	for _, tc := range []struct {
		name string
		user domain.UserID
		want []domain.UserID
	}{
		{"a member's fellows are the other members and the invitees of their workspaces", alice, []domain.UserID{bob, carol}},
		{"an invitee's fellows are the members of the workspaces they are invited to, not the other invitees", carol, []domain.UserID{alice, bob, dave}},
		{"an invitee is a fellow of the members only", erin, []domain.UserID{dave}},
		{"a user of no workspace has no fellows", frank, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := store.FellowsAmong(ctx, tc.user, everyone)
			slices.Sort(got)
			slices.Sort(tc.want)
			if err != nil || !slices.Equal(got, tc.want) {
				t.Errorf("FellowsAmong(%s) = (%v, %v), want %v", tc.user, got, err, tc.want)
			}
		})
	}
	if got, err := store.FellowsAmong(ctx, alice, []domain.UserID{bob}); err != nil || !slices.Equal(got, []domain.UserID{bob}) {
		t.Errorf("FellowsAmong(alice, [bob]) = (%v, %v), want only those asked", got, err)
	}
}
