package main

import (
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/Bending-Forks/gotion/packages/chassis/consumer"
	"github.com/Bending-Forks/gotion/packages/chassis/event"
	"github.com/Bending-Forks/gotion/packages/chassis/postgres/postgrestest"
	"github.com/Bending-Forks/gotion/services/discussion/internal/adapters/kafka"
	pg "github.com/Bending-Forks/gotion/services/discussion/internal/adapters/postgres"
	"github.com/Bending-Forks/gotion/services/discussion/internal/adapters/rest"
	"github.com/Bending-Forks/gotion/services/discussion/internal/app"
	"github.com/Bending-Forks/gotion/services/discussion/migrations"
)

const (
	alice    = "0b9a6c1e-6f0d-4c7a-9a43-2f1d5e8b7c10"
	bob      = "5d2f8e4a-1c3b-4e6f-8a9d-7b0c2e4f6a81"
	carol    = "8e9f0a1b-2c3d-4e5f-9a6b-7c8d9e0f1a2b"
	research = "7c1e2d3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f"
	page     = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"
)

// service is Discussion on a database of its own, with a Membership where Alice is an Editor and Bob a Viewer of "Research", and an Editing where the page belongs to "Research".
type service struct {
	t              *testing.T
	pool           *pgxpool.Pool
	api            http.Handler
	membershipDown atomic.Bool
	countOutbox    func() int
	// handlers are those of the events of Editing, by type.
	handlers map[string]consumer.Handler
	consume  func(h consumer.Handler, e event.EventEnvelope) error
}

