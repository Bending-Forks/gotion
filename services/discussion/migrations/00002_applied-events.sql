-- +goose Up
-- consumer.Schema of the chassis, as it is.
CREATE TABLE applied_events (
	event_id text PRIMARY KEY,
	applied_at timestamptz NOT NULL DEFAULT now()
);

-- +goose Down
DROP TABLE applied_events;
