package domain_test

import (
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/Bending-Forks/gotion/services/discussion/internal/domain"
)

const (
	alice    domain.UserID      = "alice"
	bob      domain.UserID      = "bob"
	research domain.WorkspaceID = "research"
	page     domain.PageID      = "page"
	threadID domain.ThreadID    = "thread"
	firstID  domain.CommentID   = "first"
	replyID  domain.CommentID   = "reply"
)

func text(t *testing.T, s string) domain.CommentText {
	t.Helper()
	body, err := domain.NewCommentText(s)
	if err != nil {
		t.Fatal(err)
	}
	return body
}

func comment(t *testing.T, id domain.CommentID, author domain.UserID, mentions ...domain.UserID) domain.Comment {
	t.Helper()
	c, err := domain.NewComment(id, author, text(t, "Can we check this?"), mentions)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestCommentText(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name  string
		text  string
		valid bool
	}{
		{"a comment has text", "Can we check this?", true},
		{"a comment may be as long as the limit", strings.Repeat("é", domain.MaxCommentLength), true},
		{"an empty comment is refused", "", false},
		{"a blank comment is refused", " \n\t", false},
		{"a comment longer than the limit is refused", strings.Repeat("a", domain.MaxCommentLength+1), false},
		{"text that is not UTF-8 is refused", "\xff", false},
		{"a NUL character, which PostgreSQL cannot store, is refused", "a\x00b", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			body, err := domain.NewCommentText(tc.text)
			if tc.valid && (err != nil || body.String() != tc.text) {
				t.Errorf("NewCommentText(%.20q) = %.20q, %v; want the text", tc.text, body.String(), err)
			}
			if !tc.valid && !errors.Is(err, domain.ErrInvalidCommentText) {
				t.Errorf("NewCommentText(%.20q) error = %v, want ErrInvalidCommentText", tc.text, err)
			}
		})
	}
}

func TestBlockID(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name             string
		replica, counter int
		valid            bool
	}{
		{"a block is named by its replica and counter", 1, 1, true},
		{"the replica starts at 1", 0, 1, false},
		{"the counter starts at 1", 1, 0, false},
		{"replica and counter go up to the largest safe integer of JavaScript", 1<<53 - 1, 1<<53 - 1, true},
		{"the replica is a safe integer of JavaScript", 1 << 53, 1, false},
		{"the counter is a safe integer of JavaScript", 1, 1 << 53, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			block, err := domain.NewBlockID(tc.replica, tc.counter)
			if tc.valid && (err != nil || block.Replica() != tc.replica || block.Counter() != tc.counter) {
				t.Errorf("NewBlockID(%d, %d) = %v, %v", tc.replica, tc.counter, block, err)
			}
			if !tc.valid && !errors.Is(err, domain.ErrInvalidBlockID) {
				t.Errorf("NewBlockID(%d, %d) error = %v, want ErrInvalidBlockID", tc.replica, tc.counter, err)
			}
		})
	}
}

func TestAnchor(t *testing.T) {
	t.Parallel()
	block, err := domain.NewBlockID(2, 7)
	if err != nil {
		t.Fatal(err)
	}

	t.Run("a page anchor names the page and no block", func(t *testing.T) {
		t.Parallel()
		anchor := domain.PageAnchor(page)
		if _, onBlock := anchor.Block(); anchor.Page() != page || onBlock {
			t.Errorf("PageAnchor = %v", anchor)
		}
	})
	t.Run("a block anchor names the page as well as the block", func(t *testing.T) {
		t.Parallel()
		anchor := domain.BlockAnchor(page, block)
		if got, onBlock := anchor.Block(); anchor.Page() != page || !onBlock || got != block {
			t.Errorf("BlockAnchor = %v", anchor)
		}
	})
}

func TestComment(t *testing.T) {
	t.Parallel()

	t.Run("a comment has a text", func(t *testing.T) {
		t.Parallel()
		if _, err := domain.NewComment(firstID, alice, domain.CommentText{}, nil); !errors.Is(err, domain.ErrInvalidCommentText) {
			t.Errorf("NewComment without a text: error = %v, want ErrInvalidCommentText", err)
		}
	})
	t.Run("a comment mentions each member once", func(t *testing.T) {
		t.Parallel()
		if _, err := domain.NewComment(firstID, alice, text(t, "Hi"), []domain.UserID{bob, alice, bob}); !errors.Is(err, domain.ErrRepeatedMention) {
			t.Errorf("NewComment mentioning bob twice: error = %v, want ErrRepeatedMention", err)
		}
	})
	t.Run("a comment mentions at most MaxMentions members", func(t *testing.T) {
		t.Parallel()
		mentions := make([]domain.UserID, domain.MaxMentions+1)
		for i := range mentions {
			mentions[i] = domain.UserID(strings.Repeat("u", i+1))
		}
		if _, err := domain.NewComment(firstID, alice, text(t, "Hi all"), mentions[:domain.MaxMentions]); err != nil {
			t.Errorf("NewComment with MaxMentions mentions: %v", err)
		}
		if _, err := domain.NewComment(firstID, alice, text(t, "Hi all"), mentions); !errors.Is(err, domain.ErrTooManyMentions) {
			t.Errorf("NewComment with MaxMentions+1 mentions: error = %v, want ErrTooManyMentions", err)
		}
	})
	t.Run("the mentions of a comment cannot be changed from outside", func(t *testing.T) {
		t.Parallel()
		mentions := []domain.UserID{bob}
		c, err := domain.NewComment(firstID, alice, text(t, "Hi"), mentions)
		if err != nil {
			t.Fatal(err)
		}
		mentions[0] = alice
		c.Mentions()[0] = alice
		if got := c.Mentions(); !slices.Equal(got, []domain.UserID{bob}) {
			t.Errorf("Mentions() = %v, want [bob]", got)
		}
	})
}

