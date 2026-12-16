package adapters

// handle applies a Membership event, which Discussion must never consume.
func handle(eventType string) bool {
	return eventType == "MemberRemoved"
}
