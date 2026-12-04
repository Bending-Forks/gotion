-- +goose Up
-- The workspaces of a user, which the gateway asks for every Workspace directory.
CREATE INDEX members_user ON members (user_id);

-- +goose Down
DROP INDEX members_user;
