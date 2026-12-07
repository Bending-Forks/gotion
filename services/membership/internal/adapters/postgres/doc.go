// Package postgres keeps the workspace memberships in PostgreSQL and writes the events of Membership into the outbox of the chassis, in the transaction of the command or of the event that raises them. The types of the events are generated with go-jsonschema from api/events.
package postgres

//go:generate go tool sqlc generate
//go:generate go tool go-jsonschema --struct-name-from-title -p postgres -o events.gen.go ../../../api/events/member-joined.v1.json ../../../api/events/member-invited.v1.json ../../../api/events/member-role-changed.v1.json ../../../api/events/member-removed.v1.json ../../../api/events/member-left.v1.json ../../../api/events/workspace-membership-deleted.v1.json
