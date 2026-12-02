-- Up Migration
-- The copy of the roles: what each member may do with the content of a workspace, read it or also change it, kept from the events of Membership. A user with no row is unknown to the copy, and Editing asks Membership. The key starts with the workspace, so deleting the membership of a workspace deletes one range of it.
CREATE TABLE accesses (
  workspace_id uuid NOT NULL,
  user_id uuid NOT NULL,
  access text NOT NULL CHECK (access IN ('read', 'change')),
  PRIMARY KEY (workspace_id, user_id)
);
