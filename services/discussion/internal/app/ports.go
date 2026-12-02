package app

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"slices"

	"github.com/Bending-Forks/gotion/services/discussion/internal/domain"
)

// ErrUnavailable is wrapped by the error of a lookup whose service did not answer: the command is refused (fail closed).
var ErrUnavailable = errors.New("a service the command asks did not answer")

type CommentThreadRepository interface {
	// Find returns domain.ErrThreadNotFound when no thread has the identity.
	Find(ctx context.Context, id domain.ThreadID) (*domain.CommentThread, error)
	FindByPage(ctx context.Context, page domain.PageID) ([]*domain.CommentThread, error)
	Save(ctx context.Context, thread *domain.CommentThread) error
	// DeleteByAnchor deletes the threads on the anchor, with their comments, and returns the identities of those it deleted; a page anchor also takes the threads on the blocks of the page. Deleting threads that are gone changes nothing.
	DeleteByAnchor(ctx context.Context, anchor domain.Anchor) ([]domain.ThreadID, error)
}

type EventPublisher interface {
	PublishCommentPosted(ctx context.Context, event domain.CommentPosted) error
}

// Transactor runs fn in one transaction that holds the lock of the thread; the repository and the publisher called with the context fn receives take part in it.
type Transactor interface {
	InTransaction(ctx context.Context, thread domain.ThreadID, fn func(ctx context.Context) error) error
}

// MembershipLookupService asks Membership, in one query, which of the users are members of the workspace.
type MembershipLookupService interface {
	Members(ctx context.Context, workspace domain.WorkspaceID, users []domain.UserID) ([]domain.UserID, error)
}

// PageLookupService asks Editing for the workspace of a page; it returns domain.ErrPageNotFound when the page does not exist.
type PageLookupService interface {
	WorkspaceOf(ctx context.Context, page domain.PageID) (domain.WorkspaceID, error)
}

// checkMembers asks Membership whether the user and everyone the comment mentions are members of the workspace. A user who is not a member gets notFound, the answer for something that does not exist.
func checkMembers(ctx context.Context, members MembershipLookupService, workspace domain.WorkspaceID, user domain.UserID, mentions []domain.UserID, notFound error) error {
	users := []domain.UserID{user}
	for _, m := range mentions {
		if m != user {
			users = append(users, m)
		}
	}
	found, err := members.Members(ctx, workspace, users)
	if err != nil {
		return fmt.Errorf("ask Membership for the members of %s: %w", workspace, err)
	}
	if !slices.Contains(found, user) {
		return notFound
	}
	for _, m := range users[1:] {
		if !slices.Contains(found, m) {
			return domain.ErrMentionNotMember
		}
	}
	return nil
}

func newID() string {
	var id [16]byte
	rand.Read(id[:])
	id[6] = id[6]&0x0f | 0x40 // UUID version 4
	id[8] = id[8]&0x3f | 0x80 // RFC 9562 variant
	return fmt.Sprintf("%x-%x-%x-%x-%x", id[:4], id[4:6], id[6:8], id[8:10], id[10:])
}
