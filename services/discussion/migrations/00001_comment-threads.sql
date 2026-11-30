-- +goose Up
CREATE TABLE comment_threads (
    thread_id uuid PRIMARY KEY,
    workspace_id uuid NOT NULL,
    page_id uuid NOT NULL,
    -- The block of a block anchor, both null for a page anchor; a counter of the CRDT may pass 2^31.
    block_replica bigint CHECK (block_replica >= 1),
    block_counter bigint CHECK (block_counter >= 1),
    resolved boolean NOT NULL DEFAULT false,
    opened_at timestamptz NOT NULL DEFAULT now(),
    CHECK ((block_replica IS NULL) = (block_counter IS NULL))
);

CREATE INDEX comment_threads_page ON comment_threads (page_id);

CREATE TABLE comments (
    comment_id uuid PRIMARY KEY,
    thread_id uuid NOT NULL REFERENCES comment_threads ON DELETE CASCADE,
    -- The place of the comment in its thread, from 0 for the first one.
    position integer NOT NULL,
    author_id uuid NOT NULL,
    text text NOT NULL,
    mentions uuid[] NOT NULL,
    UNIQUE (thread_id, position)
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

-- +goose Down
DROP TABLE "watermill_offsets_outbox";
DROP TABLE "watermill_outbox";
DROP TABLE comments;
DROP TABLE comment_threads;