func newService(t *testing.T) *service {
	t.Helper()
	pool := postgrestest.Open(t, migrations.FS)
	s := &service{t: t, pool: pool}
	roles := map[string]string{alice: "Editor", bob: "Viewer"}
	membershipStub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.membershipDown.Load() {
			http.Error(w, "down", http.StatusInternalServerError)
			return
		}
		if r.URL.Path != "/internal/v1/workspaces/"+research+"/members" {
			t.Errorf("Membership asked %s", r.URL)
		}
		members := []map[string]string{}
		for _, user := range r.URL.Query()["userId"] {
			if role, ok := roles[user]; ok {
				members = append(members, map[string]string{"userId": user, "role": role})
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"members": members})
	}))
	t.Cleanup(membershipStub.Close)
	editingStub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/v1/pages/"+page+"/workspace" {
			w.Header().Set("Content-Type", "application/problem+json")
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `{"title":"Not Found","status":404}`)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"workspaceId":%q}`, research)
	}))
	t.Cleanup(editingStub.Close)

	server, err := newAPI(pool, membershipStub.URL, editingStub.URL)
	if err != nil {
		t.Fatal(err)
	}
	s.api = rest.NewHandler(server, slog.New(slog.DiscardHandler))
	deletions := app.NewDeleteThreads(pg.NewStore(pool))
	s.handlers = map[string]consumer.Handler{
		"PageDeleted":  kafka.PageDeleted(deletions, slog.New(slog.DiscardHandler)),
		"BlockDeleted": kafka.BlockDeleted(deletions, slog.New(slog.DiscardHandler)),
	}
	// As the router of the chassis does, without the record of the applied events: each delivery runs the handler again.
	s.consume = func(h consumer.Handler, e event.EventEnvelope) error {
		return pgx.BeginFunc(t.Context(), pool, func(tx pgx.Tx) error { return h(t.Context(), tx, e) })
	}
	s.countOutbox = func() int {
		var n int
		if err := pool.QueryRow(t.Context(), "SELECT count(*) FROM watermill_outbox").Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	return s
}

// do sends a request as user and returns the status, decoding the body, if any, into out.
func (s *service) do(method, path, user, body string, out any) int {
	s.t.Helper()
	req := httptest.NewRequestWithContext(s.t.Context(), method, path, strings.NewReader(body))
	req.Header.Set("X-User-Id", user)
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	s.api.ServeHTTP(rec, req)
	if out != nil && rec.Body.Len() > 0 {
		if err := json.Unmarshal(rec.Body.Bytes(), out); err != nil {
			s.t.Fatalf("%s %s: %v in %s", method, path, err, rec.Body)
		}
	}
	return rec.Code
}

type thread struct {
	ThreadID string `json:"threadId"`
	BlockID  *struct {
		Replica, Counter int
	} `json:"blockId"`
	Resolved bool `json:"resolved"`
	Comments []struct {
		AuthorID string   `json:"authorId"`
		Text     string   `json:"text"`
		Mentions []string `json:"mentions"`
	} `json:"comments"`
}

func (s *service) threads(user string) []thread {
	s.t.Helper()
	var body struct{ Threads []thread }
	if code := s.do(http.MethodGet, "/v1/pages/"+page+"/threads", user, "", &body); code != http.StatusOK {
		s.t.Fatalf("list threads: %d", code)
	}
	return body.Threads
}

func (s *service) open(user string) string {
	s.t.Helper()
	var opened thread
	if code := s.do(http.MethodPost, "/v1/pages/"+page+"/threads", user, `{"text":"Is this right?"}`, &opened); code != http.StatusCreated {
		s.t.Fatalf("open thread: %d", code)
	}
	return opened.ThreadID
}

func TestOpenADiscussionAsAViewer(t *testing.T) {
	t.Parallel()
	for _, anchor := range []struct{ name, body string }{
		{"the page", `{"text":"Can we check this?"}`},
		{"a block of that page", `{"text":"Can we check this?","blockId":{"replica":3,"counter":12}}`},
	} {
		t.Run(anchor.name, func(t *testing.T) {
			t.Parallel()
			s := newService(t)
			var opened thread
			if code := s.do(http.MethodPost, "/v1/pages/"+page+"/threads", bob, anchor.body, &opened); code != http.StatusCreated {
				t.Fatalf("status %d, want 201", code)
			}
			threads := s.threads(alice)
			if len(threads) != 1 || threads[0].ThreadID != opened.ThreadID || threads[0].Resolved ||
				len(threads[0].Comments) != 1 || threads[0].Comments[0].AuthorID != bob || threads[0].Comments[0].Text != "Can we check this?" {
				t.Errorf("threads = %+v, want one with Bob's comment", threads)
			}
			if onBlock := threads[0].BlockID != nil; onBlock != strings.Contains(anchor.body, "blockId") {
				t.Errorf("block = %+v", threads[0].BlockID)
			}
			if n := s.countOutbox(); n != 1 {
				t.Errorf("%d events in the outbox, want Comment Posted", n)
			}
		})
	}
}

func TestReplyAndMentionAnotherMember(t *testing.T) {
	t.Parallel()
	s := newService(t)
	id := s.open(bob)
	body := fmt.Sprintf(`{"text":"@Bob what do you think?","mentions":[%q]}`, bob)
	if code := s.do(http.MethodPost, "/v1/threads/"+id+"/comments", alice, body, nil); code != http.StatusCreated {
		t.Fatalf("status %d, want 201", code)
	}
	comments := s.threads(bob)[0].Comments
	if len(comments) != 2 || comments[1].AuthorID != alice || !slices.Equal(comments[1].Mentions, []string{bob}) {
		t.Errorf("comments = %+v, want Alice's reply mentioning Bob", comments)
	}
	if n := s.countOutbox(); n != 2 {
		t.Errorf("%d events in the outbox, want 2", n)
	}
}

func TestResolveAThreadAsAViewer(t *testing.T) {
	t.Parallel()
	s := newService(t)
	id := s.open(alice)
	if code := s.do(http.MethodPost, "/v1/threads/"+id+"/resolve", bob, "", nil); code != http.StatusNoContent {
		t.Fatalf("status %d, want 204", code)
	}
	if !s.threads(alice)[0].Resolved {
		t.Error("the thread is not resolved")
	}
	if code := s.do(http.MethodPost, "/v1/threads/"+id+"/comments", alice, `{"text":"One more thing"}`, nil); code != http.StatusConflict {
		t.Errorf("comment on a resolved thread: status %d, want 409", code)
	}
}

func TestRefusals(t *testing.T) {
	t.Parallel()
	s := newService(t)
	id := s.open(alice)
	for _, tc := range []struct {
		name, method, path, user, body string
		want                           int
	}{
		{"a non-member cannot tell a page from one that does not exist", http.MethodPost, "/v1/pages/" + page + "/threads", carol, `{"text":"Hi"}`, http.StatusNotFound},
		{"a page Editing does not know is not found", http.MethodPost, "/v1/pages/" + carol + "/threads", alice, `{"text":"Hi"}`, http.StatusNotFound},
		{"a non-member cannot tell a thread from one that does not exist", http.MethodPost, "/v1/threads/" + id + "/comments", carol, `{"text":"Hi"}`, http.StatusNotFound},
		{"a non-member cannot resolve", http.MethodPost, "/v1/threads/" + id + "/resolve", carol, "", http.StatusNotFound},
		{"a mention of a non-member is refused", http.MethodPost, "/v1/threads/" + id + "/comments", alice, fmt.Sprintf(`{"text":"Hi","mentions":[%q]}`, carol), http.StatusUnprocessableEntity},
		{"a blank comment is refused", http.MethodPost, "/v1/threads/" + id + "/comments", alice, `{"text":"  "}`, http.StatusBadRequest},
		{"a block counted from 0 is refused", http.MethodPost, "/v1/pages/" + page + "/threads", alice, `{"text":"Hi","blockId":{"replica":0,"counter":1}}`, http.StatusBadRequest},
		{"a block past the safe integers of JavaScript is refused", http.MethodPost, "/v1/pages/" + page + "/threads", alice, `{"text":"Hi","blockId":{"replica":9007199254740992,"counter":1}}`, http.StatusBadRequest},
		{"a member mentioned twice is refused", http.MethodPost, "/v1/threads/" + id + "/comments", alice, fmt.Sprintf(`{"text":"Hi","mentions":[%q,%q]}`, bob, bob), http.StatusBadRequest},
		{"an identity that is not a UUID is refused", http.MethodPost, "/v1/threads/42/resolve", alice, "", http.StatusBadRequest},
		{"a request without a user is refused", http.MethodPost, "/v1/threads/" + id + "/resolve", "", "", http.StatusBadRequest},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if code := s.do(tc.method, tc.path, tc.user, tc.body, nil); code != tc.want {
				t.Errorf("status %d, want %d", code, tc.want)
			}
		})
	}
	for _, pair := range []struct{ name, missing, notMember string }{
		{"a page", "/v1/pages/" + carol + "/threads", "/v1/pages/" + page + "/threads"},
		{"a thread", "/v1/threads/" + carol + "/comments", "/v1/threads/" + id + "/comments"},
	} {
		t.Run("a non-member gets the same answer as for "+pair.name+" that does not exist", func(t *testing.T) {
			var missing, notMember map[string]any
			s.do(http.MethodPost, pair.missing, alice, `{"text":"Hi"}`, &missing)
			s.do(http.MethodPost, pair.notMember, carol, `{"text":"Hi"}`, &notMember)
			if !maps.Equal(missing, notMember) {
				t.Errorf("missing: %v, not a member: %v", missing, notMember)
			}
		})
	}
	if got := s.threads(alice); len(got) != 1 || len(got[0].Comments) != 1 || got[0].Resolved {
		t.Errorf("threads = %+v, want the first one unchanged", got)
	}
	if got := s.threads(carol); len(got) != 0 {
		t.Errorf("a non-member reads %+v, want no thread", got)
	}
}

func TestMembershipThatDoesNotAnswerRefusesTheCommand(t *testing.T) {
	t.Parallel()
	s := newService(t)
	id := s.open(alice)
	s.membershipDown.Store(true)
	for _, tc := range []struct{ name, path, body string }{
		{"open a thread", "/v1/pages/" + page + "/threads", `{"text":"Hi"}`},
		{"post a comment", "/v1/threads/" + id + "/comments", `{"text":"Hi"}`},
		{"resolve the thread", "/v1/threads/" + id + "/resolve", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if code := s.do(http.MethodPost, tc.path, bob, tc.body, nil); code != http.StatusServiceUnavailable {
				t.Errorf("status %d, want 503", code)
			}
		})
	}
	s.membershipDown.Store(false)
	if got := s.threads(alice); len(got) != 1 || len(got[0].Comments) != 1 || got[0].Resolved {
		t.Errorf("threads = %+v, want the first one unchanged", got)
	}
	if n := s.countOutbox(); n != 1 {
		t.Errorf("%d events in the outbox, want only the first", n)
	}
}

// deliver hands an event of Editing with data to its handler, times times, as Kafka may deliver it more than once.
func (s *service) deliver(eventType, data string, times int) {
	s.t.Helper()
	e := event.EventEnvelope{EventId: uuid.NewString(), Type: eventType, Version: 1, AggregateId: page, OccurredAt: time.Now().UTC()}
	if err := json.Unmarshal([]byte(data), &e.Data); err != nil {
		s.t.Fatal(err)
	}
	for range times {
		if err := s.consume(s.handlers[eventType], e); err != nil {
			s.t.Fatalf("%s: %v", eventType, err)
		}
	}
}

func TestRemoveDiscussionsWhenTheirAnchorIsDeleted(t *testing.T) {
	t.Parallel()
	for _, anchor := range []struct {
		name, eventType, data string
		// keepsPageThread is whether the thread on the whole page outlives the deletion.
		keepsPageThread bool
	}{
		{"a sub-page", "PageDeleted", fmt.Sprintf(`{"pageId":%q}`, page), false},
		{"a block", "BlockDeleted", fmt.Sprintf(`{"pageId":%q,"blockId":{"replica":3,"counter":12},"pageBlocks":[]}`, page), true},
	} {
		t.Run(anchor.name, func(t *testing.T) {
			t.Parallel()
			s := newService(t)
			onPage := s.open(alice)
			if code := s.do(http.MethodPost, "/v1/pages/"+page+"/threads", bob, `{"text":"And this?","blockId":{"replica":3,"counter":12}}`, nil); code != http.StatusCreated {
				t.Fatalf("open a thread on the block: status %d", code)
			}
			// Kafka delivers at least once: the same deletion twice removes the threads once.
			s.deliver(anchor.eventType, anchor.data, 2)
			threads := s.threads(alice)
			if anchor.keepsPageThread {
				if len(threads) != 1 || threads[0].ThreadID != onPage {
					t.Errorf("threads = %+v, want only the one on the page", threads)
				}
			} else if len(threads) != 0 {
				t.Errorf("threads = %+v, want none", threads)
			}
		})
	}

	// Each case below opens a thread on the page and one on the block 3/12, and none of its events may delete either.
	for _, tc := range []struct {
		name   string
		events [][2]string
	}{
		{"an event outside the schema of Editing is skipped", [][2]string{
			{"PageDeleted", `{"pageId":"page"}`},
			{"BlockDeleted", fmt.Sprintf(`{"pageId":%q,"blockId":{"replica":0,"counter":12},"pageBlocks":[]}`, page)},
			{"BlockDeleted", fmt.Sprintf(`{"pageId":%q,"blockId":{"replica":3.5,"counter":12},"pageBlocks":[]}`, page)},
			{"BlockDeleted", fmt.Sprintf(`{"pageId":%q,"blockId":{"replica":3,"counter":12}}`, page)},
			{"BlockDeleted", fmt.Sprintf(`{"pageId":%q}`, page)},
		}},
		{"a field named in another case does not stand in for one of Editing", [][2]string{
			{"PageDeleted", fmt.Sprintf(`{"pageId":%q,"pageid":%q}`, carol, page)},
			{"BlockDeleted", fmt.Sprintf(`{"pageId":%q,"pageid":%q,"blockId":{"replica":3,"counter":12},"pageBlocks":[]}`, carol, page)},
			{"BlockDeleted", fmt.Sprintf(`{"pageId":%q,"blockId":{"replica":3,"counter":13},"blockid":{"replica":3,"counter":12},"pageBlocks":[]}`, page)},
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			s := newService(t)
			s.open(alice)
			if code := s.do(http.MethodPost, "/v1/pages/"+page+"/threads", bob, `{"text":"And this?","blockId":{"replica":3,"counter":12}}`, nil); code != http.StatusCreated {
				t.Fatalf("open a thread on the block: status %d", code)
			}
			for _, e := range tc.events {
				s.deliver(e[0], e[1], 1)
			}
			if threads := s.threads(alice); len(threads) != 2 {
				t.Errorf("threads = %+v, want both open ones", threads)
			}
		})
	}
}
