-- Up Migration
-- The replicas of each page: Join session gives a replica the next number of its page and records the user it gave it to, so that a replica that joins again, even after Editing restarts, gets its number back, and only for the same user.
CREATE TABLE replicas (
  page_id uuid NOT NULL,
  replica integer NOT NULL CHECK (replica > 0),
  user_id uuid NOT NULL,
  PRIMARY KEY (page_id, replica)
);

-- The sub-page of every page block in a session log. The append of a page block claims its sub-page in the same statement, and the key refuses a second claim, from another page or another instance of Editing too, so two page blocks never hold the same sub-page. A claim stays after its page block is deleted, since deleting the page block deletes that page.
CREATE TABLE sub_pages (
  sub_page_id uuid PRIMARY KEY,
  page_id uuid NOT NULL
);

-- An operation of a page found by its id, which Submit edit looks up when a replica submits again one that may already be in the log.
CREATE INDEX session_log_operation_id ON session_log (page_id, ((operation #>> '{id,replica}')::integer), ((operation #>> '{id,counter}')::bigint));
