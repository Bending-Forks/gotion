-- +goose Up
-- by_user is who invited, or who wrote the comment; page_id, thread_id and comment_id say where a mention was written.
CREATE TABLE notifications (
	id uuid PRIMARY KEY,
	recipient uuid NOT NULL,
	subject text NOT NULL CHECK (subject IN ('invitation', 'mention')),
	workspace_id uuid NOT NULL,
	by_user uuid NOT NULL,
	page_id uuid,
	thread_id uuid,
	comment_id uuid,
	status text NOT NULL CHECK (status IN ('raised', 'delivered', 'read')),
	raised_at timestamptz NOT NULL DEFAULT now(),
	CHECK (CASE subject
		WHEN 'mention' THEN page_id IS NOT NULL AND thread_id IS NOT NULL AND comment_id IS NOT NULL
		ELSE page_id IS NULL AND thread_id IS NULL AND comment_id IS NULL
	END)
);

-- The notifications of a user, newest first.
CREATE INDEX notifications_of_recipient ON notifications (recipient, raised_at DESC);

-- consumer.Schema of the chassis, as it is.
CREATE TABLE applied_events (
	event_id text PRIMARY KEY,
	applied_at timestamptz NOT NULL DEFAULT now()
);

-- +goose Down
DROP TABLE applied_events;
DROP TABLE notifications;
