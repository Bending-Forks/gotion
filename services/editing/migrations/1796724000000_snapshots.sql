-- Up Migration
-- The last snapshot of each page: the operations that rebuild its Page Block Tree as its session log left it at seq, in a JSON array, each as encodeOperation writes it in the log, with the version of the protocol, so a snapshot written by an older version is still read. A replay starts from it and reads the log after seq; the log keeps every operation, the snapshot only spares reading and checking them again.
CREATE TABLE page_snapshots (
  page_id uuid PRIMARY KEY,
  seq bigint NOT NULL CHECK (seq > 0),
  operations jsonb NOT NULL
);
