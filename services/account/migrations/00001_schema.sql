-- +goose Up
-- A deleted workspace keeps its row, so it refuses every further command.
CREATE TABLE workspaces (
    workspace_id uuid PRIMARY KEY,
    name text NOT NULL,
    deleted boolean NOT NULL DEFAULT false
);

CREATE TABLE users (
    user_id uuid PRIMARY KEY,
    -- Of two concurrent registrations with the same address, the constraint lets only one in.
    email text NOT NULL CONSTRAINT users_email_key UNIQUE,
    password_hash text NOT NULL,
    -- The workspace Gotion opens at sign-in, unset until the user opens one.
    main_workspace_id uuid REFERENCES workspaces,
    -- The first and last name of a user, each empty when the user gave none.
    first_name text NOT NULL DEFAULT '',
    last_name text NOT NULL DEFAULT ''
);

-- The User Registered events whose first workspace exists, written in its transaction, so that a repeated one is skipped.
CREATE TABLE user_registered_applied (
    user_id uuid PRIMARY KEY REFERENCES users
);

-- The failed sign-ins of each user within the window of the throttle. An attempt counts as failed from its start until its password is found right, and each new attempt deletes those of its user out of the window.
CREATE TABLE failed_sign_ins (
    attempt_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users,
    failed_at timestamptz NOT NULL
);

CREATE INDEX failed_sign_ins_user_id_idx ON failed_sign_ins (user_id);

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

-- consumer.Schema of the chassis, as it is: the events of Membership that Account has applied.
CREATE TABLE applied_events (
	event_id text PRIMARY KEY,
	applied_at timestamptz NOT NULL DEFAULT now()
);

-- +goose Down
DROP TABLE applied_events;
DROP TABLE "watermill_offsets_outbox";
DROP TABLE "watermill_outbox";
DROP TABLE failed_sign_ins;
DROP TABLE user_registered_applied;
DROP TABLE users;
DROP TABLE workspaces;
