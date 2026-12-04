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
		err := check(e.Data, &WorkspaceCreatedV1{})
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
		err := check(e.Data, &WorkspaceDeletedV1{})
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

// check refuses data that its type, generated from the schema of Account, refuses. The values are then read by their exact names, as the chassis reads the envelope: encoding/json matches a field whatever its case, so a workspaceid could stand in for the workspaceId.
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
