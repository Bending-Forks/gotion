package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/Bending-Forks/gotion/packages/chassis/event"
	"github.com/Bending-Forks/gotion/packages/chassis/outbox"
	"github.com/Bending-Forks/gotion/services/discussion/internal/app"
	"github.com/Bending-Forks/gotion/services/discussion/internal/domain"
)

// Topic is the channel of every event of Discussion.
const Topic = "discussion"

// Store keeps the comment threads and writes their events into the outbox, in the transaction of InTransaction.
type Store struct {
	pool *pgxpool.Pool
}

var (
	_ app.CommentThreadRepository = (*Store)(nil)
	_ app.EventPublisher          = (*Store)(nil)
	_ app.Transactor              = (*Store)(nil)
)

func NewStore(pool *pgxpool.Pool) *Store { return &Store{pool: pool} }

type txKey struct{}

// WithTransaction returns a context in which the Store works in tx, as in the transaction a consumer of the chassis gives its handler.
func WithTransaction(ctx context.Context, tx pgx.Tx) context.Context {
	return context.WithValue(ctx, txKey{}, tx)
}

// InTransaction takes the lock of the thread before fn writes anything, so the outbox sends the events of a thread in order.
func (s *Store) InTransaction(ctx context.Context, thread domain.ThreadID, fn func(ctx context.Context) error) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if err := New(tx).LockThread(ctx, string(thread)); err != nil {
			return fmt.Errorf("lock thread %s: %w", thread, err)
		}
		return fn(WithTransaction(ctx, tx))
	})
}

func (s *Store) queries(ctx context.Context) *Queries {
	if tx, ok := ctx.Value(txKey{}).(pgx.Tx); ok {
		return New(tx)
	}
	return New(s.pool)
}

// read runs fn in the transaction of the context, or else in a read-only one whose single snapshot sees each thread with its comments, even while a deletion commits between the two queries.
func (s *Store) read(ctx context.Context, fn func(q *Queries) error) error {
	if tx, ok := ctx.Value(txKey{}).(pgx.Tx); ok {
		return fn(New(tx))
	}
	return pgx.BeginTxFunc(ctx, s.pool, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		return fn(New(tx))
	})
}

func (s *Store) Find(ctx context.Context, id domain.ThreadID) (*domain.CommentThread, error) {
	var found *domain.CommentThread
	err := s.read(ctx, func(q *Queries) error {
		row, err := q.GetThread(ctx, string(id))
		if errors.Is(err, pgx.ErrNoRows) {
			return domain.ErrThreadNotFound
		}
		if err != nil {
			return fmt.Errorf("load thread %s: %w", id, err)
		}
		threads, err := s.withComments(ctx, q, []GetThreadRow{row})
		if err != nil {
			return err
		}
		found = threads[0]
		return nil
	})
	return found, err
}

func (s *Store) FindByPage(ctx context.Context, page domain.PageID) ([]*domain.CommentThread, error) {
	var found []*domain.CommentThread
	err := s.read(ctx, func(q *Queries) error {
		rows, err := q.ListThreadsOfPage(ctx, string(page))
		if err != nil {
			return fmt.Errorf("load the threads of page %s: %w", page, err)
		}
		threads := make([]GetThreadRow, len(rows))
		for i, row := range rows {
			threads[i] = GetThreadRow(row)
		}
		found, err = s.withComments(ctx, q, threads)
		return err
	})
	return found, err
}

func (s *Store) withComments(ctx context.Context, q *Queries, rows []GetThreadRow) ([]*domain.CommentThread, error) {
	if len(rows) == 0 {
		return nil, nil
	}
	ids := make([]string, len(rows))
	for i, row := range rows {
		ids[i] = row.ThreadID
	}
	commentRows, err := q.ListComments(ctx, ids)
	if err != nil {
		return nil, fmt.Errorf("load the comments of threads %v: %w", ids, err)
	}
	comments := map[string][]domain.Comment{}
	for _, c := range commentRows {
		text, err := domain.NewCommentText(c.Text)
		if err != nil {
			return nil, fmt.Errorf("comment %s: %w", c.CommentID, err)
		}
		mentions := make([]domain.UserID, len(c.Mentions))
		for i, m := range c.Mentions {
			mentions[i] = domain.UserID(m)
		}
		comment, err := domain.NewComment(domain.CommentID(c.CommentID), domain.UserID(c.AuthorID), text, mentions)
		if err != nil {
			return nil, fmt.Errorf("comment %s: %w", c.CommentID, err)
		}
		comments[c.ThreadID] = append(comments[c.ThreadID], comment)
	}
	threads := make([]*domain.CommentThread, len(rows))
	for i, row := range rows {
		anchor := domain.PageAnchor(domain.PageID(row.PageID))
		if row.BlockReplica.Valid {
			block, err := domain.NewBlockID(int(row.BlockReplica.Int64), int(row.BlockCounter.Int64))
			if err != nil {
				return nil, fmt.Errorf("thread %s: %w", row.ThreadID, err)
			}
			anchor = domain.BlockAnchor(anchor.Page(), block)
		}
		threads[i] = domain.RestoreThread(domain.ThreadID(row.ThreadID), anchor, domain.WorkspaceID(row.WorkspaceID), comments[row.ThreadID], row.Resolved)
	}
	return threads, nil
}

