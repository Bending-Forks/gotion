-- name: InsertNotification :exec
INSERT INTO notifications (id, recipient, subject, workspace_id, by_user, page_id, thread_id, comment_id, status)
VALUES (@id, @recipient, @subject, @workspace_id, @by_user, sqlc.narg('page_id'), sqlc.narg('thread_id'), sqlc.narg('comment_id'), @status);

-- shortcut: every notification of the user in one answer, with no pages; page them once users keep many.
-- name: NotificationsOf :many
SELECT * FROM notifications WHERE recipient = @recipient ORDER BY raised_at DESC, id;

-- name: GetNotification :one
SELECT * FROM notifications WHERE id = @id;

-- The status only moves forward, also when two requests change it at once.
-- name: AdvanceStatus :exec
UPDATE notifications SET status = @status
WHERE id = @id AND array_position(ARRAY['raised', 'delivered', 'read'], status) < array_position(ARRAY['raised', 'delivered', 'read'], @status::text);
