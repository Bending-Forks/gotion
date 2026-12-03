package main

import (
	"context"
	"fmt"
	"log/slog"
	"net/url"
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
	"github.com/Bending-Forks/gotion/packages/chassis/event"
	"github.com/Bending-Forks/gotion/packages/chassis/postgres"
	"github.com/Bending-Forks/gotion/services/notification/internal/adapters/kafka"
	"github.com/Bending-Forks/gotion/services/notification/migrations"
)

// Integration test against a real Kafka and PostgreSQL, in TEST_KAFKA_BROKERS and TEST_DATABASE_URL, skipped without them.
// Every event is published twice: Kafka delivers at least once, and a repeated event must raise nothing more.
func TestNotificationsOfInvitationsAndMentions(t *testing.T) {
	brokers := os.Getenv("TEST_KAFKA_BROKERS")
	if brokers == "" {
		t.Skip("TEST_KAFKA_BROKERS is not set")
	}
	pool := openDatabase(t)
	s := system{t: t, brokers: strings.Split(brokers, ","), pool: pool}
	membership, discussion := s.topic(), s.topic()
	logger := slog.New(slog.DiscardHandler)
	// The topics of the test in place of those of Register, which every service shares on a Kafka.
	router := consumer.NewRouter(s.brokers, membership+"-notification", pool, logger)
	router.Handle(membership, "MemberInvited", 1, kafka.MemberInvited(logger))
	router.Handle(discussion, "CommentPosted", 1, kafka.CommentPosted(logger))
	s.run(router)

	alice, bob, carol := uuid.NewString(), uuid.NewString(), uuid.NewString()
	research, page, thread, comment := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	invited := envelope("MemberInvited", research, map[string]any{"workspaceId": research, "inviteeId": bob, "role": "Editor", "invitedBy": alice})
	posted := envelope("CommentPosted", thread, map[string]any{
		"threadId": thread, "commentId": comment, "workspaceId": research, "pageId": page, "authorId": alice, "mentions": []string{bob, alice},
	})
	s.publish(membership, invited, invited, envelope("MemberInvited", research, map[string]any{"workspaceId": research, "inviteeId": carol, "role": "Viewer", "invitedBy": alice}))
	s.publish(discussion, posted, posted, envelope("CommentPosted", thread, map[string]any{
		"threadId": thread, "commentId": uuid.NewString(), "workspaceId": research, "pageId": page, "authorId": alice, "mentions": []string{carol},
	}))
	// The events of one aggregate are read in order, so once Carol has both her notifications the repeated events have been read twice.
	deadline := time.Now().Add(60 * time.Second)
	for len(s.notificationsOf(carol)) < 2 {
		if time.Now().After(deadline) {
			t.Fatal("Carol was not told of her invitation and of her mention within 60s")
		}
		time.Sleep(100 * time.Millisecond)
	}

	t.Run("Receive a workspace invitation", func(t *testing.T) {
		want := notification{Recipient: bob, Subject: "invitation", Workspace: research, By: alice, Status: "raised"}
		if got := s.notificationsOf(bob, "invitation"); !slices.Equal(got, []notification{want}) {
			t.Fatalf("Bob has %+v, want %+v", got, want)
		}
	})
	t.Run("Receive a mention", func(t *testing.T) {
		want := notification{Recipient: bob, Subject: "mention", Workspace: research, By: alice, Page: page, Thread: thread, Comment: comment, Status: "raised"}
		if got := s.notificationsOf(bob, "mention"); !slices.Equal(got, []notification{want}) {
			t.Fatalf("Bob has %+v, want %+v", got, want)
		}
	})
	t.Run("Mention oneself", func(t *testing.T) {
		if got := s.notificationsOf(alice); len(got) > 0 {
			t.Fatalf("Alice was told of her own mention: %+v", got)
		}
	})
}

type system struct {
	t       *testing.T
	brokers []string
	pool    *pgxpool.Pool
}

// topic creates a topic with three partitions, as compose.yaml does, and deletes it at the end of the test.
func (s system) topic() string {
	s.t.Helper()
	admin, err := sarama.NewClusterAdmin(s.brokers, sarama.NewConfig())
	if err != nil {
		s.t.Fatal(err)
	}
	s.t.Cleanup(func() { _ = admin.Close() })
	name := "notification-test-" + uuid.NewString()
	if err := admin.CreateTopic(name, &sarama.TopicDetail{NumPartitions: 3, ReplicationFactor: 1}, false); err != nil {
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

type notification struct {
	Recipient, Subject, Workspace, By, Page, Thread, Comment, Status string
}

// notificationsOf returns the notifications of user, of the subjects given or of all.
func (s system) notificationsOf(user string, subjects ...string) []notification {
	s.t.Helper()
	rows, err := s.pool.Query(s.t.Context(), `SELECT recipient, subject, workspace_id, by_user, coalesce(page_id::text, ''), coalesce(thread_id::text, ''), coalesce(comment_id::text, ''), status
		FROM notifications WHERE recipient = $1`, user)
	if err != nil {
		s.t.Fatal(err)
	}
	found, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (notification, error) {
		var n notification
		err := row.Scan(&n.Recipient, &n.Subject, &n.Workspace, &n.By, &n.Page, &n.Thread, &n.Comment, &n.Status)
		return n, err
	})
	if err != nil {
		s.t.Fatal(err)
	}
	if len(subjects) == 0 {
		return found
	}
	return slices.DeleteFunc(found, func(n notification) bool { return !slices.Contains(subjects, n.Subject) })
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

// openDatabase creates a database with the migrations of Notification on the server in TEST_DATABASE_URL and drops it at the end of the test; it skips the test without a server.
func openDatabase(t *testing.T) *pgxpool.Pool {
	t.Helper()
	server := os.Getenv("TEST_DATABASE_URL")
	if server == "" {
		t.Skip("TEST_DATABASE_URL is not set")
	}
	ctx := t.Context()
	// t.Context() is cancelled before the cleanups run.
	cleanup := context.WithoutCancel(ctx)
	admin, err := pgx.Connect(ctx, server)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = admin.Close(cleanup) })
	name := fmt.Sprintf("notification_test_%d", time.Now().UnixNano())
	if _, err := admin.Exec(ctx, "CREATE DATABASE "+name); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := admin.Exec(cleanup, "DROP DATABASE "+name+" WITH (FORCE)"); err != nil {
			t.Error(err)
		}
	})
	u, err := url.Parse(server)
	if err != nil {
		t.Fatal(err)
	}
	u.Path = "/" + name
	pool, err := postgres.Open(ctx, u.String(), migrations.FS)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return pool
}
