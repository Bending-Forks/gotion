-- Up Migration
-- The session log: the operations Editing accepted for each page, in order, from seq 1. The primary key refuses a seq already taken, which is how an instance of Editing that fell behind learns that another one extended the log of the page. The operation is its JSON as encodeOperation writes it, with the version of the protocol, so an older one can still be replayed.
CREATE TABLE session_log (
  page_id uuid NOT NULL,
  seq bigint NOT NULL CHECK (seq > 0),
  operation jsonb NOT NULL,
  PRIMARY KEY (page_id, seq)
);

-- An operation of a page found by its id, which Submit edit looks up when a replica submits again one that may already be in the log.
CREATE INDEX session_log_operation_id ON session_log (page_id, ((operation #>> '{id,replica}')::integer), ((operation #>> '{id,counter}')::bigint));

-- The pages, with their metadata: a root page has no parent, a sub-page always has one. The parent is not a foreign key, since a page is deleted before its sub-pages, which the policies delete one by one after it, each with a Page Deleted of its own.
CREATE TABLE pages (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  parent_id uuid,
  title text NOT NULL,
  icon text,
  cover text
);

-- Each workspace has exactly one root page: a second one, as when Workspace Created is delivered again, is a unique violation.
CREATE UNIQUE INDEX pages_one_root_page_per_workspace ON pages (workspace_id) WHERE parent_id IS NULL;

-- The sub-pages of a page, which the deletion of the page looks for: it finds them by their parent, also once the row of the parent is gone.
CREATE INDEX pages_parent_id ON pages (parent_id);

-- The pages of a workspace, which the page tree reads: the unique index of the root pages holds only the rows with no parent.
CREATE INDEX pages_workspace_id ON pages (workspace_id);

-- Each page created, changed or deleted notifies its workspace on the channel `page_trees`, which every instance of Editing listens to, so that the clients with a page of the workspace open read the page tree again. A trigger, so that no writer of the table can leave it out; PostgreSQL delivers the notification once the transaction commits, never if it rolls back, and only once for the same workspace in one transaction.
CREATE FUNCTION notify_page_tree() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('page_trees', COALESCE(NEW.workspace_id, OLD.workspace_id)::text);
  RETURN NULL;
END;
$$;

CREATE TRIGGER pages_notify_page_tree AFTER INSERT OR UPDATE OR DELETE ON pages FOR EACH ROW EXECUTE FUNCTION notify_page_tree();

-- The events Editing has applied, which its consumers record in the transaction of the change each one causes, so a repeated delivery changes nothing: the table of consumer.Schema in the Go chassis.
CREATE TABLE applied_events (
  event_id text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

-- The copy of the roles: what each member may do with the content of a workspace, read it or also change it, kept from the events of Membership. A user with no row is unknown to the copy, and Editing asks Membership. The key starts with the workspace, so deleting the membership of a workspace deletes one range of it.
CREATE TABLE accesses (
  workspace_id uuid NOT NULL,
  user_id uuid NOT NULL,
  access text NOT NULL CHECK (access IN ('read', 'change')),
  PRIMARY KEY (workspace_id, user_id)
);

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

-- The last snapshot of each page: the seq of its session log it reaches. A replay starts from it and reads the log after seq; the log keeps every operation, the snapshot only spares reading and checking them again.
CREATE TABLE page_snapshots (
  page_id uuid PRIMARY KEY,
  seq bigint NOT NULL CHECK (seq > 0)
);

-- The operations that rebuild the Page Block Tree of a page as its session log left it at the seq of its snapshot, in the order of seq and part: each extension of the snapshot adds its parts at the seq it reaches, so no row is rewritten and no statement carries more than a part. A part is a JSON array of operations, each as encodeOperation writes it in the log, with the version of the protocol, so a snapshot written by an older version is still read.
CREATE TABLE page_snapshot_parts (
  page_id uuid NOT NULL REFERENCES page_snapshots (page_id),
  seq bigint NOT NULL,
  part integer NOT NULL,
  operations jsonb NOT NULL,
  PRIMARY KEY (page_id, seq, part)
);
