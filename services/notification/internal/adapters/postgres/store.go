package postgres

import (
	"context"
	"fmt"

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
