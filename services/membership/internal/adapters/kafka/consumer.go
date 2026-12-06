package kafka

import (
	"context"
	"fmt"
	"log/slog"

	"github.com/jackc/pgx/v5"

	"github.com/Bending-Forks/gotion/packages/chassis/consumer"
	"github.com/Bending-Forks/gotion/packages/chassis/event"
	"github.com/Bending-Forks/gotion/services/membership/internal/adapters/postgres"
	"github.com/Bending-Forks/gotion/services/membership/internal/app"
	"github.com/Bending-Forks/gotion/services/membership/internal/domain"
)

// AccountTopic is the channel of every event of Account.
const AccountTopic = "account"

// Register has router apply Workspace Created and Workspace Deleted, read from topic.
func Register(router *consumer.Router, topic string, create *app.CreateWorkspaceMembership, remove *app.DeleteWorkspaceMembership, logger *slog.Logger) {
	router.Handle(topic, "WorkspaceCreated", 1, WorkspaceCreated(create, logger))
	router.Handle(topic, "WorkspaceDeleted", 1, WorkspaceDeleted(remove, logger))
}

// WorkspaceCreated accepts the creator of the workspace as its first Admin, in the transaction of the router.
func WorkspaceCreated(create *app.CreateWorkspaceMembership, logger *slog.Logger) consumer.Handler {
	return func(ctx context.Context, tx pgx.Tx, e event.EventEnvelope) error {
		var workspace, creator string
		err := event.Read(e.Data, &WorkspaceCreatedV1{})
		if err == nil {
			workspace, err = id(e.Data, "workspaceId")
		}
		if err == nil {
			creator, err = id(e.Data, "creatorId")
		}
		if err != nil {
			return skip(ctx, logger, e, err)
		}
		ctx, err = postgres.WithTransaction(ctx, tx, domain.WorkspaceID(workspace))
		if err != nil {
			return err
		}
		return create.Handle(ctx, domain.WorkspaceID(workspace), domain.UserID(creator))
	}
}

// WorkspaceDeleted deletes the membership of the workspace, in the transaction of the router.
func WorkspaceDeleted(remove *app.DeleteWorkspaceMembership, logger *slog.Logger) consumer.Handler {
	return func(ctx context.Context, tx pgx.Tx, e event.EventEnvelope) error {
		err := event.Read(e.Data, &WorkspaceDeletedV1{})
		var workspace string
		if err == nil {
			workspace, err = id(e.Data, "workspaceId")
		}
		if err != nil {
			return skip(ctx, logger, e, err)
		}
		ctx, err = postgres.WithTransaction(ctx, tx, domain.WorkspaceID(workspace))
		if err != nil {
			return err
		}
		return remove.Handle(ctx, domain.WorkspaceID(workspace))
	}
}

// skip logs an event outside the schema of Account and applies nothing: delivered again, it would fail the same way and hold up its partition.
func skip(ctx context.Context, logger *slog.Logger, e event.EventEnvelope, err error) error {
	logger.ErrorContext(ctx, "skip an event of Account outside its schema", "type", e.Type, "eventId", e.EventId, "err", err)
	return nil
}

// id takes a UUID in the form of the schema, with its hyphens, and returns it in the one spelling PostgreSQL writes.
func id(data event.EventEnvelopeData, field string) (string, error) {
	s, err := event.ParseUUID(data[field])
	if err != nil {
		return "", fmt.Errorf("%s: %w", field, err)
	}
	return s, nil
}
