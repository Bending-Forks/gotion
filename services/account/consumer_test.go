package main

import (
	"context"
	"log/slog"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/IBM/sarama"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/Bending-Forks/gotion/packages/chassis/consumer"
	"github.com/Bending-Forks/gotion/packages/chassis/contracttest"
	chassisevent "github.com/Bending-Forks/gotion/packages/chassis/event"
	"github.com/Bending-Forks/gotion/packages/chassis/postgres/postgrestest"
	"github.com/Bending-Forks/gotion/services/account/internal/adapters/kafka"
	pg "github.com/Bending-Forks/gotion/services/account/internal/adapters/postgres"
	"github.com/Bending-Forks/gotion/services/account/internal/app"
	"github.com/Bending-Forks/gotion/services/account/migrations"
)

// Integration test against a real Kafka and PostgreSQL, in TEST_KAFKA_BROKERS and TEST_DATABASE_URL, skipped without them.
// The events of Membership go through the router of the chassis on a topic of one partition, so they are read in the order they were sent.
func TestClearTheMainWorkspaceAfterLosingIt(t *testing.T) {
	brokers := os.Getenv("TEST_KAFKA_BROKERS")
	if brokers == "" {
		t.Skip("TEST_KAFKA_BROKERS is not set")
	}
	pool := postgrestest.Open(t, migrations.FS)
	s := system{t: t, brokers: strings.Split(brokers, ","), pool: pool}
	// Bob's main workspace is Research, Carol has opened Teaching since she left Research, Dave and Erin work in Archive, and Last in Research.
	bob, carol, dave, erin, last, stranger := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	s.seed(map[string]string{bob: research, carol: teaching, dave: archive, erin: archive, last: research})

	membership := s.topic()
	logger := slog.New(slog.DiscardHandler)
	users := pg.NewUsers(pool)
	// A topic of the test in place of the one every service shares on a Kafka.
	router := consumer.NewRouter(s.brokers, membership+"-account", pool, logger)
	kafka.Register(router, membership, app.NewClearLostMainWorkspace(users, users, users), logger)
	s.run(router)

	removed := envelope("MemberRemoved", research, map[string]any{"workspaceId": research, "userId": bob})
	deleted := envelope("WorkspaceMembershipDeleted", archive, map[string]any{"workspaceId": archive})
	// Kafka delivers at least once: an event may arrive twice.
	s.publish(membership,
		removed, removed,
		envelope("MemberLeft", research, map[string]any{"workspaceId": research, "userId": carol}),
		deleted, deleted,
		envelope("MemberRemoved", research, map[string]any{"workspaceId": research, "userId": stranger}),
		envelope("MemberRemoved", research, map[string]any{"workspaceId": "research", "userId": last}),
		envelope("MemberLeft", research, map[string]any{"workspaceId": research}),
		envelope("MemberLeft", research, map[string]any{"workspaceId": research, "userId": last}),
	)
	// The last event is read after all the others: the events of a user Account does not know, and those outside the schema of Membership, are skipped without holding it up.
	deadline := time.Now().Add(60 * time.Second)
	for mainWorkspace(t, pool, last) != "" {
		if time.Now().After(deadline) {
			t.Fatal("the main workspace of the last user was not cleared within 60s")
		}
		time.Sleep(100 * time.Millisecond)
	}

	for _, tc := range []struct {
		name  string
		users []string
		want  string
	}{
		{"Member Removed clears the main workspace the user lost", []string{bob}, ""},
		{"a user who has opened another workspace since keeps it", []string{carol}, teaching},
		{"Workspace Membership Deleted clears it for every user whose main workspace it was", []string{dave, erin}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for _, user := range tc.users {
				if got := mainWorkspace(t, pool, user); got != tc.want {
					t.Errorf("main workspace of %s %q, want %q", user, got, tc.want)
				}
			}
		})
	}
}

// The events that Account expects of Membership, in its api/contracts/account/, clear the main workspace they take from a user.
func TestTheContractWithMembership(t *testing.T) {
	brokers := os.Getenv("TEST_KAFKA_BROKERS")
	if brokers == "" {
		t.Skip("TEST_KAFKA_BROKERS is not set")
	}
	pool := postgrestest.Open(t, migrations.FS)
	s := system{t: t, brokers: strings.Split(brokers, ","), pool: pool}
	var events []chassisevent.EventEnvelope
	// Each example takes from a user the workspace that was the main one: the member it names, or a user of the deleted membership.
	mains := map[string]string{}
	for _, example := range contracttest.Examples(t, "../membership/api/contracts/account/*.json") {
		if example.Query != nil {
			continue
		}
		e := example.Envelope(t)
		user, _ := e.Data["userId"].(string)
		if user == "" {
			user = uuid.NewString()
		}
		mains[user] = e.Data["workspaceId"].(string)
		events = append(events, e)
	}
	s.seed(mains)

	membership := s.topic()
	logger := slog.New(slog.DiscardHandler)
	users := pg.NewUsers(pool)
	router := consumer.NewRouter(s.brokers, membership+"-account", pool, logger)
	kafka.Register(router, membership, app.NewClearLostMainWorkspace(users, users, users), logger)
	s.run(router)
	s.publish(membership, events...)

	deadline := time.Now().Add(60 * time.Second)
	for user := range mains {
		for mainWorkspace(t, pool, user) != "" {
			if time.Now().After(deadline) {
				t.Fatalf("the main workspace of %s was not cleared within 60s", user)
			}
			time.Sleep(100 * time.Millisecond)
		}
	}
}

type system struct {
	t       *testing.T
	brokers []string
	pool    *pgxpool.Pool
}

// seed adds Research, Teaching and Archive, and each user with its main workspace.
func (s system) seed(mains map[string]string) {
	s.t.Helper()
	if _, err := s.pool.Exec(s.t.Context(), "INSERT INTO workspaces (workspace_id, name) VALUES ($1, 'Research'), ($2, 'Teaching'), ($3, 'Archive')", research, teaching, archive); err != nil {
		s.t.Fatal(err)
	}
	for user, main := range mains {
		if _, err := s.pool.Exec(s.t.Context(), "INSERT INTO users (user_id, email, password_hash, main_workspace_id) VALUES ($1, $2, 'hash', $3)", user, user+"@example.com", main); err != nil {
			s.t.Fatal(err)
		}
	}
}

// topic creates a topic with one partition and deletes it at the end of the test.
func (s system) topic() string {
	s.t.Helper()
	admin, err := sarama.NewClusterAdmin(s.brokers, sarama.NewConfig())
	if err != nil {
		s.t.Fatal(err)
	}
	s.t.Cleanup(func() { _ = admin.Close() })
	name := "account-test-" + uuid.NewString()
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
func (s system) publish(topic string, events ...chassisevent.EventEnvelope) {
	s.t.Helper()
	publisher, err := chassisevent.NewPublisher(s.brokers, slog.New(slog.DiscardHandler))
	if err != nil {
		s.t.Fatal(err)
	}
	defer func() { _ = publisher.Close() }()
	for i, e := range events {
		msg, err := chassisevent.NewMessage(s.t.Context(), e)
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

func envelope(eventType, aggregate string, data map[string]any) chassisevent.EventEnvelope {
	return chassisevent.EventEnvelope{
		EventId:     uuid.NewString(),
		Type:        eventType,
		Version:     1,
		AggregateId: aggregate,
		OccurredAt:  time.Now().UTC(),
		Data:        data,
	}
}
