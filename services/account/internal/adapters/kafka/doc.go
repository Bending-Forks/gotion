// Package kafka applies the events Account consumes, Member Removed, Member Left and Workspace Membership Deleted of Membership, as a conformist, through the router of the chassis. Their types are generated with go-jsonschema from the specifications of Membership.
package kafka

//go:generate go tool go-jsonschema --struct-name-from-title -p kafka -o events.gen.go ../../../../membership/api/events/member-removed.v1.json ../../../../membership/api/events/member-left.v1.json ../../../../membership/api/events/workspace-membership-deleted.v1.json
