package kafka

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/Bending-Forks/gotion/packages/chassis/consumer"
	"github.com/Bending-Forks/gotion/packages/chassis/event"
	"github.com/Bending-Forks/gotion/services/account/internal/adapters/postgres"
	"github.com/Bending-Forks/gotion/services/account/internal/app"
	"github.com/Bending-Forks/gotion/services/account/internal/domain"
)

// MembershipTopic is the channel of every event of Membership.
const MembershipTopic = "membership"

// Register has router apply Member Removed, Member Left and Workspace Membership Deleted, read from topic.
func Register(router *consumer.Router, topic string, policy *app.ClearLostMainWorkspace, logger *slog.Logger) {
	router.Handle(topic, "MemberRemoved", 1, memberLost(policy, func() any { return &MemberRemovedV1{} }, logger))
	router.Handle(topic, "MemberLeft", 1, memberLost(policy, func() any { return &MemberLeftV1{} }, logger))
	router.Handle(topic, "WorkspaceMembershipDeleted", 1, membershipDeleted(policy, logger))
}

// memberLost clears the main workspace of a user who lost it, in the transaction of the router; body returns a new value of the generated type of the event, which checks its data.
func memberLost(policy *app.ClearLostMainWorkspace, body func() any, logger *slog.Logger) consumer.Handler {
	return func(ctx context.Context, tx pgx.Tx, e event.EventEnvelope) error {
		var workspace, user string
		err := check(e.Data, body())
		if err == nil {
			workspace, err = id(e.Data, "workspaceId")
		}
		if err == nil {
			user, err = id(e.Data, "userId")
		}
		if err != nil {
			return skip(ctx, logger, e, err)
		}
		return policy.MemberLost(postgres.WithTransaction(ctx, tx), domain.WorkspaceID(workspace), domain.UserID(user))
	}
}

// membershipDeleted clears the main workspace of every user whose main workspace it was, in the transaction of the router.
func membershipDeleted(policy *app.ClearLostMainWorkspace, logger *slog.Logger) consumer.Handler {
	return func(ctx context.Context, tx pgx.Tx, e event.EventEnvelope) error {
		err := check(e.Data, &WorkspaceMembershipDeletedV1{})
		var workspace string
		if err == nil {
			workspace, err = id(e.Data, "workspaceId")
		}
		if err != nil {
			return skip(ctx, logger, e, err)
		}
		return policy.MembershipDeleted(postgres.WithTransaction(ctx, tx), domain.WorkspaceID(workspace))
	}
}

// skip logs an event outside the schema of Membership and applies nothing: delivered again, it would fail the same way and hold up its partition.
func skip(ctx context.Context, logger *slog.Logger, e event.EventEnvelope, err error) error {
	logger.ErrorContext(ctx, "skip an event of Membership outside its schema", "type", e.Type, "eventId", e.EventId, "err", err)
	return nil
}

// check refuses data that its type, generated from the schema of Membership, refuses. The values are then read by their exact names, as the chassis reads the envelope: encoding/json matches a field whatever its case, so a userid could stand in for the userId.
func check(data event.EventEnvelopeData, body any) error {
	raw, err := json.Marshal(data)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, body)
}

// id takes a UUID in the form of the schema, with its hyphens, and returns it in the one spelling PostgreSQL writes.
func id(data event.EventEnvelopeData, field string) (string, error) {
	s, _ := data[field].(string)
	if len(s) != 36 {
		return "", fmt.Errorf("%s is not a UUID with its hyphens", field)
	}
	u, err := uuid.Parse(s)
	return u.String(), err
}
