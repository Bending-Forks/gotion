-- +goose Up
CREATE TABLE users (
    user_id uuid PRIMARY KEY,
    -- Of two concurrent registrations with the same address, the constraint lets only one in.
    email text NOT NULL CONSTRAINT users_email_key UNIQUE,
    password_hash text NOT NULL
);

CREATE TABLE workspaces (
    workspace_id uuid PRIMARY KEY,
    name text NOT NULL
);

-- The User Registered events whose first workspace exists, written in its transaction, so that a repeated one is skipped.
CREATE TABLE user_registered_applied (
    user_id uuid PRIMARY KEY REFERENCES users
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
DROP TABLE user_registered_applied;
DROP TABLE workspaces;
DROP TABLE users;
