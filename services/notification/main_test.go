package main

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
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
	"github.com/Bending-Forks/gotion/services/notification/internal/adapters/kafka"
	pg "github.com/Bending-Forks/gotion/services/notification/internal/adapters/postgres"
	"github.com/Bending-Forks/gotion/services/notification/internal/adapters/rest"
	"github.com/Bending-Forks/gotion/services/notification/internal/domain"
	"github.com/Bending-Forks/gotion/services/notification/migrations"
)

// Integration test against a real Kafka and PostgreSQL, in TEST_KAFKA_BROKERS and TEST_DATABASE_URL, skipped without them.
// Every event is published twice: Kafka delivers at least once, and a repeated event must raise nothing more.
func TestNotificationsOfInvitationsAndMentions(t *testing.T) {
	brokers := os.Getenv("TEST_KAFKA_BROKERS")
	if brokers == "" {
		t.Skip("TEST_KAFKA_BROKERS is not set")
	}
	pool := postgrestest.Open(t, migrations.FS)
	s := system{t: t, brokers: strings.Split(brokers, ","), pool: pool}
	membership, discussion := s.topic(), s.topic()
	logger := slog.New(slog.DiscardHandler)
	// Topics of the test in place of those every service shares on a Kafka.
	router := consumer.NewRouter(s.brokers, membership+"-notification", pool, logger)
	kafka.Register(router, membership, discussion, logger)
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

// The events that Notification expects of Membership and Discussion, in their api/contracts/notification/, applied by the router of the chassis with the handlers
// that main.go registers, raise an invitation for the invitee and a mention for each user the comment mentions.
func TestTheContractsWithMembershipAndDiscussion(t *testing.T) {
	pool := postgrestest.Open(t, migrations.FS)
	s := system{t: t, pool: pool}
	logger := slog.New(slog.DiscardHandler)
	router := consumer.NewRouter(nil, "notification", pool, logger)
	kafka.Register(router, "membership", "discussion", logger)
	invited := contracttest.Examples(t, "../membership/api/contracts/notification/member-invited.json")[0]
	posted := contracttest.Examples(t, "../discussion/api/contracts/notification/comment-posted.json")[0]
	for topic, e := range map[string]contracttest.Example{"membership": invited, "discussion": posted} {
		if err := router.Deliver(t.Context(), topic, e.Raw); err != nil {
			t.Fatal(err)
		}
	}

	i := invited.Envelope(t).Data
	id := func(data map[string]any, k string) string { v, _ := data[k].(string); return v }
	want := notification{Recipient: id(i, "inviteeId"), Subject: "invitation", Workspace: id(i, "workspaceId"), By: id(i, "invitedBy"), Status: "raised"}
	if got := s.notificationsOf(want.Recipient, "invitation"); !slices.Equal(got, []notification{want}) {
		t.Errorf("Member Invited: the invitee has %+v, want %+v", got, want)
	}
	p := posted.Envelope(t).Data
	mentions, _ := p["mentions"].([]any)
	for _, m := range mentions {
		want := notification{Recipient: m.(string), Subject: "mention", Workspace: id(p, "workspaceId"), By: id(p, "authorId"), Page: id(p, "pageId"), Thread: id(p, "threadId"), Comment: id(p, "commentId"), Status: "raised"}
		if got := s.notificationsOf(want.Recipient, "mention"); !slices.Equal(got, []notification{want}) {
			t.Errorf("Comment Posted: %s has %+v, want %+v", want.Recipient, got, want)
		}
	}
	if len(mentions) == 0 {
		t.Error("the example of Comment Posted mentions nobody")
	}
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

// Integration test of the client API against a real PostgreSQL, in TEST_DATABASE_URL, skipped without it.
func TestReadTheNotifications(t *testing.T) {
	pool := postgrestest.Open(t, migrations.FS)
	store := pg.NewStore(pool)
	api := rest.NewHandler(newAPI(pool), slog.New(slog.DiscardHandler))
	alice, bob := uuid.NewString(), uuid.NewString()
	research, page, thread, comment := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	raise := func(t *testing.T, recipient string, subject domain.Subject) string {
		t.Helper()
		n, _ := domain.Raise(domain.NotificationID(uuid.NewString()), domain.UserID(recipient), subject)
		if err := store.Save(t.Context(), n); err != nil {
			t.Fatal(err)
		}
		return string(n.ID())
	}
	call := func(t *testing.T, method, path, user string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequestWithContext(t.Context(), method, path, nil)
		req.Header.Set("X-User-Id", user)
		rec := httptest.NewRecorder()
		api.ServeHTTP(rec, req)
		return rec
	}
	list := func(t *testing.T, user string) []map[string]any {
		t.Helper()
		rec := call(t, http.MethodGet, "/v1/notifications", user)
		var body struct{ Notifications []map[string]any }
		if err := json.Unmarshal(rec.Body.Bytes(), &body); rec.Code != http.StatusOK || err != nil {
			t.Fatalf("GET /v1/notifications: %d %s", rec.Code, rec.Body)
		}
		return body.Notifications
	}
	status := func(t *testing.T, id string) string {
		t.Helper()
		var s string
		if err := pool.QueryRow(t.Context(), "SELECT status FROM notifications WHERE id = $1", id).Scan(&s); err != nil {
			t.Fatal(err)
		}
		return s
	}

	// delivered gives recipient an invitation from Alice, delivered and not read.
	delivered := func(t *testing.T, recipient string) string {
		t.Helper()
		id := raise(t, recipient, domain.NewInvitation(domain.WorkspaceID(research), domain.UserID(alice)))
		list(t, recipient)
		if status(t, id) != "delivered" {
			t.Fatalf("status %s, want delivered", status(t, id))
		}
		return id
	}

	t.Run("listing delivers the notifications, the newest first", func(t *testing.T) {
		invitation := raise(t, bob, domain.NewInvitation(domain.WorkspaceID(research), domain.UserID(alice)))
		mention := raise(t, bob, domain.NewMention(domain.WorkspaceID(research), domain.PageID(page), domain.ThreadID(thread), domain.CommentID(comment), domain.UserID(alice)))
		if _, err := pool.Exec(t.Context(), "UPDATE notifications SET raised_at = raised_at - interval '1 minute' WHERE id = $1", invitation); err != nil {
			t.Fatal(err)
		}
		want := []map[string]any{
			{"notificationId": mention, "subject": "mention", "workspaceId": research, "from": alice, "read": false, "pageId": page, "threadId": thread, "commentId": comment},
			{"notificationId": invitation, "subject": "invitation", "workspaceId": research, "from": alice, "read": false},
		}
		if got := list(t, bob); !reflect.DeepEqual(got, want) {
			t.Fatalf("Bob has %v, want %v", got, want)
		}
		if status(t, invitation) != "delivered" || status(t, mention) != "delivered" {
			t.Fatalf("statuses %s and %s, want delivered", status(t, invitation), status(t, mention))
		}
		if got := list(t, alice); len(got) != 0 {
			t.Fatalf("Alice sees %v", got)
		}
	})
	t.Run("Mark a notification as read", func(t *testing.T) {
		carol := uuid.NewString()
		invitation := delivered(t, carol)
		other := delivered(t, carol)
		if rec := call(t, http.MethodPost, "/v1/notifications/"+invitation+"/read", carol); rec.Code != http.StatusNoContent {
			t.Fatalf("got %d %s, want 204", rec.Code, rec.Body)
		}
		read := map[any]any{}
		for _, n := range list(t, carol) {
			read[n["notificationId"]] = n["read"]
		}
		if want := map[any]any{invitation: true, other: false}; !reflect.DeepEqual(read, want) {
			t.Fatalf("Carol has %v read, want %v", read, want)
		}
		// Marking it again changes nothing, and delivering it again does not take it back.
		if rec := call(t, http.MethodPost, "/v1/notifications/"+invitation+"/read", carol); rec.Code != http.StatusNoContent {
			t.Fatalf("again: got %d %s, want 204", rec.Code, rec.Body)
		}
		if err := store.Advance(t.Context(), domain.Restore(domain.NotificationID(invitation), domain.UserID(carol), domain.NewInvitation(domain.WorkspaceID(research), domain.UserID(alice)), domain.Delivered)); err != nil || status(t, invitation) != "read" {
			t.Fatalf("delivered after read: %v, status %s", err, status(t, invitation))
		}
	})
	t.Run("only the recipient marks a notification as read", func(t *testing.T) {
		dave := uuid.NewString()
		invitation := delivered(t, dave)
		missing := call(t, http.MethodPost, "/v1/notifications/"+uuid.NewString()+"/read", alice)
		other := call(t, http.MethodPost, "/v1/notifications/"+invitation+"/read", alice)
		if other.Code != http.StatusNotFound || other.Body.String() != missing.Body.String() {
			t.Fatalf("Alice got %d %s, want the 404 of a notification that does not exist, %s", other.Code, other.Body, missing.Body)
		}
		if status(t, invitation) != "delivered" {
			t.Fatalf("status %s, want delivered", status(t, invitation))
		}
	})
	t.Run("a request outside the specification", func(t *testing.T) {
		if rec := call(t, http.MethodPost, "/v1/notifications/not-a-uuid/read", alice); rec.Code != http.StatusBadRequest {
			t.Fatalf("got %d, want 400", rec.Code)
		}
		if rec := call(t, http.MethodGet, "/v1/notifications", "not-a-uuid"); rec.Code != http.StatusBadRequest {
			t.Fatalf("got %d, want 400", rec.Code)
		}
	})
}
