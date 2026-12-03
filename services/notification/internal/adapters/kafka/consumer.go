package kafka

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/Bending-Forks/gotion/packages/chassis/consumer"
	"github.com/Bending-Forks/gotion/packages/chassis/event"
	"github.com/Bending-Forks/gotion/services/notification/internal/adapters/postgres"
	"github.com/Bending-Forks/gotion/services/notification/internal/app"
	"github.com/Bending-Forks/gotion/services/notification/internal/domain"
)

// The channels of every event of Membership and of Discussion.
const (
	MembershipTopic = "membership"
	DiscussionTopic = "discussion"
)

// Register has router apply Member Invited and Comment Posted.
func Register(router *consumer.Router, logger *slog.Logger) {
	router.Handle(MembershipTopic, "MemberInvited", 1, MemberInvited(logger))
	router.Handle(DiscussionTopic, "CommentPosted", 1, CommentPosted(logger))
}

// MemberInvited tells the invitee of the invitation.
func MemberInvited(logger *slog.Logger) consumer.Handler { return handler(logger, invitation) }

// CommentPosted tells every user the comment mentions of the mention, but its author.
func CommentPosted(logger *slog.Logger) consumer.Handler { return handler(logger, mention) }

type translation func(data event.EventEnvelopeData) ([]domain.UserID, domain.Subject, error)

// handler raises the notifications that translate reads in the data of the event, in the transaction of the router.
// An event outside the schema of its producer is logged and skipped: delivered again, it would fail the same way and hold up its partition.
func handler(logger *slog.Logger, translate translation) consumer.Handler {
	return func(ctx context.Context, tx pgx.Tx, e event.EventEnvelope) error {
		recipients, subject, err := translate(e.Data)
		if err != nil {
			logger.ErrorContext(ctx, "skip an event outside the schema of its producer", "type", e.Type, "eventId", e.EventId, "err", err)
			return nil
		}
		return app.NewRaiseNotification(postgres.NewStore(tx)).Handle(ctx, recipients, subject)
	}
}

func invitation(data event.EventEnvelopeData) ([]domain.UserID, domain.Subject, error) {
	if err := check(data, &MemberInvitedV1{}); err != nil {
		return nil, domain.Subject{}, err
	}
	ids, err := uuids(data, "workspaceId", "inviteeId", "invitedBy")
	if err != nil {
		return nil, domain.Subject{}, err
	}
	return []domain.UserID{domain.UserID(ids[1])}, domain.NewInvitation(domain.WorkspaceID(ids[0]), domain.UserID(ids[2])), nil
}

func mention(data event.EventEnvelopeData) ([]domain.UserID, domain.Subject, error) {
	if err := check(data, &CommentPostedV1{}); err != nil {
		return nil, domain.Subject{}, err
	}
	ids, err := uuids(data, "workspaceId", "pageId", "threadId", "commentId", "authorId")
	if err != nil {
		return nil, domain.Subject{}, err
	}
	mentions, ok := data["mentions"].([]any)
	if !ok {
		return nil, domain.Subject{}, errors.New("mentions: not a list")
	}
	var recipients []domain.UserID
	for _, m := range mentions {
		id, err := parse(m)
		if err != nil {
			return nil, domain.Subject{}, fmt.Errorf("mentions: %w", err)
		}
		// The same user, written in two cases, is told once.
		if !slices.Contains(recipients, domain.UserID(id)) {
			recipients = append(recipients, domain.UserID(id))
		}
	}
	subject := domain.NewMention(domain.WorkspaceID(ids[0]), domain.PageID(ids[1]), domain.ThreadID(ids[2]), domain.CommentID(ids[3]), domain.UserID(ids[4]))
	return recipients, subject, nil
}

// check refuses data that its type, generated from the schema of the producer, refuses. The values are then read by their exact names, as the chassis reads the envelope: encoding/json matches a field whatever its case, so an inviteeid could stand in for the inviteeId.
func check(data event.EventEnvelopeData, body any) error {
	raw, err := json.Marshal(data)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, body)
}

// uuids reads the UUIDs at keys, in lower case, so one UUID written in two cases names one user.
func uuids(data event.EventEnvelopeData, keys ...string) ([]string, error) {
	ids := make([]string, len(keys))
	for i, key := range keys {
		id, err := parse(data[key])
		if err != nil {
			return nil, fmt.Errorf("%s: %w", key, err)
		}
		ids[i] = id
	}
	return ids, nil
}

var errNotUUID = errors.New("not a UUID")

// parse takes only the form of a UUID the schemas mean, with its hyphens, which uuid.Parse does not require.
func parse(value any) (string, error) {
	s, ok := value.(string)
	if !ok || len(s) != 36 {
		return "", errNotUUID
	}
	u, err := uuid.Parse(s)
	if err != nil {
		return "", errNotUUID
	}
	return u.String(), nil
}
