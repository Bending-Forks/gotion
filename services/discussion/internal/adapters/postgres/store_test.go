package postgres_test

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/Bending-Forks/gotion/packages/chassis/event"
	"github.com/Bending-Forks/gotion/packages/chassis/postgres/postgrestest"
	"github.com/Bending-Forks/gotion/services/discussion/internal/adapters/postgres"
	"github.com/Bending-Forks/gotion/services/discussion/internal/domain"
	"github.com/Bending-Forks/gotion/services/discussion/migrations"
)

const (
	alice     domain.UserID      = "0b9a6c1e-6f0d-4c7a-9a43-2f1d5e8b7c10"
	bob       domain.UserID      = "5d2f8e4a-1c3b-4e6f-8a9d-7b0c2e4f6a81"
	research  domain.WorkspaceID = "7c1e2d3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f"
	page      domain.PageID      = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"
	threadID  domain.ThreadID    = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e"
	firstID   domain.CommentID   = "3c4d5e6f-7a8b-4c9d-8e1f-2a3b4c5d6e7f"
	replyID   domain.CommentID   = "4d5e6f7a-8b9c-4d0e-9f2a-3b4c5d6e7f80"
	otherPage domain.PageID      = "6f7a8b9c-0d1e-4f2a-8b4c-5d6e7f8091a2"
)

