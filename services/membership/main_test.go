package main

import (
	"context"
	"encoding/json"
	"log/slog"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/IBM/sarama"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/Bending-Forks/gotion/packages/chassis/consumer"
	"github.com/Bending-Forks/gotion/packages/chassis/contracttest"
	"github.com/Bending-Forks/gotion/packages/chassis/event"
	"github.com/Bending-Forks/gotion/packages/chassis/postgres/postgrestest"
	"github.com/Bending-Forks/gotion/services/membership/internal/adapters/kafka"
	pg "github.com/Bending-Forks/gotion/services/membership/internal/adapters/postgres"
	"github.com/Bending-Forks/gotion/services/membership/internal/app"
	"github.com/Bending-Forks/gotion/services/membership/migrations"
)

// Integration test against a real Kafka and PostgreSQL, in TEST_KAFKA_BROKERS and TEST_DATABASE_URL, skipped without them.
// The events of Account go through the router of the chassis on a topic of one partition, so they are read in the order they were sent.
func TestMembershipFollowsTheWorkspacesOfAccount(t *testing.T) {
	brokers := os.Getenv("TEST_KAFKA_BROKERS")
	if brokers == "" {
		t.Skip("TEST_KAFKA_BROKERS is not set")
	}
	pool := postgrestest.Open(t, migrations.FS)
	s := system{t: t, brokers: strings.Split(brokers, ","), pool: pool}
	account := s.topic()
	logger := slog.New(slog.DiscardHandler)
	store := pg.NewStore(pool)
	// A topic of the test in place of the one every service shares on a Kafka.
	router := consumer.NewRouter(s.brokers, account+"-membership", pool, logger)
	kafka.Register(router, account, app.NewCreateWorkspaceMembership(store, store), app.NewDeleteWorkspaceMembership(store, store), logger)
	s.run(router)

	alice, bob := uuid.NewString(), uuid.NewString()
	research, archive, last := uuid.NewString(), uuid.NewString(), uuid.NewString()
	created := envelope("WorkspaceCreated", research, map[string]any{"workspaceId": research, "creatorId": alice})
	deleted := envelope("WorkspaceDeleted", archive, map[string]any{"workspaceId": archive})
	// Kafka delivers at least once: each event is sent twice, and the second copy must change nothing.
	s.publish(account,
		created, created,
		envelope("WorkspaceCreated", archive, map[string]any{"workspaceId": archive, "creatorId": bob}),
		deleted, deleted,
		envelope("WorkspaceCreated", uuid.NewString(), map[string]any{"workspaceId": "research", "creatorId": alice}),
		envelope("WorkspaceCreated", uuid.NewString(), map[string]any{"workspaceId": uuid.NewString()}),
		envelope("WorkspaceCreated", uuid.NewString(), map[string]any{"workspaceId": strings.ReplaceAll(uuid.NewString(), "-", ""), "creatorId": alice}),
		envelope("WorkspaceCreated", last, map[string]any{"workspaceId": last, "creatorId": bob}),
	)
	// The last event is read after all the others.
	deadline := time.Now().Add(60 * time.Second)
	for len(s.members(last)) == 0 {
		if time.Now().After(deadline) {
			t.Fatal("the membership of the last workspace was not created within 60s")
		}
		time.Sleep(100 * time.Millisecond)
	}

	t.Run("Workspace Created delivered twice creates one membership with its creator as Admin", func(t *testing.T) {
		if got, want := s.members(research), []string{alice + " Admin"}; !slices.Equal(got, want) {
			t.Errorf("members = %v, want %v", got, want)
		}
	})
	t.Run("Workspace Deleted deletes the membership", func(t *testing.T) {
		if got := s.members(archive); len(got) != 0 {
			t.Errorf("members = %v, want none", got)
		}
	})
	t.Run("an event outside the schema of Account is skipped", func(t *testing.T) {
		var n int
		if err := pool.QueryRow(t.Context(), "SELECT count(DISTINCT workspace_id) FROM members").Scan(&n); err != nil || n != 2 {
			t.Errorf("%d memberships (%v), want those of research and of the last workspace", n, err)
		}
	})
	t.Run("each change goes into the outbox once", func(t *testing.T) {
		want := []string{"MemberJoined " + research, "MemberJoined " + archive, "WorkspaceMembershipDeleted " + archive, "MemberJoined " + last}
		if got := s.outbox(); !slices.Equal(got, want) {
			t.Errorf("outbox = %v, want %v", got, want)
		}
	})
}

