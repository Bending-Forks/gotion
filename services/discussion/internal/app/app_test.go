package app_test

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"testing"

	"github.com/Bending-Forks/gotion/services/discussion/internal/app"
	"github.com/Bending-Forks/gotion/services/discussion/internal/domain"
)

const (
	alice    domain.UserID      = "alice"
	bob      domain.UserID      = "bob"
	carol    domain.UserID      = "carol"
	research domain.WorkspaceID = "research"
	page     domain.PageID      = "page"
)

// threads keeps the comment threads in memory. Inside a transaction it works on a copy, kept only when the transaction succeeds, as PostgreSQL would.
type threads struct {
	saved map[domain.ThreadID]*domain.CommentThread
	tx    map[domain.ThreadID]*domain.CommentThread
}

func (r *threads) store() map[domain.ThreadID]*domain.CommentThread {
	if r.tx != nil {
		return r.tx
	}
	return r.saved
}

func (r *threads) Find(_ context.Context, id domain.ThreadID) (*domain.CommentThread, error) {
	thread, ok := r.store()[id]
	if !ok {
		return nil, domain.ErrThreadNotFound
	}
	return copyThread(thread), nil
}

func (r *threads) FindByPage(_ context.Context, page domain.PageID) ([]*domain.CommentThread, error) {
	var found []*domain.CommentThread
	for _, thread := range r.store() {
		if thread.Anchor().Page() == page {
			found = append(found, copyThread(thread))
		}
	}
	return found, nil
}

func (r *threads) Save(_ context.Context, thread *domain.CommentThread) error {
	r.store()[thread.ID()] = copyThread(thread)
	return nil
}

func (r *threads) DeleteByAnchor(_ context.Context, anchor domain.Anchor) ([]domain.ThreadID, error) {
	_, onBlock := anchor.Block()
	var deleted []domain.ThreadID
	for id, thread := range r.store() {
		if thread.Anchor() == anchor || !onBlock && thread.Anchor().Page() == anchor.Page() {
			delete(r.store(), id)
			deleted = append(deleted, id)
		}
	}
	return deleted, nil
}

func copyThread(t *domain.CommentThread) *domain.CommentThread {
	return domain.RestoreThread(t.ID(), t.Anchor(), t.Workspace(), t.Comments(), t.Resolved())
}

type publisher struct {
	published, tx []domain.CommentPosted
	fail          error
}

func (p *publisher) PublishCommentPosted(_ context.Context, e domain.CommentPosted) error {
	if p.fail != nil {
		return p.fail
	}
	p.tx = append(p.tx, e)
	return nil
}

// transactor runs a function as one transaction over the repository and the publisher.
type transactor struct {
	threads   *threads
	publisher *publisher
	locked    []domain.ThreadID
}

func (t *transactor) InTransaction(ctx context.Context, thread domain.ThreadID, fn func(context.Context) error) error {
	t.locked = append(t.locked, thread)
	t.threads.tx = map[domain.ThreadID]*domain.CommentThread{}
	for id, th := range t.threads.saved {
		t.threads.tx[id] = th
	}
	t.publisher.tx = nil
	defer func() { t.threads.tx, t.publisher.tx = nil, nil }()
	if err := fn(ctx); err != nil {
		return err
	}
	t.threads.saved = t.threads.tx
	t.publisher.published = append(t.publisher.published, t.publisher.tx...)
	return nil
}

// membership answers which users are members of each workspace, or fails as a Membership that does not answer.
type membership struct {
	members map[domain.WorkspaceID][]domain.UserID
	down    bool
	asked   [][]domain.UserID
}

func (m *membership) Members(_ context.Context, workspace domain.WorkspaceID, users []domain.UserID) ([]domain.UserID, error) {
	m.asked = append(m.asked, users)
	if m.down {
		return nil, fmt.Errorf("ask Membership: %w", app.ErrUnavailable)
	}
	var found []domain.UserID
	for _, user := range users {
		if slices.Contains(m.members[workspace], user) {
			found = append(found, user)
		}
	}
	return found, nil
}

type pages struct {
	workspaces map[domain.PageID]domain.WorkspaceID
	down       bool
}

func (p *pages) WorkspaceOf(_ context.Context, page domain.PageID) (domain.WorkspaceID, error) {
	if p.down {
		return "", fmt.Errorf("ask Editing: %w", app.ErrUnavailable)
	}
	workspace, ok := p.workspaces[page]
	if !ok {
		return "", domain.ErrPageNotFound
	}
	return workspace, nil
}

