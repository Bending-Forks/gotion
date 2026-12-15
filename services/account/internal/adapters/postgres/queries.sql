-- name: IsEmailAvailable :one
SELECT NOT EXISTS (SELECT 1 FROM users WHERE email = $1);

-- name: GetUser :one
SELECT user_id, email, password_hash, main_workspace_id, first_name, last_name
FROM users
WHERE user_id = $1;

-- name: ListUsersAmong :many
SELECT user_id, email, password_hash, main_workspace_id, first_name, last_name
FROM users
WHERE user_id = ANY(@ids::uuid[]);

-- The address and the password of a user never change, so saving a user that exists writes only its main workspace and its name.
-- name: SaveUser :exec
INSERT INTO users (user_id, email, password_hash, main_workspace_id, first_name, last_name)
VALUES ($1, $2, $3, $4, $5, $6)
ON CONFLICT (user_id) DO UPDATE SET main_workspace_id = EXCLUDED.main_workspace_id, first_name = EXCLUDED.first_name, last_name = EXCLUDED.last_name;

-- name: LockUser :exec
SELECT pg_advisory_xact_lock(hashtextextended('user ' || @user_id::text, 0));

-- name: ListUsersWithMainWorkspace :many
SELECT user_id FROM users WHERE main_workspace_id = @workspace_id::uuid ORDER BY user_id;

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

-- name: GetUserByEmail :one
SELECT user_id, email, password_hash, main_workspace_id, first_name, last_name
FROM users
WHERE email = $1;

-- name: LockSignIns :exec
SELECT pg_advisory_xact_lock(hashtextextended('sign-in ' || @user_id::text, 0));

-- name: DeleteFailedSignInsUntil :exec
DELETE FROM failed_sign_ins
WHERE user_id = $1 AND failed_at <= $2;

-- name: ListFailedSignIns :many
SELECT failed_at
FROM failed_sign_ins
WHERE user_id = $1;

-- name: InsertFailedSignIn :one
INSERT INTO failed_sign_ins (user_id, failed_at)
VALUES ($1, $2)
RETURNING attempt_id;

-- name: DeleteFailedSignIn :exec
DELETE FROM failed_sign_ins
WHERE attempt_id = $1;
