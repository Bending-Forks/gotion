-- name: LockWorkspace :exec
SELECT pg_advisory_xact_lock(hashtextextended(sqlc.arg(workspace_id)::text, 0));

-- name: ListMembers :many
SELECT user_id, role FROM members WHERE workspace_id = $1 ORDER BY user_id;

-- name: DeleteMembers :exec
DELETE FROM members WHERE workspace_id = $1;

-- name: InsertMember :exec
INSERT INTO members (workspace_id, user_id, role) VALUES ($1, $2, $3);

-- name: ListWorkspacesOfUser :many
SELECT workspace_id, role, false AS pending FROM members WHERE user_id = $1
UNION ALL
SELECT workspace_id, role, true AS pending FROM invitations WHERE invitee_id = $1
ORDER BY workspace_id;

-- name: ListInvitations :many
SELECT invitee_id, role, invited_by FROM invitations WHERE workspace_id = $1 ORDER BY invitee_id;

-- name: DeleteInvitations :exec
DELETE FROM invitations WHERE workspace_id = $1;

-- name: InsertInvitation :exec
INSERT INTO invitations (workspace_id, invitee_id, role, invited_by) VALUES ($1, $2, $3, $4);