type fixture struct {
	threads    *threads
	publisher  *publisher
	tx         *transactor
	membership *membership
	pages      *pages

	open    *app.OpenThread
	post    *app.PostComment
	resolve *app.ResolveThread
	list    *app.ThreadsOfPage
}

// newFixture has Alice and Bob in "Research", whatever their roles, and a page of it; Carol is a member of no workspace.
func newFixture() *fixture {
	f := &fixture{
		threads:    &threads{saved: map[domain.ThreadID]*domain.CommentThread{}},
		publisher:  &publisher{},
		membership: &membership{members: map[domain.WorkspaceID][]domain.UserID{research: {alice, bob}}},
		pages:      &pages{workspaces: map[domain.PageID]domain.WorkspaceID{page: research}},
	}
	f.tx = &transactor{threads: f.threads, publisher: f.publisher}
	f.open = app.NewOpenThread(f.threads, f.publisher, f.tx, f.membership, f.pages)
	f.post = app.NewPostComment(f.threads, f.publisher, f.tx, f.membership)
	f.resolve = app.NewResolveThread(f.threads, f.tx, f.membership)
	f.list = app.NewThreadsOfPage(f.threads, f.membership)
	return f
}

// openThread has Alice open a thread on the page.
func (f *fixture) openThread(t *testing.T) domain.ThreadID {
	t.Helper()
	thread, err := f.open.Handle(t.Context(), domain.PageAnchor(page), alice, "Is this right?", nil)
	if err != nil {
		t.Fatal(err)
	}
	f.publisher.published = nil
	return thread.ID()
}

func (f *fixture) unchanged(t *testing.T, before map[domain.ThreadID]*domain.CommentThread) {
	t.Helper()
	if len(f.publisher.published) != 0 {
		t.Errorf("published %v, want nothing", f.publisher.published)
	}
	if len(f.threads.saved) != len(before) {
		t.Errorf("%d threads, want %d", len(f.threads.saved), len(before))
	}
	for id, thread := range before {
		got := f.threads.saved[id]
		if got == nil || len(got.Comments()) != len(thread.Comments()) || got.Resolved() != thread.Resolved() {
			t.Errorf("thread %s changed", id)
		}
	}
}

func TestOpenThread(t *testing.T) {
	t.Parallel()
	block, err := domain.NewBlockID(3, 12)
	if err != nil {
		t.Fatal(err)
	}

	for _, anchor := range []struct {
		name   string
		anchor domain.Anchor
	}{
		{"the page", domain.PageAnchor(page)},
		{"a block of that page", domain.BlockAnchor(page, block)},
	} {
		t.Run("a Viewer opens a discussion on "+anchor.name, func(t *testing.T) {
			t.Parallel()
			f := newFixture()
			thread, err := f.open.Handle(t.Context(), anchor.anchor, bob, "Can we check this?", nil)
			if err != nil {
				t.Fatal(err)
			}
			saved := f.threads.saved[thread.ID()]
			if saved == nil || saved.Anchor() != anchor.anchor || saved.Resolved() {
				t.Fatalf("saved thread = %v", saved)
			}
			comments := saved.Comments()
			if len(comments) != 1 || comments[0].Author() != bob || comments[0].Text().String() != "Can we check this?" {
				t.Errorf("comments = %v, want Bob's comment", comments)
			}
			if len(f.publisher.published) != 1 || f.publisher.published[0].Thread != thread.ID() || f.publisher.published[0].Author != bob {
				t.Errorf("published %v, want Comment Posted by Bob", f.publisher.published)
			}
			if !slices.Equal(f.tx.locked, []domain.ThreadID{thread.ID()}) {
				t.Errorf("locked %v, want the new thread", f.tx.locked)
			}
		})
	}

	t.Run("the thread gets the workspace Editing gives for the page", func(t *testing.T) {
		t.Parallel()
		f := newFixture()
		thread, err := f.open.Handle(t.Context(), domain.PageAnchor(page), alice, "Hi", []domain.UserID{bob})
		if err != nil {
			t.Fatal(err)
		}
		if got := f.threads.saved[thread.ID()].Workspace(); got != research {
			t.Errorf("workspace = %v, want research", got)
		}
		if got := f.publisher.published[0]; got.Workspace != research || !slices.Equal(got.Mentions, []domain.UserID{bob}) {
			t.Errorf("Comment Posted = %+v, want research and the mention of Bob", got)
		}
		if !slices.EqualFunc(f.membership.asked, [][]domain.UserID{{alice, bob}}, slices.Equal) {
			t.Errorf("asked Membership %v, want one query for Alice and Bob", f.membership.asked)
		}
	})

	for _, tc := range []struct {
		name     string
		setup    func(*fixture)
		page     domain.PageID
		author   domain.UserID
		text     string
		mentions []domain.UserID
		want     error
	}{
		{"a page that does not exist is refused", nil, "other", alice, "Hi", nil, domain.ErrPageNotFound},
		{"a non-member is answered as for a page that does not exist", nil, page, carol, "Hi", nil, domain.ErrPageNotFound},
		{"a mention of a non-member is refused", nil, page, alice, "Hi", []domain.UserID{carol}, domain.ErrMentionNotMember},
		{"a blank comment is refused", nil, page, alice, " ", nil, domain.ErrInvalidCommentText},
		{"the command is refused when Membership does not answer", func(f *fixture) { f.membership.down = true }, page, alice, "Hi", nil, app.ErrUnavailable},
		{"the command is refused when Editing does not answer", func(f *fixture) { f.pages.down = true }, page, alice, "Hi", nil, app.ErrUnavailable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			f := newFixture()
			if tc.setup != nil {
				tc.setup(f)
			}
			_, err := f.open.Handle(t.Context(), domain.PageAnchor(tc.page), tc.author, tc.text, tc.mentions)
			if !errors.Is(err, tc.want) {
				t.Errorf("error = %v, want %v", err, tc.want)
			}
			f.unchanged(t, nil)
		})
	}

	t.Run("no thread is kept when its event cannot be written", func(t *testing.T) {
		t.Parallel()
		f := newFixture()
		f.publisher.fail = errors.New("outbox unreachable")
		if _, err := f.open.Handle(t.Context(), domain.PageAnchor(page), alice, "Hi", nil); err == nil {
			t.Error("no error")
		}
		f.unchanged(t, nil)
	})
}

