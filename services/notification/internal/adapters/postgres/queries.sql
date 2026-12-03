-- name: InsertNotification :exec
INSERT INTO notifications (id, recipient, subject, workspace_id, by_user, page_id, thread_id, comment_id, status)
VALUES (@id, @recipient, @subject, @workspace_id, @by_user, sqlc.narg('page_id'), sqlc.narg('thread_id'), sqlc.narg('comment_id'), @status);