// Save writes the thread and the comments it does not hold yet; a comment, once posted, never changes.
func (s *Store) Save(ctx context.Context, thread *domain.CommentThread) error {
	q := s.queries(ctx)
	params := SaveThreadParams{
		ThreadID:    string(thread.ID()),
		WorkspaceID: string(thread.Workspace()),
		PageID:      string(thread.Anchor().Page()),
		Resolved:    thread.Resolved(),
	}
	if block, ok := thread.Anchor().Block(); ok {
		params.BlockReplica = pgtype.Int8{Int64: int64(block.Replica()), Valid: true}
		params.BlockCounter = pgtype.Int8{Int64: int64(block.Counter()), Valid: true}
	}
	if err := q.SaveThread(ctx, params); err != nil {
		return err
	}
	// The comments of a thread are only ever appended, so those past the count in the table are the new ones.
	saved, err := q.CountComments(ctx, string(thread.ID()))
	if err != nil {
		return err
	}
	comments := thread.Comments()
	for i := int(saved); i < len(comments); i++ {
		c := comments[i]
		mentions := make([]string, 0, len(c.Mentions()))
		for _, m := range c.Mentions() {
			mentions = append(mentions, string(m))
		}
		err := q.AddComment(ctx, AddCommentParams{
			CommentID: string(c.ID()),
			ThreadID:  string(thread.ID()),
			Position:  int32(i),
			AuthorID:  string(c.Author()),
			Text:      c.Text().String(),
			Mentions:  mentions,
		})
		if err != nil {
			return fmt.Errorf("add comment %s: %w", c.ID(), err)
		}
	}
	return nil
}

// DeleteByAnchor runs in the transaction of the context, or in one of its own. It takes the lock of each thread before deleting it, as InTransaction does, so a comment that has read a thread is saved before the thread goes, and none brings back a deleted thread. It deletes only the threads it locked: one opened meanwhile stays.
func (s *Store) DeleteByAnchor(ctx context.Context, anchor domain.Anchor) ([]domain.ThreadID, error) {
	var deleted []domain.ThreadID
	var db interface {
		Begin(ctx context.Context) (pgx.Tx, error)
	} = s.pool
	if tx, ok := ctx.Value(txKey{}).(pgx.Tx); ok {
		db = tx
	}
	err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		q := New(tx)
		page := string(anchor.Page())
		var ids []string
		if block, ok := anchor.Block(); ok {
			var err error
			ids, err = q.ListThreadIDsOfBlock(ctx, ListThreadIDsOfBlockParams{
				PageID:       page,
				BlockReplica: pgtype.Int8{Int64: int64(block.Replica()), Valid: true},
				BlockCounter: pgtype.Int8{Int64: int64(block.Counter()), Valid: true},
			})
			if err != nil {
				return fmt.Errorf("find the threads of a block of page %s: %w", page, err)
			}
		} else {
			rows, err := q.ListThreadsOfPage(ctx, page)
			if err != nil {
				return fmt.Errorf("find the threads of page %s: %w", page, err)
			}
			for _, row := range rows {
				ids = append(ids, row.ThreadID)
			}
		}
		// In the order of their identities, as two deletions may lock the same threads.
		slices.Sort(ids)
		for _, id := range ids {
			if err := q.LockThread(ctx, id); err != nil {
				return fmt.Errorf("lock thread %s: %w", id, err)
			}
		}
		gone, err := q.DeleteThreads(ctx, ids)
		if err != nil {
			return fmt.Errorf("delete the threads of page %s: %w", page, err)
		}
		for _, id := range gone {
			deleted = append(deleted, domain.ThreadID(id))
		}
		return nil
	})
	return deleted, err
}

// PublishCommentPosted writes the event into the outbox; it must run inside InTransaction.
func (s *Store) PublishCommentPosted(ctx context.Context, e domain.CommentPosted) error {
	tx, ok := ctx.Value(txKey{}).(pgx.Tx)
	if !ok {
		return errors.New("publish Comment Posted outside a transaction")
	}
	body := CommentPostedV1{
		ThreadId:    string(e.Thread),
		CommentId:   string(e.Comment),
		WorkspaceId: string(e.Workspace),
		PageId:      string(e.Anchor.Page()),
		AuthorId:    string(e.Author),
		Mentions:    make([]string, 0, len(e.Mentions)),
	}
	if block, ok := e.Anchor.Block(); ok {
		body.BlockId = &CommentPostedV1BlockId{Replica: block.Replica(), Counter: block.Counter()}
	}
	for _, m := range e.Mentions {
		body.Mentions = append(body.Mentions, string(m))
	}
	data, err := toData(body)
	if err != nil {
		return err
	}
	envelope := event.EventEnvelope{
		EventId:     uuid.NewString(),
		Type:        "CommentPosted",
		Version:     1,
		AggregateId: string(e.Thread),
		OccurredAt:  time.Now().UTC(),
		Data:        data,
	}
	if err := outbox.Publish(ctx, tx, Topic, envelope); err != nil {
		return fmt.Errorf("write Comment Posted of thread %s into the outbox: %w", e.Thread, err)
	}
	return nil
}

// toData turns the generated body of an event into the data of the envelope.
func toData(body any) (event.EventEnvelopeData, error) {
	raw, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	var data event.EventEnvelopeData
	if err := json.Unmarshal(raw, &data); err != nil {
		return nil, err
	}
	return data, nil
}
