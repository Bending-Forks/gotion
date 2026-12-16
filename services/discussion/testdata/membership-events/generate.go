package adapters

// Generating types for a Membership event violates the rule that Discussion only queries Membership.
//go:generate go tool go-jsonschema -p adapters -o membership_events.go ../../../membership/api/events/member-removed.v1.json
