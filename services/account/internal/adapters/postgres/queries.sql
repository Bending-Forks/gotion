-- name: IsEmailAvailable :one
SELECT NOT EXISTS (SELECT 1 FROM users WHERE email = $1);

-- name: GetUser :one
SELECT user_id, email, password_hash
FROM users
WHERE user_id = $1;

-- name: InsertUser :exec
INSERT INTO users (user_id, email, password_hash)
VALUES ($1, $2, $3);

-- name: SaveWorkspace :exec
INSERT INTO workspaces (workspace_id, name, deleted)
VALUES ($1, $2, $3)
ON CONFLICT (workspace_id) DO UPDATE SET name = EXCLUDED.name, deleted = EXCLUDED.deleted;

-- name: GetWorkspace :one
SELECT workspace_id, name, deleted
FROM workspaces
WHERE workspace_id = $1;

-- name: LockWorkspace :exec
SELECT pg_advisory_xact_lock(hashtextextended(@workspace_id::text, 0));

-- name: MarkUserRegisteredApplied :execrows
INSERT INTO user_registered_applied (user_id)
VALUES ($1)
ON CONFLICT (user_id) DO NOTHING;

-- name: FindUserIDByEmail :one
SELECT user_id FROM users WHERE email = $1;

-- name: GetMainWorkspace :one
SELECT main_workspace_id FROM users WHERE user_id = $1;

-- name: ListWorkspaceNames :many
SELECT workspace_id, name
FROM workspaces
WHERE workspace_id = ANY(@ids::uuid[]) AND NOT deleted
ORDER BY workspace_id;
