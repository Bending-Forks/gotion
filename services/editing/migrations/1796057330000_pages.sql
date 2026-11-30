-- Up Migration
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