func TestPostComment(t *testing.T) {
	t.Parallel()

	t.Run("a member replies in a thread and mentions another member", func(t *testing.T) {
		t.Parallel()
		f := newFixture()
		id := f.openThread(t)
		reply, err := f.post.Handle(t.Context(), id, alice, "@Bob what do you think?", []domain.UserID{bob})
		if err != nil {
			t.Fatal(err)
		}
		comments := f.threads.saved[id].Comments()
		if len(comments) != 2 || comments[1].ID() != reply.ID() || comments[1].Author() != alice || !slices.Equal(comments[1].Mentions(), []domain.UserID{bob}) {
			t.Errorf("comments = %v, want Alice's reply mentioning Bob last", comments)
		}
		if len(f.publisher.published) != 1 || !slices.Equal(f.publisher.published[0].Mentions, []domain.UserID{bob}) || f.publisher.published[0].Workspace != research {
			t.Errorf("published %v, want Comment Posted mentioning Bob", f.publisher.published)
		}
	})

	for _, tc := range []struct {
		name     string
		setup    func(*testing.T, *fixture, domain.ThreadID)
		thread   domain.ThreadID
		author   domain.UserID
		mentions []domain.UserID
		want     error
	}{
		{"a thread that does not exist is refused", nil, "other", alice, nil, domain.ErrThreadNotFound},
		{"a non-member is answered as for a thread that does not exist", nil, "", carol, nil, domain.ErrThreadNotFound},
		{"a mention of a non-member is refused", nil, "", bob, []domain.UserID{carol}, domain.ErrMentionNotMember},
		{"a resolved thread accepts no comment", func(t *testing.T, f *fixture, id domain.ThreadID) {
			if err := f.resolve.Handle(t.Context(), id, bob); err != nil {
				t.Fatal(err)
			}
		}, "", bob, nil, domain.ErrThreadResolved},
		{"the command is refused when Membership does not answer", func(_ *testing.T, f *fixture, _ domain.ThreadID) { f.membership.down = true }, "", bob, nil, app.ErrUnavailable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			f := newFixture()
			id := f.openThread(t)
			if tc.setup != nil {
				tc.setup(t, f, id)
			}
			if tc.thread != "" {
				id = tc.thread
			}
			before := map[domain.ThreadID]*domain.CommentThread{}
			for k, v := range f.threads.saved {
				before[k] = v
			}
			_, err := f.post.Handle(t.Context(), id, tc.author, "Hi", tc.mentions)
			if !errors.Is(err, tc.want) {
				t.Errorf("error = %v, want %v", err, tc.want)
			}
			f.unchanged(t, before)
		})
	}
}