func comment(t *testing.T, id domain.CommentID, author domain.UserID, mentions ...domain.UserID) domain.Comment {
	t.Helper()
	text, err := domain.NewCommentText("Can we check this?")
	if err != nil {
		t.Fatal(err)
	}
	c, err := domain.NewComment(id, author, text, mentions)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestStore(t *testing.T) {
	t.Parallel()
	pool := postgrestest.Open(t, migrations.FS)
	store := postgres.NewStore(pool)
	ctx := t.Context()
	// A counter past the range of a 32-bit integer, which the CRDT reaches on a long-lived page.
	block, err := domain.NewBlockID(2, 1<<32+9)
	if err != nil {
		t.Fatal(err)
	}
	anchor := domain.BlockAnchor(page, block)

	thread, opened := domain.OpenThread(threadID, anchor, research, comment(t, firstID, bob))
	replied, err := thread.Post(comment(t, replyID, alice, bob))
	if err != nil {
		t.Fatal(err)
	}
	err = store.InTransaction(ctx, threadID, func(ctx context.Context) error {
		if err := store.Save(ctx, thread); err != nil {
			return err
		}
		if err := store.PublishCommentPosted(ctx, opened); err != nil {
			return err
		}
		return store.PublishCommentPosted(ctx, replied)
	})
	if err != nil {
		t.Fatal(err)
	}

	t.Run("a saved thread is found whole", func(t *testing.T) {
		found, err := store.Find(ctx, threadID)
		if err != nil {
			t.Fatal(err)
		}
		if found.Anchor() != anchor || found.Workspace() != research || found.Resolved() {
			t.Errorf("thread = %v %v resolved %v", found.Anchor(), found.Workspace(), found.Resolved())
		}
		comments := found.Comments()
		if len(comments) != 2 || comments[0].ID() != firstID || comments[1].ID() != replyID ||
			comments[1].Author() != alice || !slices.Equal(comments[1].Mentions(), []domain.UserID{bob}) || comments[1].Text().String() != "Can we check this?" {
			t.Errorf("comments = %+v", comments)
		}
	})
	t.Run("the threads of a page are found by the page", func(t *testing.T) {
		found, err := store.FindByPage(ctx, page)
		if err != nil || len(found) != 1 || found[0].ID() != threadID || len(found[0].Comments()) != 2 {
			t.Errorf("FindByPage = %v, %v", found, err)
		}
		if found, err := store.FindByPage(ctx, otherPage); err != nil || len(found) != 0 {
			t.Errorf("FindByPage of another page = %v, %v", found, err)
		}
	})
	t.Run("a thread that does not exist is not found", func(t *testing.T) {
		if _, err := store.Find(ctx, "9e8d7c6b-5a49-4382-9170-6f5e4d3c2b1a"); !errors.Is(err, domain.ErrThreadNotFound) {
			t.Errorf("error = %v, want ErrThreadNotFound", err)
		}
	})
	t.Run("each comment goes into the outbox as Comment Posted, keyed by its thread", func(t *testing.T) {
		rows, err := pool.Query(ctx, `SELECT payload FROM watermill_outbox ORDER BY "offset"`)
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
		if len(events) != 2 {
			t.Fatalf("%d events in the outbox, want 2", len(events))
		}
		reply := events[1]
		if reply.Type != "CommentPosted" || reply.Version != 1 || reply.AggregateId != string(threadID) {
			t.Errorf("envelope = %+v", reply)
		}
		d := reply.Data
		wantBlock := map[string]any{"replica": float64(2), "counter": float64(1<<32 + 9)}
		if d["threadId"] != string(threadID) || d["commentId"] != string(replyID) || d["workspaceId"] != string(research) ||
			d["pageId"] != string(page) || d["authorId"] != string(alice) || !slices.Equal(d["mentions"].([]any), []any{string(bob)}) ||
			d["blockId"].(map[string]any)["replica"] != wantBlock["replica"] || d["blockId"].(map[string]any)["counter"] != wantBlock["counter"] {
			t.Errorf("data = %v", d)
		}
		if first := events[0].Data["mentions"]; first == nil || len(first.([]any)) != 0 {
			t.Errorf("mentions of the first comment = %v, want an empty list", first)
		}
	})
	t.Run("a comment posted to a saved thread is saved after the others", func(t *testing.T) {
		const laterID domain.CommentID = "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f"
		err := store.InTransaction(ctx, threadID, func(ctx context.Context) error {
			found, err := store.Find(ctx, threadID)
			if err != nil {
				return err
			}
			if _, err := found.Post(comment(t, laterID, bob)); err != nil {
				return err
			}
			return store.Save(ctx, found)
		})
		if err != nil {
			t.Fatal(err)
		}
		found, err := store.Find(ctx, threadID)
		if err != nil {
			t.Fatal(err)
		}
		if comments := found.Comments(); len(comments) != 3 || comments[0].ID() != firstID || comments[1].ID() != replyID || comments[2].ID() != laterID {
			t.Errorf("comments = %+v, want first, reply, later", comments)
		}
	})
	t.Run("a resolved thread stays resolved", func(t *testing.T) {
		err := store.InTransaction(ctx, threadID, func(ctx context.Context) error {
			found, err := store.Find(ctx, threadID)
			if err != nil {
				return err
			}
			if err := found.Resolve(); err != nil {
				return err
			}
			return store.Save(ctx, found)
		})
		if err != nil {
			t.Fatal(err)
		}
		if found, err := store.Find(ctx, threadID); err != nil || !found.Resolved() || len(found.Comments()) != 3 {
			t.Errorf("thread = %v, %v; want resolved with its three comments", found, err)
		}
	})
}

func TestStoreKeepsNothingOfAFailedTransaction(t *testing.T) {
	t.Parallel()
	pool := postgrestest.Open(t, migrations.FS)
	store := postgres.NewStore(pool)
	ctx := t.Context()
	thread, posted := domain.OpenThread(threadID, domain.PageAnchor(page), research, comment(t, firstID, bob))
	failure := errors.New("the command fails after its writes")
	err := store.InTransaction(ctx, threadID, func(ctx context.Context) error {
		if err := store.Save(ctx, thread); err != nil {
			return err
		}
		if err := store.PublishCommentPosted(ctx, posted); err != nil {
			return err
		}
		return failure
	})
	if !errors.Is(err, failure) {
		t.Fatalf("error = %v, want the failure", err)
	}
	if _, err := store.Find(ctx, threadID); !errors.Is(err, domain.ErrThreadNotFound) {
		t.Errorf("Find = %v, want ErrThreadNotFound", err)
	}
	var n int
	if err := pool.QueryRow(ctx, "SELECT count(*) FROM watermill_outbox").Scan(&n); err != nil || n != 0 {
		t.Errorf("%d events in the outbox (%v), want none", n, err)
	}
}

func TestPublishOutsideATransactionIsRefused(t *testing.T) {
	t.Parallel()
	store := postgres.NewStore(postgrestest.Open(t, migrations.FS))
	_, posted := domain.OpenThread(threadID, domain.PageAnchor(page), research, comment(t, firstID, bob))
	if err := store.PublishCommentPosted(t.Context(), posted); err == nil {
		t.Error("published outside a transaction")
	}
}

func TestDeleteByAnchor(t *testing.T) {
	t.Parallel()
	block, err := domain.NewBlockID(3, 12)
	if err != nil {
		t.Fatal(err)
	}
	other, err := domain.NewBlockID(3, 13)
	if err != nil {
		t.Fatal(err)
	}
	anchors := map[string]domain.Anchor{
		"the page":          domain.PageAnchor(page),
		"the block":         domain.BlockAnchor(page, block),
		"another block":     domain.BlockAnchor(page, other),
		"another page":      domain.PageAnchor(otherPage),
		"a block elsewhere": domain.BlockAnchor(otherPage, block),
	}

	for _, tc := range []struct {
		name    string
		deleted domain.Anchor
		kept    []string
	}{
		{"a deleted page takes the threads on it and on its blocks", domain.PageAnchor(page), []string{"a block elsewhere", "another page"}},
		{"a deleted block takes only the threads on it", domain.BlockAnchor(page, block), []string{"a block elsewhere", "another block", "another page", "the page"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			pool := postgrestest.Open(t, migrations.FS)
			store := postgres.NewStore(pool)
			ctx := t.Context()
			names := map[domain.ThreadID]string{}
			for name, anchor := range anchors {
				id := domain.ThreadID(uuid.NewString())
				thread, _ := domain.OpenThread(id, anchor, research, comment(t, domain.CommentID(uuid.NewString()), bob))
				if err := store.InTransaction(ctx, id, func(ctx context.Context) error { return store.Save(ctx, thread) }); err != nil {
					t.Fatal(err)
				}
				names[id] = name
			}
			gone, err := store.DeleteByAnchor(ctx, tc.deleted)
			if err != nil {
				t.Fatal(err)
			}
			var deleted []string
			for _, id := range gone {
				deleted = append(deleted, names[id])
			}
			slices.Sort(deleted)
			if want := slices.DeleteFunc(slices.Sorted(maps.Values(names)), func(name string) bool { return slices.Contains(tc.kept, name) }); !slices.Equal(deleted, want) {
				t.Errorf("deleted the threads on %v, want %v", deleted, want)
			}
			// Deleting threads that are gone changes nothing.
			if gone, err := store.DeleteByAnchor(ctx, tc.deleted); err != nil || len(gone) != 0 {
				t.Errorf("deleted again: %v, %v; want nothing", gone, err)
			}
			rows, err := pool.Query(ctx, "SELECT thread_id::text FROM comment_threads")
			if err != nil {
				t.Fatal(err)
			}
			ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
			if err != nil {
				t.Fatal(err)
			}
			var kept []string
			for _, id := range ids {
				kept = append(kept, names[domain.ThreadID(id)])
			}
			slices.Sort(kept)
			if !slices.Equal(kept, tc.kept) {
				t.Errorf("kept the threads on %v, want %v", kept, tc.kept)
			}
			var comments int
			if err := pool.QueryRow(ctx, "SELECT count(*) FROM comments").Scan(&comments); err != nil || comments != len(tc.kept) {
				t.Errorf("%d comments (%v), want only those of the threads kept", comments, err)
			}
		})
	}
}

// Post comment reads the thread and saves it in one transaction: deleting the thread in between must not let the save bring it back.
func TestDeleteByAnchorWaitsForACommentPostedMeanwhile(t *testing.T) {
	t.Parallel()
	pool := postgrestest.Open(t, migrations.FS)
	store := postgres.NewStore(pool)
	ctx := t.Context()
	thread, _ := domain.OpenThread(threadID, domain.PageAnchor(page), research, comment(t, firstID, bob))
	if err := store.InTransaction(ctx, threadID, func(ctx context.Context) error { return store.Save(ctx, thread) }); err != nil {
		t.Fatal(err)
	}

	reply := comment(t, replyID, alice)
	read, release := make(chan struct{}), make(chan struct{})
	// Whatever way the test ends, the comment goes on, gives its connection back and lets the pool close.
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	t.Cleanup(unblock)
	posted := make(chan error, 1)
	go func() {
		posted <- store.InTransaction(ctx, threadID, func(ctx context.Context) error {
			found, err := store.Find(ctx, threadID)
			if err != nil {
				return err
			}
			close(read)
			<-release
			if _, err := found.Post(reply); err != nil {
				return err
			}
			return store.Save(ctx, found)
		})
	}()
	select {
	case <-read:
	case err := <-posted:
		t.Fatalf("the comment failed before reading the thread: %v", err)
	}
	deleted := make(chan error, 1)
	go func() {
		_, err := store.DeleteByAnchor(ctx, domain.PageAnchor(page))
		deleted <- err
	}()
	// The comment goes on only once the deletion waits for the lock of the thread in this database.
	waits := func() bool {
		var n int
		err := pool.QueryRow(ctx, "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())").Scan(&n)
		if err != nil {
			t.Fatal(err)
		}
		return n > 0
	}
	for deadline := time.Now().Add(10 * time.Second); !waits(); {
		select {
		case err := <-deleted:
			t.Errorf("the threads were deleted while a comment was being posted (%v)", err)
			deleted <- err
		case <-time.After(10 * time.Millisecond):
			if time.Now().Before(deadline) {
				continue
			}
			t.Error("the deletion did not wait for the lock of the thread")
		}
		break
	}
	unblock()
	if err := <-posted; err != nil {
		t.Fatal(err)
	}
	if err := <-deleted; err != nil {
		t.Fatal(err)
	}
	if found, err := store.FindByPage(ctx, page); err != nil || len(found) != 0 {
		t.Errorf("threads = %v, %v; want none", found, err)
	}
}
