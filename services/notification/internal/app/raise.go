package app

import (
	"context"
	"crypto/rand"
	"fmt"

	"github.com/Bending-Forks/gotion/services/notification/internal/domain"
)

type NotificationRepository interface {
	Save(ctx context.Context, n *domain.Notification) error
	// Of returns the notifications of recipient, the newest first.
	Of(ctx context.Context, recipient domain.UserID) ([]*domain.Notification, error)
	// Find returns the notification id, or domain.ErrNotificationNotFound.
	Find(ctx context.Context, id domain.NotificationID) (*domain.Notification, error)
	// Advance keeps the status of n, unless the status kept is already past it: two requests that change it at once never take it back.
	Advance(ctx context.Context, n *domain.Notification) error
}

// RaiseNotification is Raise notification, for the policies that tell the invitee of an invitation and every user mentioned in a comment.
type RaiseNotification struct {
	notifications NotificationRepository
}

func NewRaiseNotification(notifications NotificationRepository) *RaiseNotification {
	return &RaiseNotification{notifications: notifications}
}

// Handle raises a notification of subject for each of recipients, but for the author of a mention.
func (s *RaiseNotification) Handle(ctx context.Context, recipients []domain.UserID, subject domain.Subject) error {
	for _, recipient := range recipients {
		n, raised := domain.Raise(domain.NotificationID(newID()), recipient, subject)
		if !raised {
			continue
		}
		if err := s.notifications.Save(ctx, n); err != nil {
			return fmt.Errorf("save notification %s for %s: %w", n.ID(), recipient, err)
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
