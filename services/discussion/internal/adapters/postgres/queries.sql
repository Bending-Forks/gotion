-- name: LockThread :exec
SELECT pg_advisory_xact_lock(hashtextextended(sqlc.arg(thread_id)::text, 0));

-- name: GetThread :one
SELECT thread_id, workspace_id, page_id, block_replica, block_counter, resolved
FROM comment_threads
WHERE thread_id = $1;

-- name: ListThreadsOfPage :many
SELECT thread_id, workspace_id, page_id, block_replica, block_counter, resolved
FROM comment_threads
WHERE page_id = $1
ORDER BY opened_at, thread_id;

-- name: ListComments :many
SELECT comment_id, thread_id, author_id, text, mentions
FROM comments
WHERE thread_id = ANY(sqlc.arg(thread_ids)::uuid[])
ORDER BY thread_id, position;

-- name: SaveThread :exec
INSERT INTO comment_threads (thread_id, workspace_id, page_id, block_replica, block_counter, resolved)
VALUES ($1, $2, $3, $4, $5, $6)
ON CONFLICT (thread_id) DO UPDATE SET resolved = EXCLUDED.resolved;

-- name: CountComments :one
SELECT count(*) FROM comments WHERE thread_id = $1;

-- name: AddComment :exec
INSERT INTO comments (comment_id, thread_id, position, author_id, text, mentions)
VALUES ($1, $2, $3, $4, $5, $6)
ON CONFLICT (comment_id) DO NOTHING;

-- The locks of the threads before deleting them, in the order of their identities, so a comment that read one of them before saves it before it goes.

-- name: LockThreadsOfPage :exec
SELECT pg_advisory_xact_lock(hashtextextended(thread_id::text, 0))
FROM comment_threads
WHERE page_id = $1
ORDER BY thread_id;

-- name: DeleteThreadsOfPage :exec
DELETE FROM comment_threads WHERE page_id = $1;

-- name: LockThreadsOfBlock :exec
SELECT pg_advisory_xact_lock(hashtextextended(thread_id::text, 0))
FROM comment_threads
WHERE page_id = $1 AND block_replica = $2 AND block_counter = $3
ORDER BY thread_id;

-- name: DeleteThreadsOfBlock :exec
DELETE FROM comment_threads WHERE page_id = $1 AND block_replica = $2 AND block_counter = $3;
