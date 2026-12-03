// Package kafka applies the events Notification consumes, Member Invited of Membership and Comment Posted of Discussion, through the router of the chassis. Its anticorruption layer turns each into the Subject of Notification; their types are generated with go-jsonschema from the specifications of their producers.
package kafka

//go:generate go tool go-jsonschema --struct-name-from-title -p kafka -o events.gen.go ../../../../membership/api/events/member-invited.v1.json ../../../../discussion/api/events/comment-posted.v1.json
