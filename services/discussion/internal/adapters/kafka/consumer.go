package kafka

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"math"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/Bending-Forks/gotion/packages/chassis/consumer"
	"github.com/Bending-Forks/gotion/packages/chassis/event"
	"github.com/Bending-Forks/gotion/services/discussion/internal/adapters/postgres"
	"github.com/Bending-Forks/gotion/services/discussion/internal/app"
	"github.com/Bending-Forks/gotion/services/discussion/internal/domain"
)

// Topic is the channel of every event of Editing.
const Topic = "editing"

// Register has router apply Page Deleted and Block Deleted.
func Register(router *consumer.Router, deletions *app.DeleteThreads, logger *slog.Logger) {
	router.Handle(Topic, "PageDeleted", 1, PageDeleted(deletions, logger))
	router.Handle(Topic, "BlockDeleted", 1, BlockDeleted(deletions, logger))
}

// PageDeleted deletes the threads of the page, those on its blocks included. Each sub-page deleted with it has a Page Deleted of its own.
func PageDeleted(deletions *app.DeleteThreads, logger *slog.Logger) consumer.Handler {
	return handler(deletions, logger, func(data event.EventEnvelopeData) (domain.Anchor, error) {
		if err := check(data, &PageDeletedV1{}); err != nil {
			return domain.Anchor{}, err
		}
		page, err := pageID(data)
		return domain.PageAnchor(page), err
	})
}

// BlockDeleted deletes the threads on the block. The sub-pages of its page blocks have a Page Deleted of their own.
func BlockDeleted(deletions *app.DeleteThreads, logger *slog.Logger) consumer.Handler {
	return handler(deletions, logger, func(data event.EventEnvelopeData) (domain.Anchor, error) {
		if err := check(data, &BlockDeletedV1{}); err != nil {
			return domain.Anchor{}, err
		}
		page, err := pageID(data)
		if err != nil {
			return domain.Anchor{}, err
		}
		block, _ := data["blockId"].(map[string]any)
		replica, err := whole(block["replica"])
		if err != nil {
			return domain.Anchor{}, err
		}
		counter, err := whole(block["counter"])
		if err != nil {
			return domain.Anchor{}, err
		}
		id, err := domain.NewBlockID(replica, counter)
		return domain.BlockAnchor(page, id), err
	})
}

// handler deletes the threads of the anchor that deleted reads in the data of the event, in the transaction of the router.
// An event outside the schema of Editing is logged and skipped: delivered again, it would fail the same way and hold up its partition.
func handler(deletions *app.DeleteThreads, logger *slog.Logger, deleted func(data event.EventEnvelopeData) (domain.Anchor, error)) consumer.Handler {
	return func(ctx context.Context, tx pgx.Tx, e event.EventEnvelope) error {
		anchor, err := deleted(e.Data)
		if err != nil {
			logger.ErrorContext(ctx, "skip an event of Editing outside its schema", "type", e.Type, "eventId", e.EventId, "err", err)
			return nil
		}
		// Thread Deleted is a fact of Discussion alone: nothing reacts to it, so the handler drops it.
		_, err = deletions.Handle(postgres.WithTransaction(ctx, tx), anchor)
		return err
	}
}

var errNotWhole = errors.New("a replica and a counter are whole numbers")

// check refuses data that its type, generated from the schema of Editing, refuses. The values are then read by their exact names, as the chassis reads the envelope: encoding/json matches a field whatever its case, so a pageid could stand in for the pageId.
func check(data event.EventEnvelopeData, body any) error {
	raw, err := json.Marshal(data)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, body)
}

// pageID takes a UUID only, the type of the page of a thread in the database.
func pageID(data event.EventEnvelopeData) (domain.PageID, error) {
	id, _ := data["pageId"].(string)
	u, err := uuid.Parse(id)
	return domain.PageID(u.String()), err
}

// whole returns a JSON number that is a whole number within the safe integers of JavaScript, the range of a BlockId.
func whole(n any) (int, error) {
	f, ok := n.(float64)
	if !ok || f != math.Trunc(f) || math.Abs(f) > 1<<53 {
		return 0, errNotWhole
	}
	return int(f), nil
}
