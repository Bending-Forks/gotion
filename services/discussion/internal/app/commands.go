package app

import (
	"context"
	"errors"
	"fmt"

	"github.com/Bending-Forks/gotion/services/discussion/internal/domain"
)

// OpenThread is Post comment without a thread: it opens one on the anchor with the comment.
type OpenThread struct {
	threads   CommentThreadRepository
	publisher EventPublisher
	tx        Transactor
	members   MembershipLookupService
	pages     PageLookupService
}

func NewOpenThread(threads CommentThreadRepository, publisher EventPublisher, tx Transactor, members MembershipLookupService, pages PageLookupService) *OpenThread {
	return &OpenThread{threads: threads, publisher: publisher, tx: tx, members: members, pages: pages}
}

func (s *OpenThread) Handle(ctx context.Context, anchor domain.Anchor, author domain.UserID, text string, mentions []domain.UserID) (*domain.CommentThread, error) {
	first, err := newComment(author, text, mentions)
	if err != nil {
		return nil, err
	}
	workspace, err := s.pages.WorkspaceOf(ctx, anchor.Page())
	if err != nil {
		return nil, fmt.Errorf("ask Editing for the workspace of page %s: %w", anchor.Page(), err)
	}
	if err := checkMembers(ctx, s.members, workspace, author, first.Mentions(), domain.ErrPageNotFound); err != nil {
		return nil, err
	}
	thread, posted := domain.OpenThread(domain.ThreadID(newID()), anchor, workspace, first)
	err = s.tx.InTransaction(ctx, thread.ID(), func(ctx context.Context) error {
		if err := s.threads.Save(ctx, thread); err != nil {
			return fmt.Errorf("save thread %s: %w", thread.ID(), err)
		}
		return s.publisher.PublishCommentPosted(ctx, posted)
	})
	if err != nil {
		return nil, err
	}
	return thread, nil
}

// PostComment is Post comment in an open thread.
type PostComment struct {
	threads   CommentThreadRepository
	publisher EventPublisher
	tx        Transactor
	members   MembershipLookupService
}

func NewPostComment(threads CommentThreadRepository, publisher EventPublisher, tx Transactor, members MembershipLookupService) *PostComment {
	return &PostComment{threads: threads, publisher: publisher, tx: tx, members: members}
}

func (s *PostComment) Handle(ctx context.Context, id domain.ThreadID, author domain.UserID, text string, mentions []domain.UserID) (domain.Comment, error) {
	comment, err := newComment(author, text, mentions)
	if err != nil {
		return domain.Comment{}, err
	}
	thread, err := s.threads.Find(ctx, id)
	if err != nil {
		return domain.Comment{}, err
	}
	// The workspace of a thread never changes, so it is checked before the transaction, which holds no lock while Membership answers.
	if err := checkMembers(ctx, s.members, thread.Workspace(), author, comment.Mentions(), domain.ErrThreadNotFound); err != nil {
		return domain.Comment{}, err
	}
	err = s.tx.InTransaction(ctx, id, func(ctx context.Context) error {
		thread, err := s.threads.Find(ctx, id)
		if err != nil {
			return err
		}
		posted, err := thread.Post(comment)
		if err != nil {
			return err
		}
		if err := s.threads.Save(ctx, thread); err != nil {
			return fmt.Errorf("save thread %s: %w", id, err)
		}
		return s.publisher.PublishCommentPosted(ctx, posted)
	})
	if err != nil {
		return domain.Comment{}, err
	}
	return comment, nil
}

type ResolveThread struct {
	threads CommentThreadRepository
	tx      Transactor
	members MembershipLookupService
}

func NewResolveThread(threads CommentThreadRepository, tx Transactor, members MembershipLookupService) *ResolveThread {
	return &ResolveThread{threads: threads, tx: tx, members: members}
}

func (s *ResolveThread) Handle(ctx context.Context, id domain.ThreadID, user domain.UserID) error {
	thread, err := s.threads.Find(ctx, id)
	if err != nil {
		return err
	}
	if err := checkMembers(ctx, s.members, thread.Workspace(), user, nil, domain.ErrThreadNotFound); err != nil {
		return err
	}
	return s.tx.InTransaction(ctx, id, func(ctx context.Context) error {
		thread, err := s.threads.Find(ctx, id)
		if err != nil {
			return err
		}
		if err := thread.Resolve(); err != nil {
			return err
		}
		if err := s.threads.Save(ctx, thread); err != nil {
			return fmt.Errorf("save thread %s: %w", id, err)
		}
		return nil
	})
}

// ThreadsOfPage answers the threads of a page to a member of its workspace, and no thread to anyone else, as for a page that has none.
type ThreadsOfPage struct {
	threads CommentThreadRepository
	members MembershipLookupService
}

func NewThreadsOfPage(threads CommentThreadRepository, members MembershipLookupService) *ThreadsOfPage {
	return &ThreadsOfPage{threads: threads, members: members}
}

func (s *ThreadsOfPage) Handle(ctx context.Context, page domain.PageID, user domain.UserID) ([]*domain.CommentThread, error) {
	threads, err := s.threads.FindByPage(ctx, page)
	if err != nil {
		return nil, fmt.Errorf("find the threads of page %s: %w", page, err)
	}
	if len(threads) == 0 {
		return nil, nil
	}
	// Every thread of a page has the workspace of the page.
	err = checkMembers(ctx, s.members, threads[0].Workspace(), user, nil, domain.ErrPageNotFound)
	if errors.Is(err, domain.ErrPageNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return threads, nil
}

// DeleteThreads is Delete thread, issued by the policies whenever a page is deleted, delete its comment threads, and whenever a block is deleted, delete its comment threads.
type DeleteThreads struct {
	threads CommentThreadRepository
}

func NewDeleteThreads(threads CommentThreadRepository) *DeleteThreads {
	return &DeleteThreads{threads: threads}
}

// Handle deletes the threads of a deleted page or block, and returns a Thread Deleted for each; a deleted page takes the threads on its blocks with it.
func (s *DeleteThreads) Handle(ctx context.Context, deleted domain.Anchor) ([]domain.ThreadDeleted, error) {
	ids, err := s.threads.DeleteByAnchor(ctx, deleted)
	if err != nil {
		return nil, fmt.Errorf("delete the threads of page %s: %w", deleted.Page(), err)
	}
	events := make([]domain.ThreadDeleted, len(ids))
	for i, id := range ids {
		events[i] = domain.ThreadDeleted{Thread: id}
	}
	return events, nil
}

func newComment(author domain.UserID, text string, mentions []domain.UserID) (domain.Comment, error) {
	body, err := domain.NewCommentText(text)
	if err != nil {
		return domain.Comment{}, err
	}
	return domain.NewComment(domain.CommentID(newID()), author, body, mentions)
}
