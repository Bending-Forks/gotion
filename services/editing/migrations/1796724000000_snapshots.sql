-- Up Migration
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
