-- name: LockWorkspace :exec
SELECT pg_advisory_xact_lock(hashtextextended(sqlc.arg(workspace_id)::text, 0));

-- name: ListMembers :many
SELECT user_id, role FROM members WHERE workspace_id = $1 ORDER BY user_id;

-- name: DeleteMembers :exec
DELETE FROM members WHERE workspace_id = $1;

-- name: InsertMember :exec
INSERT INTO members (workspace_id, user_id, role) VALUES ($1, $2, $3);

-- name: ListWorkspacesOfUser :many
SELECT workspace_id, role FROM members WHERE user_id = $1 ORDER BY workspace_id;
