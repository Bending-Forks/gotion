// Package postgres keeps the users, their failed sign-ins and the workspaces in PostgreSQL and writes the events of Account into the outbox of the chassis, in the transaction of the command. The types of the events are generated with go-jsonschema from api/events.
package postgres

//go:generate go tool sqlc generate
//go:generate go tool go-jsonschema --struct-name-from-title -p postgres -o events.gen.go ../../../api/events/workspace-created.v1.json ../../../api/events/workspace-deleted.v1.json
