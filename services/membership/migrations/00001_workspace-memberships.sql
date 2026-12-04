-- +goose Up
-- A Workspace Membership is the rows of its members: it always keeps an Admin, so it exists as long as it has a row.
CREATE TABLE members (
    workspace_id uuid NOT NULL,
    user_id uuid NOT NULL,
    role text NOT NULL CHECK (role IN ('Admin', 'Editor', 'Viewer')),
    PRIMARY KEY (workspace_id, user_id)
);

-- outbox.Schema of the chassis, as it is.
CREATE TABLE "watermill_outbox" (
	"offset" BIGSERIAL,
	"uuid" VARCHAR(36) NOT NULL,
	"created_at" TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
	"payload" JSON DEFAULT NULL,
	"metadata" JSON DEFAULT NULL,
	"transaction_id" xid8 NOT NULL,
	PRIMARY KEY ("transaction_id", "offset")
);
CREATE TABLE "watermill_offsets_outbox" (
	consumer_group VARCHAR(255) NOT NULL,
	offset_acked BIGINT,
	last_processed_transaction_id xid8 NOT NULL,
	PRIMARY KEY (consumer_group)
);

-- consumer.Schema of the chassis, as it is.
CREATE TABLE applied_events (
	event_id text PRIMARY KEY,
	applied_at timestamptz NOT NULL DEFAULT now()
);

-- +goose Down
DROP TABLE applied_events;
DROP TABLE "watermill_offsets_outbox";
DROP TABLE "watermill_outbox";
DROP TABLE members;
