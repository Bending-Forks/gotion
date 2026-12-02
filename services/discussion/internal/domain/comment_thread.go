package domain

import (
	"errors"
	"slices"
	"strings"
	"unicode/utf8"
)

type (
	ThreadID    string
	CommentID   string
	PageID      string
	WorkspaceID string
	UserID      string
)

const (
	// MaxCommentLength is the most characters a comment holds.
	MaxCommentLength = 10000
	// MaxMentions is the most members a comment mentions: with its author, the most Membership is asked about at once.
	MaxMentions = 99
	// maxBlockPart is the largest replica or counter of a block, the largest safe integer of JavaScript, where the CRDT package numbers the blocks.
	maxBlockPart = 1<<53 - 1
)

var (
	ErrInvalidCommentText = errors.New("a comment must not be blank, must hold no NUL character and must be at most 10000 characters")
	ErrInvalidBlockID     = errors.New("a block is named by a replica and a counter, both from 1 to 2^53 - 1")
	ErrTooManyMentions    = errors.New("a comment mentions at most 99 members")
	ErrRepeatedMention    = errors.New("a comment mentions each member once")
	ErrThreadResolved     = errors.New("the comment thread is resolved")
	ErrThreadNotFound     = errors.New("no comment thread with this identity in a workspace of the user")
	ErrPageNotFound       = errors.New("no page with this identity in a workspace of the user")
	ErrMentionNotMember   = errors.New("a mentioned user is not a member of the workspace")
)

// BlockID names a block in its page, as the CRDT package does: the replica that inserted it and the Lamport counter of that insertion.
type BlockID struct {
	replica, counter int
}

func NewBlockID(replica, counter int) (BlockID, error) {
	if replica < 1 || counter < 1 || replica > maxBlockPart || counter > maxBlockPart {
		return BlockID{}, ErrInvalidBlockID
	}
	return BlockID{replica: replica, counter: counter}, nil
}

func (b BlockID) Replica() int { return b.replica }
func (b BlockID) Counter() int { return b.counter }

// Anchor is where a thread is attached: the whole page, or one of its blocks. Both name the page.
type Anchor struct {
	page    PageID
	block   BlockID
	onBlock bool
}

func PageAnchor(page PageID) Anchor { return Anchor{page: page} }

func BlockAnchor(page PageID, block BlockID) Anchor {
	return Anchor{page: page, block: block, onBlock: true}
}

func (a Anchor) Page() PageID { return a.page }

// Block returns the block of a block anchor, and false for a page anchor.
func (a Anchor) Block() (BlockID, bool) { return a.block, a.onBlock }

// CommentText is the Markdown of a comment.
type CommentText struct {
	value string
}

func NewCommentText(text string) (CommentText, error) {
	if !utf8.ValidString(text) || strings.ContainsRune(text, 0) || strings.TrimSpace(text) == "" || utf8.RuneCountInString(text) > MaxCommentLength {
		return CommentText{}, ErrInvalidCommentText
	}
	return CommentText{value: text}, nil
}

func (t CommentText) String() string { return t.value }

type Comment struct {
	id       CommentID
	author   UserID
	text     CommentText
	mentions []UserID
}

func NewComment(id CommentID, author UserID, text CommentText, mentions []UserID) (Comment, error) {
	// Only the zero CommentText, which NewCommentText never returns, is empty.
	if text.value == "" {
		return Comment{}, ErrInvalidCommentText
	}
	if len(mentions) > MaxMentions {
		return Comment{}, ErrTooManyMentions
	}
	for i, user := range mentions {
		if slices.Contains(mentions[:i], user) {
			return Comment{}, ErrRepeatedMention
		}
	}
	return Comment{id: id, author: author, text: text, mentions: slices.Clone(mentions)}, nil
}

func (c Comment) ID() CommentID      { return c.id }
func (c Comment) Author() UserID     { return c.author }
func (c Comment) Text() CommentText  { return c.text }
func (c Comment) Mentions() []UserID { return slices.Clone(c.mentions) }

// CommentPosted is raised by every comment, the first one of a thread included.
type CommentPosted struct {
	Thread    ThreadID
	Comment   CommentID
	Workspace WorkspaceID
	Anchor    Anchor
	Author    UserID
	Mentions  []UserID
}

// ThreadDeleted is raised by Delete thread for each thread a deleted page or block takes with it. No other context reacts to it, so Discussion does not publish it.
type ThreadDeleted struct {
	Thread ThreadID
}

// CommentThread is a conversation attached to a page or to one of its blocks. Its anchor and workspace never change, and it is never empty.
type CommentThread struct {
	id        ThreadID
	anchor    Anchor
	workspace WorkspaceID
	comments  []Comment
	resolved  bool
}

// OpenThread is the CommentThreadFactory: it opens a thread together with its first comment. The workspace is the one of the page of the anchor, which the application service asks Editing.
func OpenThread(id ThreadID, anchor Anchor, workspace WorkspaceID, first Comment) (*CommentThread, CommentPosted) {
	thread := &CommentThread{id: id, anchor: anchor, workspace: workspace, comments: []Comment{first}}
	return thread, thread.posted(first)
}

// RestoreThread rebuilds a thread the repository stored, with its comments in the order they were posted.
func RestoreThread(id ThreadID, anchor Anchor, workspace WorkspaceID, comments []Comment, resolved bool) *CommentThread {
	return &CommentThread{id: id, anchor: anchor, workspace: workspace, comments: slices.Clone(comments), resolved: resolved}
}

func (t *CommentThread) ID() ThreadID           { return t.id }
func (t *CommentThread) Anchor() Anchor         { return t.anchor }
func (t *CommentThread) Workspace() WorkspaceID { return t.workspace }
func (t *CommentThread) Resolved() bool         { return t.resolved }

// Comments returns the comments in the order they were posted.
func (t *CommentThread) Comments() []Comment { return slices.Clone(t.comments) }

// Post adds a comment to the thread, which must not be resolved.
func (t *CommentThread) Post(c Comment) (CommentPosted, error) {
	if t.resolved {
		return CommentPosted{}, ErrThreadResolved
	}
	t.comments = append(t.comments, c)
	return t.posted(c), nil
}

// Resolve marks the thread as resolved, after which it accepts no comments.
func (t *CommentThread) Resolve() error {
	if t.resolved {
		return ErrThreadResolved
	}
	t.resolved = true
	return nil
}

func (t *CommentThread) posted(c Comment) CommentPosted {
	return CommentPosted{Thread: t.id, Comment: c.id, Workspace: t.workspace, Anchor: t.anchor, Author: c.author, Mentions: c.Mentions()}
}
