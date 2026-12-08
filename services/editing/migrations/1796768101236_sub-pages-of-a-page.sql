-- Up Migration
-- The sub-pages of a page, which the deletion of the page looks for: it finds them by their parent, also once the row of the parent is gone.
CREATE INDEX pages_parent_id ON pages (parent_id);
