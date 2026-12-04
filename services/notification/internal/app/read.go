package app

import (
	"context"
	"fmt"

	"github.com/Bending-Forks/gotion/services/notification/internal/domain"
)

// DeliverNotifications is the policy of delivery with best effort: the client asking for the notifications of its user delivers those still raised.
type DeliverNotifications struct {
	notifications NotificationRepository
}

func NewDeliverNotifications(notifications NotificationRepository) *DeliverNotifications {
	return &DeliverNotifications{notifications: notifications}
}

// Handle returns the notifications of recipient, the newest first, each raised one delivered.
func (s *DeliverNotifications) Handle(ctx context.Context, recipient domain.UserID) ([]*domain.Notification, error) {
	notifications, err := s.notifications.Of(ctx, recipient)
	if err != nil {
		return nil, fmt.Errorf("notifications of %s: %w", recipient, err)
	}
	for _, n := range notifications {
		if !n.Deliver() {
			continue
		}
		if err := s.notifications.Advance(ctx, n); err != nil {
			return nil, fmt.Errorf("deliver notification %s: %w", n.ID(), err)
		}
	}
	return notifications, nil
}

// MarkAsRead is Mark as read.
type MarkAsRead struct {
	notifications NotificationRepository
}

func NewMarkAsRead(notifications NotificationRepository) *MarkAsRead {
	return &MarkAsRead{notifications: notifications}
}

// Handle marks the notification id as read by user; it fails with domain.ErrNotificationNotFound or domain.ErrNotRecipient.
func (s *MarkAsRead) Handle(ctx context.Context, id domain.NotificationID, user domain.UserID) error {
	n, err := s.notifications.Find(ctx, id)
	if err != nil {
		return err
	}
	changed, err := n.MarkAsRead(user)
	if err != nil || !changed {
		return err
	}
	if err := s.notifications.Advance(ctx, n); err != nil {
		return fmt.Errorf("mark notification %s as read: %w", id, err)
	}
	return nil
}
