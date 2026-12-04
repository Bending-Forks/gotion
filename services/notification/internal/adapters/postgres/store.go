package postgres

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"

	"github.com/Bending-Forks/gotion/services/notification/internal/app"
	"github.com/Bending-Forks/gotion/services/notification/internal/domain"
)

// Store keeps the notifications on db: a pool, or the transaction in which a consumer applies an event.
// No advisory lock: Notification has no outbox whose order a lock would keep.
type Store struct {
	q *Queries
}

var _ app.NotificationRepository = (*Store)(nil)

func NewStore(db DBTX) *Store { return &Store{q: New(db)} }

var (
	subjects = map[domain.Kind]string{domain.Invitation: "invitation", domain.Mention: "mention"}
	statuses = map[domain.Status]string{domain.Raised: "raised", domain.Delivered: "delivered", domain.Read: "read"}
)

func (s *Store) Save(ctx context.Context, n *domain.Notification) error {
	subject := n.Subject()
	params := InsertNotificationParams{
		ID:          string(n.ID()),
		Recipient:   string(n.Recipient()),
		Subject:     subjects[subject.Kind()],
		WorkspaceID: string(subject.Workspace()),
		ByUser:      string(subject.By()),
		Status:      statuses[n.Status()],
	}
	if page, thread, comment, ok := subject.Comment(); ok {
		params.PageID, params.ThreadID, params.CommentID = new(string(page)), new(string(thread)), new(string(comment))
	}
	if err := s.q.InsertNotification(ctx, params); err != nil {
		return fmt.Errorf("insert notification %s: %w", n.ID(), err)
	}
	return nil
}

func (s *Store) Of(ctx context.Context, recipient domain.UserID) ([]*domain.Notification, error) {
	rows, err := s.q.NotificationsOf(ctx, string(recipient))
	if err != nil {
		return nil, fmt.Errorf("select the notifications of %s: %w", recipient, err)
	}
	notifications := make([]*domain.Notification, len(rows))
	for i, row := range rows {
		notifications[i] = restore(row)
	}
	return notifications, nil
}

func (s *Store) Find(ctx context.Context, id domain.NotificationID) (*domain.Notification, error) {
	row, err := s.q.GetNotification(ctx, string(id))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, domain.ErrNotificationNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("select notification %s: %w", id, err)
	}
	return restore(row), nil
}

func (s *Store) Advance(ctx context.Context, n *domain.Notification) error {
	if err := s.q.AdvanceStatus(ctx, AdvanceStatusParams{ID: string(n.ID()), Status: statuses[n.Status()]}); err != nil {
		return fmt.Errorf("update the status of notification %s: %w", n.ID(), err)
	}
	return nil
}

// restore reads a row the checks of the table keep valid: a known subject and status, and the place of a mention.
func restore(row Notification) *domain.Notification {
	subject := domain.NewInvitation(domain.WorkspaceID(row.WorkspaceID), domain.UserID(row.ByUser))
	if row.Subject == subjects[domain.Mention] {
		subject = domain.NewMention(domain.WorkspaceID(row.WorkspaceID), domain.PageID(*row.PageID), domain.ThreadID(*row.ThreadID), domain.CommentID(*row.CommentID), domain.UserID(row.ByUser))
	}
	var status domain.Status
	for s, name := range statuses {
		if name == row.Status {
			status = s
		}
	}
	return domain.Restore(domain.NotificationID(row.ID), domain.UserID(row.Recipient), subject, status)
}
