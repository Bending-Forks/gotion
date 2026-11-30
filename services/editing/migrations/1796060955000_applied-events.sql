-- Up Migration
-- The events Editing has applied, which its consumers record in the transaction of the change each one causes, so a repeated delivery changes nothing: the table of consumer.Schema in the Go chassis.
CREATE TABLE applied_events (
  event_id text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