func TestResolveThread(t *testing.T) {
	t.Parallel()

	t.Run("a Viewer resolves a thread", func(t *testing.T) {
		t.Parallel()
		f := newFixture()
		id := f.openThread(t)
		if err := f.resolve.Handle(t.Context(), id, bob); err != nil {
			t.Fatal(err)
		}
		if !f.threads.saved[id].Resolved() {
			t.Error("the thread is not resolved")
		}
		if _, err := f.post.Handle(t.Context(), id, alice, "One more thing", nil); !errors.Is(err, domain.ErrThreadResolved) {
			t.Errorf("comment on the resolved thread: error = %v, want ErrThreadResolved", err)
		}
	})

	for _, tc := range []struct {
		name string
		down bool
		user domain.UserID
		want error
	}{
		{"a non-member is answered as for a thread that does not exist", false, carol, domain.ErrThreadNotFound},
		{"the command is refused when Membership does not answer", true, bob, app.ErrUnavailable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			f := newFixture()
			id := f.openThread(t)
			f.membership.down = tc.down
			if err := f.resolve.Handle(t.Context(), id, tc.user); !errors.Is(err, tc.want) {
				t.Errorf("error = %v, want %v", err, tc.want)
			}
			if f.threads.saved[id].Resolved() {
				t.Error("the thread is resolved")
			}
		})
	}
}

func TestThreadsOfPage(t *testing.T) {
	t.Parallel()

	t.Run("a member reads the threads of a page", func(t *testing.T) {
		t.Parallel()
		f := newFixture()
		id := f.openThread(t)
		got, err := f.list.Handle(t.Context(), page, bob)
		if err != nil {
			t.Fatal(err)
		}
		if len(got) != 1 || got[0].ID() != id {
			t.Errorf("threads = %v, want the open one", got)
		}
	})
	t.Run("a non-member reads no thread, as on a page that has none", func(t *testing.T) {
		t.Parallel()
		f := newFixture()
		f.openThread(t)
		got, err := f.list.Handle(t.Context(), page, carol)
		if err != nil || len(got) != 0 {
			t.Errorf("threads = %v, %v; want none", got, err)
		}
	})
	t.Run("a page with no thread asks nobody", func(t *testing.T) {
		t.Parallel()
		f := newFixture()
		f.membership.down = true
		got, err := f.list.Handle(t.Context(), page, bob)
		if err != nil || len(got) != 0 {
			t.Errorf("threads = %v, %v; want none", got, err)
		}
	})
	t.Run("the query fails when Membership does not answer", func(t *testing.T) {
		t.Parallel()
		f := newFixture()
		f.openThread(t)
		f.membership.down = true
		if _, err := f.list.Handle(t.Context(), page, bob); !errors.Is(err, app.ErrUnavailable) {
			t.Errorf("error = %v, want ErrUnavailable", err)
		}
	})
}

func TestDeleteThreads(t *testing.T) {
	t.Parallel()
	const elsewhere domain.PageID = "elsewhere"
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
		"another page":      domain.PageAnchor(elsewhere),
		"a block elsewhere": domain.BlockAnchor(elsewhere, block),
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
			f := newFixture()
			f.pages.workspaces[elsewhere] = research
			names := map[domain.ThreadID]string{}
			for name, anchor := range anchors {
				thread, err := f.open.Handle(t.Context(), anchor, alice, "Is this right?", nil)
				if err != nil {
					t.Fatal(err)
				}
				names[thread.ID()] = name
			}
			deletions := app.NewDeleteThreads(f.threads)
			events, err := deletions.Handle(t.Context(), tc.deleted)
			if err != nil {
				t.Fatal(err)
			}
			var kept, deleted []string
			for id := range f.threads.saved {
				kept = append(kept, names[id])
			}
			for _, e := range events {
				deleted = append(deleted, names[e.Thread])
			}
			slices.Sort(kept)
			if !slices.Equal(kept, tc.kept) {
				t.Errorf("kept the threads on %v, want %v", kept, tc.kept)
			}
			if len(deleted)+len(kept) != len(anchors) || slices.ContainsFunc(deleted, func(name string) bool { return slices.Contains(kept, name) }) {
				t.Errorf("Thread Deleted for the threads on %v, want one for each thread not kept", deleted)
			}
			// An event delivered twice changes the threads once.
			if events, err := deletions.Handle(t.Context(), tc.deleted); err != nil || len(events) != 0 {
				t.Errorf("deleted again: %v, %v; want no Thread Deleted", events, err)
			}
		})
	}
}
