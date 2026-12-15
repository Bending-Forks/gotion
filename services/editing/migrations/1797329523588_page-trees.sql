-- Up Migration
-- Each page created, changed or deleted notifies its workspace on the channel `page_trees`, which every instance of Editing listens to, so that the clients with a page of the workspace open read the page tree again. A trigger, so that no writer of the table can leave it out; PostgreSQL delivers the notification once the transaction commits, never if it rolls back, and only once for the same workspace in one transaction.
CREATE FUNCTION notify_page_tree() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('page_trees', COALESCE(NEW.workspace_id, OLD.workspace_id)::text);
  RETURN NULL;
END;
$$;

CREATE TRIGGER pages_notify_page_tree AFTER INSERT OR UPDATE OR DELETE ON pages FOR EACH ROW EXECUTE FUNCTION notify_page_tree();
