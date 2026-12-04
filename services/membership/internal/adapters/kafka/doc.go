// Package kafka applies the events Membership consumes, Workspace Created and Workspace Deleted of Account, as a conformist, through the router of the chassis. Their types are generated with go-jsonschema from the specifications of Account.
package kafka

//go:generate go tool go-jsonschema --struct-name-from-title -p kafka -o events.gen.go ../../../../account/api/events/workspace-created.v1.json ../../../../account/api/events/workspace-deleted.v1.json