// The events that Membership expects of Account, in its api/contracts/membership/, create the membership of the workspace with its creator as Admin, then delete it.
func TestTheContractWithAccount(t *testing.T) {
	brokers := os.Getenv("TEST_KAFKA_BROKERS")
	if brokers == "" {
		t.Skip("TEST_KAFKA_BROKERS is not set")
	}
	pool := postgrestest.Open(t, migrations.FS)
	s := system{t: t, brokers: strings.Split(brokers, ","), pool: pool}
	account := s.topic()
	logger := slog.New(slog.DiscardHandler)
	store := pg.NewStore(pool)
	router := consumer.NewRouter(s.brokers, account+"-membership", pool, logger)
	kafka.Register(router, account, app.NewCreateWorkspaceMembership(store, store), app.NewDeleteWorkspaceMembership(store, store), logger)
	s.run(router)

	examples := map[string]event.EventEnvelope{}
	for _, example := range contracttest.Examples(t, "../account/api/contracts/membership/*.json") {
		if example.Query == nil {
			e := example.Envelope(t)
			examples[e.Type] = e
		}
	}
	created, deleted := examples["WorkspaceCreated"], examples["WorkspaceDeleted"]
	workspace := created.Data["workspaceId"].(string)
	until := func(what string, done func() bool) {
		t.Helper()
		for deadline := time.Now().Add(60 * time.Second); !done(); time.Sleep(100 * time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatalf("%s within 60s", what)
			}
		}
	}

	s.publish(account, created)
	want := []string{created.Data["creatorId"].(string) + " Admin"}
	until("the membership was not created with its creator as Admin", func() bool { return slices.Equal(s.members(workspace), want) })
	if deleted.Data["workspaceId"] != workspace {
		t.Fatalf("Workspace Deleted of %v, want the workspace created, %s", deleted.Data["workspaceId"], workspace)
	}
	s.publish(account, deleted)
	until("the membership was not deleted", func() bool { return len(s.members(workspace)) == 0 })
}

type system struct {
	t       *testing.T
	brokers []string
	pool    *pgxpool.Pool
}

// topic creates a topic with one partition and deletes it at the end of the test.
func (s system) topic() string {
	s.t.Helper()
	admin, err := sarama.NewClusterAdmin(s.brokers, sarama.NewConfig())
	if err != nil {
		s.t.Fatal(err)
	}
	s.t.Cleanup(func() { _ = admin.Close() })
	name := "membership-test-" + uuid.NewString()
	if err := admin.CreateTopic(name, &sarama.TopicDetail{NumPartitions: 1, ReplicationFactor: 1}, false); err != nil {
		s.t.Fatal(err)
	}
	s.t.Cleanup(func() { _ = admin.DeleteTopic(name) })
	return name
}

// run reads the events with router until the end of the test.
func (s system) run(router *consumer.Router) {
	ctx, cancel := context.WithCancel(s.t.Context())
	done := make(chan error, 1)
	go func() { done <- router.Run(ctx) }()
	s.t.Cleanup(func() {
		cancel()
		if err := <-done; err != nil {
			s.t.Errorf("Run: %v", err)
		}
	})
}

// publish sends the events to topic in order, with the publisher of the chassis. A new topic may not answer at once, so the first event is tried until it is sent.
func (s system) publish(topic string, events ...event.EventEnvelope) {
	s.t.Helper()
	publisher, err := event.NewPublisher(s.brokers, slog.New(slog.DiscardHandler))
	if err != nil {
		s.t.Fatal(err)
	}
	defer func() { _ = publisher.Close() }()
	for i, e := range events {
		msg, err := event.NewMessage(s.t.Context(), e)
		if err != nil {
			s.t.Fatal(err)
		}
		deadline := time.Now().Add(30 * time.Second)
		for err := publisher.Publish(topic, msg); err != nil; err = publisher.Publish(topic, msg) {
			if i > 0 || time.Now().After(deadline) {
				s.t.Fatalf("publish %s: %v", e.Type, err)
			}
			time.Sleep(200 * time.Millisecond)
		}
	}
}

// members returns each member of the workspace with its role.
func (s system) members(workspace string) []string {
	s.t.Helper()
	rows, err := s.pool.Query(s.t.Context(), "SELECT user_id::text || ' ' || role FROM members WHERE workspace_id = $1 ORDER BY user_id", workspace)
	if err != nil {
		s.t.Fatal(err)
	}
	members, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		s.t.Fatal(err)
	}
	return members
}

// outbox returns the type and the aggregate of each event in the outbox, in order.
func (s system) outbox() []string {
	s.t.Helper()
	rows, err := s.pool.Query(s.t.Context(), `SELECT payload FROM watermill_outbox ORDER BY transaction_id, "offset"`)
	if err != nil {
		s.t.Fatal(err)
	}
	payloads, err := pgx.CollectRows(rows, pgx.RowTo[[]byte])
	if err != nil {
		s.t.Fatal(err)
	}
	var events []string
	for _, payload := range payloads {
		var forwarded struct {
			Payload []byte `json:"payload"`
		}
		if err := json.Unmarshal(payload, &forwarded); err != nil {
			s.t.Fatal(err)
		}
		e, err := event.Decode(forwarded.Payload)
		if err != nil {
			s.t.Fatal(err)
		}
		events = append(events, e.Type+" "+e.AggregateId)
	}
	return events
}

func envelope(eventType, aggregate string, data map[string]any) event.EventEnvelope {
	return event.EventEnvelope{
		EventId:     uuid.NewString(),
		Type:        eventType,
		Version:     1,
		AggregateId: aggregate,
		OccurredAt:  time.Now().UTC(),
		Data:        data,
	}
}