func TestCommentThread(t *testing.T) {
	t.Parallel()

	t.Run("a thread opens with its first comment and the workspace of its page", func(t *testing.T) {
		t.Parallel()
		anchor := domain.PageAnchor(page)
		first := comment(t, firstID, bob, alice)
		thread, posted := domain.OpenThread(threadID, anchor, research, first)

		if thread.ID() != threadID || thread.Anchor() != anchor || thread.Workspace() != research || thread.Resolved() {
			t.Errorf("thread = %v %v %v resolved %v", thread.ID(), thread.Anchor(), thread.Workspace(), thread.Resolved())
		}
		if got := thread.Comments(); len(got) != 1 || got[0].ID() != firstID {
			t.Errorf("Comments() = %v, want the first comment", got)
		}
		want := domain.CommentPosted{Thread: threadID, Comment: firstID, Workspace: research, Anchor: anchor, Author: bob, Mentions: []domain.UserID{alice}}
		if !equalPosted(posted, want) {
			t.Errorf("Comment Posted = %+v, want %+v", posted, want)
		}
	})
	t.Run("a reply is added after the comments of an open thread", func(t *testing.T) {
		t.Parallel()
		thread, _ := domain.OpenThread(threadID, domain.PageAnchor(page), research, comment(t, firstID, bob))
		posted, err := thread.Post(comment(t, replyID, alice, bob))
		if err != nil {
			t.Fatal(err)
		}
		ids := []domain.CommentID{}
		for _, c := range thread.Comments() {
			ids = append(ids, c.ID())
		}
		if !slices.Equal(ids, []domain.CommentID{firstID, replyID}) {
			t.Errorf("comments = %v, want [first reply]", ids)
		}
		want := domain.CommentPosted{Thread: threadID, Comment: replyID, Workspace: research, Anchor: domain.PageAnchor(page), Author: alice, Mentions: []domain.UserID{bob}}
		if !equalPosted(posted, want) {
			t.Errorf("Comment Posted = %+v, want %+v", posted, want)
		}
	})
	t.Run("a resolved thread accepts no new comments", func(t *testing.T) {
		t.Parallel()
		thread, _ := domain.OpenThread(threadID, domain.PageAnchor(page), research, comment(t, firstID, bob))
		if err := thread.Resolve(); err != nil {
			t.Fatal(err)
		}
		if !thread.Resolved() {
			t.Error("Resolved() = false after Resolve")
		}
		if _, err := thread.Post(comment(t, replyID, alice)); !errors.Is(err, domain.ErrThreadResolved) {
			t.Errorf("Post on a resolved thread: error = %v, want ErrThreadResolved", err)
		}
		if got := len(thread.Comments()); got != 1 {
			t.Errorf("%d comments, want 1", got)
		}
	})
	t.Run("a resolved thread cannot be resolved again", func(t *testing.T) {
		t.Parallel()
		thread, _ := domain.OpenThread(threadID, domain.PageAnchor(page), research, comment(t, firstID, bob))
		if err := thread.Resolve(); err != nil {
			t.Fatal(err)
		}
		if err := thread.Resolve(); !errors.Is(err, domain.ErrThreadResolved) {
			t.Errorf("second Resolve: error = %v, want ErrThreadResolved", err)
		}
	})
	t.Run("the comments of a thread cannot be changed from outside", func(t *testing.T) {
		t.Parallel()
		thread, _ := domain.OpenThread(threadID, domain.PageAnchor(page), research, comment(t, firstID, bob))
		thread.Comments()[0] = comment(t, replyID, alice)
		if got := thread.Comments()[0].ID(); got != firstID {
			t.Errorf("first comment = %v, want first", got)
		}
	})
}

func equalPosted(a, b domain.CommentPosted) bool {
	return a.Thread == b.Thread && a.Comment == b.Comment && a.Workspace == b.Workspace && a.Anchor == b.Anchor &&
		a.Author == b.Author && slices.Equal(a.Mentions, b.Mentions)
}
