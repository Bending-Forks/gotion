-- +goose Up
-- A deleted workspace keeps its row, so it refuses every further command.
ALTER TABLE workspaces ADD COLUMN deleted boolean NOT NULL DEFAULT false;

-- The workspace Gotion opens at sign-in, unset until the user opens one.
ALTER TABLE users ADD COLUMN main_workspace_id uuid REFERENCES workspaces;

-- +goose Down
ALTER TABLE users DROP COLUMN main_workspace_id;
-- Without the column a deleted workspace would come back, so it goes.
DELETE FROM workspaces WHERE deleted;
ALTER TABLE workspaces DROP COLUMN deleted;
