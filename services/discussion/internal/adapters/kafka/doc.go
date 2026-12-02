// Package kafka applies the events Discussion consumes, Page Deleted and Block Deleted of Editing, as a conformist, through the router of the chassis. Their types are generated with go-jsonschema from the specifications of Editing.
package kafka

//go:generate go tool go-jsonschema --struct-name-from-title -p kafka -o events.gen.go ../../../../editing/api/events/page-deleted.v1.json ../../../../editing/api/events/block-deleted.v1.json
