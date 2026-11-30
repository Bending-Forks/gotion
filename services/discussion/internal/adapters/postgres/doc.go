// Package postgres keeps the comment threads in PostgreSQL and writes the events of Discussion into the outbox of the chassis, in the transaction of the command. The types of the events are generated with go-jsonschema from api/events.
package postgres

//go:generate go tool sqlc generate
//go:generate go tool go-jsonschema --struct-name-from-title -p postgres -o events.gen.go ../../../api/events/comment-posted.v1.json
