-- Up Migration
-- The pages of a workspace, which the page tree reads: the unique index of the root pages holds only the rows with no parent.
CREATE INDEX pages_workspace_id ON pages (workspace_id);
