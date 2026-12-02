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
INSERT INTO workspaces (workspace_id, name)
VALUES ($1, $2)
ON CONFLICT (workspace_id) DO UPDATE SET name = EXCLUDED.name;

-- name: MarkUserRegisteredApplied :execrows
INSERT INTO user_registered_applied (user_id)
VALUES ($1)
ON CONFLICT (user_id) DO NOTHING;
